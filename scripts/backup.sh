#!/usr/bin/env bash
# Postgres backup for the hosted depsight stack (docker-compose.traefik.yml).
#
# Writes one plain-SQL pg_dump (--clean --if-exists) per run into BACKUP_DIR as
# depsight-<YYYYMMDD_HHMMSS>.sql. Plain SQL, not the custom format: the dump is
# validated on the host with grep (the db image is the only place pg_restore
# exists), it restores with psql alone (scripts/restore.sh), and a human can read
# or patch it. The dump goes through `docker compose exec -T db pg_dump`, so no
# Postgres client is needed on the host and the db stays on its private network.
#
# Safe against partial files: the dump is written to a hidden temp name, checked
# (non-trivial size and pg_dump's "dump complete" marker) and only then renamed,
# so a failed run never leaves a truncated or empty depsight-*.sql behind.
#
# Usage:   scripts/backup.sh [--check]
# Cron:    17 3 * * * cd /path/to/depsight && scripts/backup.sh >> "$HOME/depsight-backup.log" 2>&1
#          (the log lives under $HOME: /var/log is not writable for the docker-group
#          user that runs the job, and a redirect that cannot open its file means the
#          script never runs at all)
#
# --check: monitor mode for a cron or a monitor that must fail when there is no usable
# recent dump. It reads BACKUP_DIR only and writes, deletes, rotates and creates
# nothing and calls no docker command, so it works while the stack is down. Of the
# variables below it uses BACKUP_DIR and BACKUP_MAX_AGE_HOURS; the others are neither
# used nor validated. The newest
# depsight-*.sql by modification time decides (an older valid dump does not make a
# truncated or too-old newest one pass; hidden .depsight-*.sql.tmp temp files are not
# dumps): 0 when it is not older than BACKUP_MAX_AGE_HOURS whole hours and passes the
# same validation a dump passes before it is published (size floor, completion marker as
# a whole line), exit 4 with the reason on stderr when the directory or a dump is
# missing, the newest dump, the directory or the clock cannot be read, the newest dump
# is older than the limit, or it is truncated. A modification time in the future counts
# as fresh. The evaluation ends the run with 0 only after it printed its pass line;
# anything that stops it on the way is exit 4, "the check itself failed". What a tool or
# the shell prints on stderr during the evaluation is dropped.
# The pre-restore dump restore.sh takes carries the same name, so a restore within the
# limit makes --check pass: --check answers "is there a usable recent dump", not "did the
# dump job run" (see docs/configuration.md).
#
# Environment (all optional):
#   BACKUP_COMPOSE_FILE  compose file of the stack (default: <repo>/docker-compose.traefik.yml,
#                        the hosted file; set docker-compose.yml for the self-hosting stack)
#   BACKUP_DB_SERVICE    compose service that runs Postgres (default: db)
#   BACKUP_DIR           target directory (default: <repo>/backups, mode 700). Inside
#                        the checkout only <repo>/backups is allowed: it is in
#                        .dockerignore, so the dumps (every user's OAuth token in
#                        clear text) never enter a docker build context; any other
#                        directory under the checkout is refused (exit 2)
#   PG_USER / PG_DB      database user and name (default: depsight / depsight)
#   KEEP_FILES           keep at most this many dumps (default: 14)
#   KEEP_DAYS            delete dumps older than this many days (default: 14)
#   BACKUP_MAX_AGE_HOURS --check only (a dump run ignores the value, however it is set):
#                        the newest dump must not be older than this many whole hours
#                        (default: 26, so a daily job passes with slack). Zero, negative
#                        or not a whole number is refused (exit 2) like KEEP_DAYS; a
#                        leading zero is read as decimal, never as octal; at most 6
#                        digits and at most 876000 (100 years)
#   BACKUP_SKIP_ROTATION set to a non-empty value to skip the rotation (scripts/restore.sh
#                        does this for its pre-restore dump, so that dump can never age
#                        out the file that is being restored)
#   COMPOSE_GUARD_FORCE  set to 1 or yes to skip the check that the
#                        stack was created from BACKUP_COMPOSE_FILE (see
#                        scripts/check-running-stack.sh); for the rare intended case only
#   BACKUP_OFFHOST_HOOK  executable that copies the finished dump off this host;
#                        called with the dump path as its only argument. The dump
#                        holds every user's GitHub OAuth token in clear text:
#                        encrypt it in the hook before it leaves the host.
#
# Exit codes (dump run, no argument):
#   0  dump written and validated (hook, if set, succeeded; rotation done)
#   1  pg_dump failed or the dump failed validation (nothing published)
#   2  refused before dumping: bad configuration (also an unknown or empty argument),
#      BACKUP_DIR inside the checkout but outside backups/, compose file missing, the
#      containers of the project were created from another compose file
#      (scripts/check-running-stack.sh; override COMPOSE_GUARD_FORCE=1), or the db
#      service is not running
#   3  dump is published and valid, but the off-host hook failed (rotation is
#      skipped so a broken off-host copy never pushes older dumps out)
# Exit codes (--check: its own codes; a monitor treats every non-zero code as a failure,
# each failed case prints its own reason on stderr and writes nothing on stdout. A signal,
# or a shell that cannot start the evaluation, ends with its own non-zero code):
#   0  the newest dump is not older than BACKUP_MAX_AGE_HOURS whole hours and passes the
#      dump validation (its line on stdout, stderr empty)
#   2  configuration refused: an unusable BACKUP_MAX_AGE_HOURS, a BACKUP_DIR inside the
#      checkout but outside backups/, an unknown or empty argument
#   4  no usable recent dump: BACKUP_DIR missing or not a directory, no depsight-*.sql
#      in it, the newest dump, the directory or the clock cannot be read, the newest
#      dump is older than the limit, it is truncated, or the check itself failed
set -euo pipefail
umask 077

# The script's own directory without dirname: a check calls no external tool outside its
# evaluation, so a misbehaving one cannot end the run before it.
self="${BASH_SOURCE[0]}"
[ "$self" != "${self##*/}" ] || self="./$self"
REPO_ROOT="$(cd "${self%/*}/.." && pwd)"
COMPOSE_FILE="${BACKUP_COMPOSE_FILE:-$REPO_ROOT/docker-compose.traefik.yml}"
DB_SERVICE="${BACKUP_DB_SERVICE:-db}"
BACKUP_DIR="${BACKUP_DIR:-$REPO_ROOT/backups}"
PG_USER="${PG_USER:-depsight}"
PG_DB="${PG_DB:-depsight}"
KEEP_FILES="${KEEP_FILES:-14}"
KEEP_DAYS="${KEEP_DAYS:-14}"
CHECK_HOURS="${BACKUP_MAX_AGE_HOURS:-26}"
OFFHOST_HOOK="${BACKUP_OFFHOST_HOOK:-}"
SKIP_ROTATION="${BACKUP_SKIP_ROTATION:-}"

# The stderr of a refusal; the check moves it to fd 3, see check_dump.
reason_fd=2
refuse() { echo "backup: $*" >&"$reason_fd"; exit 2; }

# The two tests a dump must pass before it is published, and the same two --check asks of
# the newest dump: a non-trivial size and pg_dump's completion marker as a whole line
# (a data row that merely contains the text is not a marker). The size read is left in
# $dump_size for the caller's message. Status: 0 valid, 1 below the size floor, 2 no
# marker, 3 the file could not be read (no [ -r ] test: root reads a mode-000 file, and
# what matters here is whether the read works), 4 grep itself failed (the dump run words
# it like a missing marker). Callers keep their own messages and exit codes; call it as
# `dump_is_valid f || code=$?` so the failed test, not the script, carries the status.
dump_size=0
dump_is_valid() {
  local found=0
  # The group's braces keep the shell's own error for a failing input redirect off
  # stderr; tr keeps only the digits a padded `wc -c` output is made of. A file that
  # cannot be read fails here, before the two tests, and is the caller's "cannot read".
  dump_size="$( { wc -c < "$1"; } 2>/dev/null | tr -dc '0-9')" || return 3
  [ "$dump_size" -ge 1024 ] || return 1
  grep -qx -- '-- PostgreSQL database dump complete' "$1" || found=$?
  case "$found" in
    0) return 0 ;;
    1) return 2 ;;
    *) return 4 ;;
  esac
}

# A dump inside the checkout but outside backups/ would be sent to the docker daemon
# with every build (Dockerfile `COPY . .`); only backups/ is in .dockerignore. Resolve
# through the nearest existing ancestor so symlinks and a not yet created directory
# are judged by where they really are. Both modes call it; it refuses (exit 2) or
# returns non-zero when the path cannot be resolved.
dir_rule() {
  local abs_dir anc up missing phys_dir phys_repo
  case "$BACKUP_DIR" in /*) abs_dir="$BACKUP_DIR" ;; *) abs_dir="$PWD/$BACKUP_DIR" ;; esac
  anc="$abs_dir"
  while [ ! -d "$anc" ]; do
    up="$(dirname "$anc")" || return
    # an answer that is no shorter parent would loop for ever
    [ "${#up}" -lt "${#anc}" ] || return 1
    anc="$up"
  done
  missing="${abs_dir#"$anc"}"
  case "$missing/" in
    */../*) refuse "BACKUP_DIR $BACKUP_DIR has a '..' in a part that does not exist yet; give a plain path" ;;
  esac
  phys_dir="$(cd "$anc" && pwd -P)" || return
  phys_dir="$phys_dir$missing"
  phys_repo="$(cd "$REPO_ROOT" && pwd -P)" || return
  case "$phys_dir/" in
    "$phys_repo/backups/"*) ;;
    "$phys_repo/"*) refuse "BACKUP_DIR $BACKUP_DIR is inside the checkout but not backups/; dumps there would enter docker build contexts (only backups/ is in .dockerignore). Use $phys_repo/backups or a directory outside the checkout" ;;
  esac
}

why() { echo "backup --check: $*" >&3; }

# The whole --check evaluation. It runs inside a command substitution, where errexit is
# off, so every value it uses is tested here. The pass line is its only output on stdout
# and its last act; a reason goes to fd 3 (the script's stderr), and what a tool or the
# shell prints on stderr by itself is dropped. It reads BACKUP_DIR and writes nothing.
check_dump() {
  local listing newest valid mtime now age_s age
  exec 3>&2 2>/dev/null
  reason_fd=3
  # A directory that cannot be entered or listed is a read failure, not "no dump". The
  # test is the operation itself: [ -r ] passes for root on mode 000 and misses mode 444.
  if [ -d "$BACKUP_DIR" ] && ! ( cd "$BACKUP_DIR" && ls -t ) >/dev/null; then
    why "cannot read: BACKUP_DIR $BACKUP_DIR cannot be listed"
    return 4
  fi
  dir_rule || { why "cannot read: BACKUP_DIR $BACKUP_DIR cannot be resolved"; return 4; }
  case "$CHECK_HOURS" in ''|*[!0-9]*) refuse "BACKUP_MAX_AGE_HOURS must be a positive whole number of hours, got '$BACKUP_MAX_AGE_HOURS'" ;; esac
  # The digit bound comes before the arithmetic so an absurdly long value cannot overflow
  # it. 10# reads a leading zero as decimal; the variable inside $(( )) carries no quotes,
  # which bash 3.2 reads as a syntax error.
  [ "${#CHECK_HOURS}" -le 6 ] || refuse "BACKUP_MAX_AGE_HOURS must be at most 876000 (100 years), got '$BACKUP_MAX_AGE_HOURS'"
  CHECK_HOURS=$((10#$CHECK_HOURS))
  [ "$CHECK_HOURS" -ge 1 ] || refuse "BACKUP_MAX_AGE_HOURS must be at least 1, got '$BACKUP_MAX_AGE_HOURS'"
  [ "$CHECK_HOURS" -le 876000 ] || refuse "BACKUP_MAX_AGE_HOURS must be at most 876000 (100 years), got '$BACKUP_MAX_AGE_HOURS'"
  if [ ! -d "$BACKUP_DIR" ]; then
    why "no dump: BACKUP_DIR $BACKUP_DIR does not exist or is not a directory"
    return 4
  fi
  # The glob never matches the hidden .depsight-*.sql.tmp temp files. Without a match it
  # stays as written and names no file.
  set -- "$BACKUP_DIR"/depsight-*.sql
  if [ ! -e "$1" ] && [ ! -L "$1" ]; then
    why "no dump: no depsight-*.sql file in $BACKUP_DIR"
    return 4
  fi
  # ls -t orders by modification time and the names are machine-generated (as in the
  # rotation). head reads from a process substitution, so a long listing cannot fail the
  # pipeline and no temp file is made.
  # shellcheck disable=SC2012
  listing="$(ls -t "$@")" && newest="$(head -n 1 < <(printf '%s\n' "$listing"))" && [ -n "$newest" ] \
    || { why "cannot read: the newest dump in $BACKUP_DIR cannot be determined"; return 4; }
  # The same two tests that publish a dump. The newest file decides alone: a valid older
  # dump does not carry a truncated newest one.
  # An empty size is a wc that printed nothing: cannot read, not truncated.
  valid=0
  dump_is_valid "$newest" || valid=$?
  case "$valid:$dump_size" in
    0:*) ;;
    1:?*) why "truncated: newest dump $newest is $dump_size bytes, below the 1024-byte floor"; return 4 ;;
    2:*) why "truncated: newest dump $newest has no '-- PostgreSQL database dump complete' line"; return 4 ;;
    *) why "cannot read: newest dump $newest cannot be read"; return 4 ;;
  esac
  # GNU and BSD stat spell the epoch format differently and there is no portable date -d,
  # so both stat forms are tried. A failed command leaves the value empty.
  mtime="$(stat -c %Y "$newest" || stat -f %m "$newest")" || mtime=
  case "$mtime" in ''|*[!0-9]*) why "cannot read: newest dump $newest cannot be read"; return 4 ;; esac
  now="$(date +%s)" || now=
  case "$now" in ''|*[!0-9]*) why "cannot read: the current time cannot be read (date +%s)"; return 4 ;; esac
  # A modification time in the future counts as fresh on purpose (a clock skew must not
  # fail a healthy dump; docs/configuration.md states the trade).
  age_s=$((now - mtime))
  [ "$age_s" -ge 0 ] || age_s=0
  age="$((age_s / 3600)) h $(((age_s % 3600) / 60)) min"
  if [ "$age_s" -gt $((CHECK_HOURS * 3600)) ]; then
    why "too old: newest dump $newest is $age old, over the limit of $CHECK_HOURS h (BACKUP_MAX_AGE_HOURS)"
    return 4
  fi
  echo "backup --check: newest dump $newest is $age old, within the limit of $CHECK_HOURS h"
}

# One optional argument: --check, nothing else takes one. The argument count is decided
# before its value, so an empty argument is an argument given and is refused, and a run
# with no argument at all stays the dump run (scripts/restore.sh calls this script without
# arguments). An unknown argument is refused before anything is read or written.
mode=dump
if [ "$#" -gt 0 ]; then
  case "$1" in
    --check) mode=check ;;
    '') refuse "empty argument given; usage: scripts/backup.sh [--check]" ;;
    *) refuse "unknown argument: $1 (usage: scripts/backup.sh [--check])" ;;
  esac
fi
if [ "$#" -gt 1 ]; then
  refuse "unexpected argument: $2 (usage: scripts/backup.sh [--check])"
fi

# A check run ends with 0 only when check_dump printed its pass line, otherwise with 2 or
# 4, and no statement of the dump part runs. Two places enforce it, whatever fails inside
# the evaluation: this caller, which does no arithmetic and calls no tool, and the guard
# before the dump part.
if [ "$mode" = check ]; then
  status=0
  line="$(check_dump)" || status=$?
  case "$status:$line" in
    [24]:*) ;;
    "0:backup --check: newest dump "*) echo "$line" || status=4 ;;
    *)
      echo "backup --check: the check itself failed (status $status)" >&2 || :
      status=4 ;;
  esac
  exit "$status"
fi

case "$KEEP_FILES" in ''|*[!0-9]*) refuse "KEEP_FILES must be a positive integer, got '$KEEP_FILES'" ;; esac
case "$KEEP_DAYS" in ''|*[!0-9]*) refuse "KEEP_DAYS must be a positive integer, got '$KEEP_DAYS'" ;; esac
[ "$KEEP_FILES" -ge 1 ] || refuse "KEEP_FILES must be at least 1"
[ "$KEEP_DAYS" -ge 1 ] || refuse "KEEP_DAYS must be at least 1"
[ -f "$COMPOSE_FILE" ] || refuse "compose file not found: $COMPOSE_FILE"
if [ -n "$OFFHOST_HOOK" ] && { [ ! -f "$OFFHOST_HOOK" ] || [ ! -x "$OFFHOST_HOOK" ]; }; then
  refuse "BACKUP_OFFHOST_HOOK is not an executable file: $OFFHOST_HOOK"
fi
dir_rule

# The dump part starts here: it calls docker, writes and deletes.
[ "$mode" = dump ] || exit 4

DC=(docker compose -f "$COMPOSE_FILE")

# Both production files use the project name depsight: a stack that was created from the
# other file is the same project, and a dump taken through the wrong file would be
# reported as a success for a stack this file does not describe. The helper prints why
# it refuses (exit 2); the rest of this script changes nothing before this point.
"$REPO_ROOT/scripts/check-running-stack.sh" "$COMPOSE_FILE" || exit 2

# The db service must be running: a stack that is down, or another stack than the
# one in COMPOSE_FILE, has no such container, and a cron job must not report
# success for it.
running="$("${DC[@]}" ps --status running --services)" \
  || refuse "docker compose could not list the services of $COMPOSE_FILE"
grep -qx "$DB_SERVICE" <<< "$running" \
  || refuse "service '$DB_SERVICE' is not running in $COMPOSE_FILE; start the production stack first"

ts="$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
# Reap temp files left behind by a SIGKILL'd run or a reboot mid-dump.
find "$BACKUP_DIR" -maxdepth 1 -name '.depsight-*.sql.tmp' -mtime +1 -delete
tmp="$BACKUP_DIR/.depsight-$ts.$$.sql.tmp"
out="$BACKUP_DIR/depsight-$ts.sql"
# Two runs in the same second (a cron job and a pre-restore dump) must not overwrite
# each other.
if [ -e "$out" ]; then out="$BACKUP_DIR/depsight-$ts-$$.sql"; fi

cleanup() { rm -f "$tmp"; }
trap cleanup EXIT

"${DC[@]}" exec -T "$DB_SERVICE" pg_dump --clean --if-exists -U "$PG_USER" "$PG_DB" > "$tmp" \
  || { echo "backup: pg_dump failed, nothing published" >&2; exit 1; }

# Validate before publishing: the same two tests --check asks of the newest dump
# (dump_is_valid), the size floor and pg_dump's completion marker as a whole line, over
# the whole file rather than a tail window: pg_dump 16.10+ appends a \unrestrict block
# after the marker, which pushes it off a fixed-size tail.
valid=0
dump_is_valid "$tmp" || valid=$?
case "$valid" in
  0) ;;
  3)
    echo "backup: dump could not be read, refusing to keep it" >&2
    exit 1 ;;
  1)
    echo "backup: dump too small ($dump_size bytes), refusing to keep it" >&2
    exit 1 ;;
  *)
    echo "backup: dump is missing the completion marker, refusing to keep it" >&2
    exit 1 ;;
esac
size="$dump_size"

mv "$tmp" "$out"
echo "backup: wrote $out ($size bytes)"

if [ -n "$OFFHOST_HOOK" ]; then
  if "$OFFHOST_HOOK" "$out"; then
    echo "backup: off-host hook done"
  else
    echo "backup: off-host hook failed; the local dump is kept, rotation skipped" >&2
    exit 3
  fi
fi

if [ -n "$SKIP_ROTATION" ]; then
  echo "backup: rotation skipped (BACKUP_SKIP_ROTATION)"
  exit 0
fi

# Rotation: keep at most KEEP_FILES dumps and nothing older than KEEP_DAYS days.
# Names are machine-generated (depsight-<timestamp>.sql), so ls -t is safe here.
n=0
# shellcheck disable=SC2012
while IFS= read -r f; do
  n=$((n + 1))
  if [ "$n" -gt "$KEEP_FILES" ]; then rm -f "$f"; fi
done < <(ls -t "$BACKUP_DIR"/depsight-*.sql 2>/dev/null || true)
# The dump just written is never aged out, even with a skewed clock.
find "$BACKUP_DIR" -maxdepth 1 -name 'depsight-*.sql' ! -path "$out" -mtime +"$KEEP_DAYS" -delete
kept="$(find "$BACKUP_DIR" -maxdepth 1 -name 'depsight-*.sql' | wc -l | tr -d ' ')"
echo "backup: rotation done ($kept dumps kept)"
