#!/usr/bin/env bash
# Test driver for scripts/backup.sh. A fake `docker` on PATH stands in for compose,
# so no container or Postgres is needed. Run directly or from CI:
#   bash scripts/backup.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKUP_SCRIPT="$SCRIPT_DIR/backup.sh"

# TMPDIR is honoured so the driver also runs where the default temp dir is not
# writable (a BSD mktemp -d without a template ignores TMPDIR).
WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/backup.test.XXXXXX")"
trap 'rm -rf "$WORKDIR"' EXIT
FAKE_BIN="$WORKDIR/bin"
mkdir -p "$FAKE_BIN"

# Never run the script under test against the real HOME.
export HOME="$WORKDIR/home"
mkdir -p "$HOME"

export FAKE_DOCKER_LOG="$WORKDIR/docker.log"
COMPOSE_FILE="$WORKDIR/compose.yml"
: > "$COMPOSE_FILE"

fail_count=0
pass_count=0
pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

# A realistic pg_dump tail: the completion marker is followed by the \unrestrict
# block newer pg_dump versions emit, so a fixed tail window would miss it.
valid_dump_body() {
  printf -- '-- PostgreSQL database dump\n'
  for i in $(seq 1 50); do printf -- 'INSERT INTO t VALUES (%d);\n' "$i"; done
  printf -- '-- PostgreSQL database dump complete\n--\n\n'
  printf -- '\\unrestrict deadbeef1234567890abcdef1234567890abcdef1234567890abcdef1234\n\n'
}
valid_dump_body > "$WORKDIR/valid_dump.sql"

# Fake docker. FAKE_RUNNING lists the running compose services, FAKE_MODE picks
# what `exec ... pg_dump` does. Every call is logged.
cat > "$FAKE_BIN/docker" <<EOF2
#!/usr/bin/env bash
echo "\$*" >> "\$FAKE_DOCKER_LOG"
case "\$*" in
  # scripts/check-running-stack.sh: the containers of the project (FAKE_IDS, none by
  # default) and the compose labels of each (FAKE_INSPECT_OUT: "<project> <config_files>")
  # ps -a -q lists every container of the project, ps -q only the running ones (FAKE_IDS);
  # FAKE_STOPPED_IDS are the stopped ones; when FAKE_PSQ_FAIL=1 the call exits 1 and writes
  # FAKE_PSQ_ERR (if set) to stderr, the way compose reports an unreadable file
  *" ps -a -q") if [ "\${FAKE_PSQ_FAIL:-0}" = 1 ]; then [ -n "\${FAKE_PSQ_ERR:-}" ] && printf '%s\n' "\$FAKE_PSQ_ERR" >&2; exit 1; fi; for id in \${FAKE_IDS:-} \${FAKE_STOPPED_IDS:-}; do echo "\$id"; done; exit 0 ;;
  *" ps -q") [ "\${FAKE_PSQ_FAIL:-0}" = 1 ] && exit 1; for id in \${FAKE_IDS:-}; do echo "\$id"; done; exit 0 ;;
  inspect\ *) [ "\${FAKE_INSPECT_FAIL:-0}" = 1 ] && exit 1; var="FAKE_INSPECT_OUT_\${*: -1}"; printf '%s\n' "\${!var:-\${FAKE_INSPECT_OUT:-}}"; exit 0 ;;
  # make prod / prod-down reach the stub only after the guard let them through. make prod
  # builds, runs the schema step and starts: each can be made to fail (FAKE_BUILD_FAIL,
  # FAKE_RUN_FAIL, FAKE_UP_FAIL), up only when it was asked to --wait for the health check.
  # With FAKE_READ_STDIN=1 run and up log the line they can read from stdin, the way a
  # compose question would take an answer.
  *" build "*) [ "\${FAKE_BUILD_FAIL:-0}" = 1 ] && exit 1; exit 0 ;;
  *" run "*) if [ "\${FAKE_READ_STDIN:-0}" = 1 ] && IFS= read -r answer; then echo "stdin: \$answer" >> "\$FAKE_DOCKER_LOG"; fi; [ "\${FAKE_RUN_FAIL:-0}" = 1 ] && exit 1; exit 0 ;;
  *" up "*) if [ "\${FAKE_READ_STDIN:-0}" = 1 ] && IFS= read -r answer; then echo "stdin: \$answer" >> "\$FAKE_DOCKER_LOG"; fi; if [ "\${FAKE_UP_FAIL:-0}" = 1 ]; then case " \$* " in *" --wait "*) exit 1 ;; esac; fi; exit 0 ;;
  *" down") exit 0 ;;
  *" ps "*) [ "\${FAKE_PS_FAIL:-0}" = 1 ] && exit 1; printf '%s\n' \${FAKE_RUNNING:-app db}; exit 0 ;;
  *" exec "*pg_dump*)
    case "\${FAKE_MODE:-valid}" in
      valid) cat "$WORKDIR/valid_dump.sql" ;;
      fail) echo "pg_dump: fatal error" >&2; exit 1 ;;
      empty) exit 0 ;;
      tiny) echo "-- PostgreSQL database dump complete" ;;
      marker_in_row) printf -- '-- PostgreSQL database dump\\n'; for i in \$(seq 1 80); do printf -- 'INSERT INTO t VALUES (%d);\\n' "\$i"; done; printf -- 'x -- PostgreSQL database dump complete\\n' ;;
      no_marker) printf -- '-- PostgreSQL database dump\n'; for i in \$(seq 1 80); do printf -- 'INSERT INTO t VALUES (%d);\n' "\$i"; done ;;
      partial_fail) head -c 600 "$WORKDIR/valid_dump.sql"; exit 1 ;;
    esac ;;
  *) echo "fake docker: unexpected call: \$*" >&2; exit 9 ;;
esac
EOF2
chmod +x "$FAKE_BIN/docker"

# `date` is fixed when FAKE_DATE is set (to force two runs into the same second).
REAL_DATE="$(command -v date)"
cat > "$FAKE_BIN/date" <<EOF3
#!/usr/bin/env bash
if [ -n "\${FAKE_DATE:-}" ]; then echo "\$FAKE_DATE"; else exec "$REAL_DATE" "\$@"; fi
EOF3
chmod +x "$FAKE_BIN/date"

# stub_path <name> <tool> <body>: prints a PATH on which <tool> is a script running <body>
stub_path() {
  mkdir -p "$WORKDIR/stub_$1"
  printf '#!/bin/sh\n%s\n' "$3" > "$WORKDIR/stub_$1/$2"
  chmod +x "$WORKDIR/stub_$1/$2"
  printf '%s' "$WORKDIR/stub_$1:$FAKE_BIN:$PATH"
}

# run_backup <dir> [VAR=value ...]; sets rc, out_text
run_backup() {
  local dir="$1"; shift
  : > "$FAKE_DOCKER_LOG"
  rc=0
  out_text="$(env PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$dir" BACKUP_COMPOSE_FILE="$COMPOSE_FILE" "$@" "$BACKUP_SCRIPT" 2>&1)" || rc=$?
}
count_sql() { find "$1" -maxdepth 1 -name 'depsight-*.sql' | wc -l | tr -d ' '; }
count_tmp() { find "$1" -maxdepth 1 -name '.*.tmp' | wc -l | tr -d ' '; }

# (a) success: published, mode 600/700, exact command line, content intact
{
  d="$WORKDIR/a"
  run_backup "$d"
  f="$(find "$d" -maxdepth 1 -name 'depsight-*.sql' | head -1)"
  mode_f="$(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f")"
  mode_d="$(stat -c %a "$d" 2>/dev/null || stat -f %Lp "$d")"
  if [ "$rc" -eq 0 ] && [ "$(count_sql "$d")" = 1 ] && [ "$(count_tmp "$d")" = 0 ] \
    && cmp -s "$f" "$WORKDIR/valid_dump.sql" && [ "$mode_f" = 600 ] && [ "$mode_d" = 700 ] \
    && grep -q "compose -f $COMPOSE_FILE exec -T db pg_dump --clean --if-exists -U depsight depsight" "$FAKE_DOCKER_LOG"; then
    pass "(a) success: dump published with 600/700 modes and the expected pg_dump call"
  else
    fail "(a) success: rc=$rc files=$(count_sql "$d") modes=$mode_f/$mode_d"
  fi
}

# (b) db service not running -> exit 2, no pg_dump call, nothing written
{
  d="$WORKDIR/b"
  run_backup "$d" FAKE_RUNNING=app
  if [ "$rc" -eq 2 ] && ! grep -q pg_dump "$FAKE_DOCKER_LOG" && [ ! -d "$d" ] && grep -q "not running" <<< "$out_text"; then
    pass "(b) db not running -> exit 2, no dump attempted"
  else
    fail "(b) db not running: rc=$rc"
  fi
}

# (b2) a service whose name only contains "db" is not the db service
{
  d="$WORKDIR/b2"
  run_backup "$d" FAKE_RUNNING="app mydb"
  if [ "$rc" -eq 2 ] && ! grep -q pg_dump "$FAKE_DOCKER_LOG"; then
    pass "(b2) service name must match exactly"
  else
    fail "(b2) partial service name: rc=$rc"
  fi
}

# (b3) compose ps itself fails -> exit 2
{
  d="$WORKDIR/b3"
  run_backup "$d" FAKE_PS_FAIL=1
  if [ "$rc" -eq 2 ] && ! grep -q pg_dump "$FAKE_DOCKER_LOG"; then
    pass "(b3) compose ps failure -> exit 2"
  else
    fail "(b3) compose ps failure: rc=$rc"
  fi
}

# (c) pg_dump fails -> exit 1, nothing published, no temp left
{
  d="$WORKDIR/c"
  run_backup "$d" FAKE_MODE=fail
  if [ "$rc" -eq 1 ] && [ "$(count_sql "$d")" = 0 ] && [ "$(count_tmp "$d")" = 0 ]; then
    pass "(c) pg_dump failure -> exit 1, no .sql, no temp"
  else
    fail "(c) pg_dump failure: rc=$rc sql=$(count_sql "$d") tmp=$(count_tmp "$d")"
  fi
}

# (c2) pg_dump fails after writing a valid-looking prefix -> still refused
{
  d="$WORKDIR/c2"
  run_backup "$d" FAKE_MODE=partial_fail
  if [ "$rc" -eq 1 ] && [ "$(count_sql "$d")" = 0 ] && [ "$(count_tmp "$d")" = 0 ]; then
    pass "(c2) failing pg_dump with partial output -> nothing published"
  else
    fail "(c2) partial failing dump: rc=$rc sql=$(count_sql "$d")"
  fi
}

# (d) validation: empty, tiny with marker, big without marker -> exit 1, nothing published
for mode in empty tiny no_marker; do
  d="$WORKDIR/d_$mode"
  run_backup "$d" FAKE_MODE="$mode"
  if [ "$rc" -eq 1 ] && [ "$(count_sql "$d")" = 0 ] && [ "$(count_tmp "$d")" = 0 ]; then
    pass "(d) validation refuses mode=$mode"
  else
    fail "(d) validation mode=$mode: rc=$rc sql=$(count_sql "$d") tmp=$(count_tmp "$d")"
  fi
done

# (d2) the marker must be a whole line: the text inside a data row does not count
{
  d="$WORKDIR/d2"
  run_backup "$d" FAKE_MODE=marker_in_row
  if [ "$rc" -eq 1 ] && [ "$(count_sql "$d")" = 0 ] && [ "$(count_tmp "$d")" = 0 ]; then
    pass "(d2) completion marker inside a data row is not a marker"
  else
    fail "(d2) marker in a row: rc=$rc sql=$(count_sql "$d")"
  fi
}

# (d3) a size or marker test that itself fails: nothing is published, exit 1. An
# unreadable size has its own message; a failing grep is worded like a missing marker.
{
  got=""
  for tool in wc grep; do
    d="$WORKDIR/d3_$tool"
    case "$tool" in
      wc) body='exit 1'; want="backup: dump could not be read, refusing to keep it" ;;
      grep) body="case \"\$*\" in *'dump complete'*) exit 2 ;; esac; exec $(command -v grep) \"\$@\""
        want="backup: dump is missing the completion marker, refusing to keep it" ;;
    esac
    run_backup "$d" PATH="$(stub_path "d3_$tool" "$tool" "$body")"
    [ "$rc" = 1 ] && grep -qxF "$want" <<< "$out_text" && [ "$(count_sql "$d")" = 0 ] \
      && [ "$(count_tmp "$d")" = 0 ] || got="$got$tool:rc=$rc/[$out_text];"
  done
  if [ -z "$got" ]; then
    pass "(d3) a failing wc or grep in the dump validation publishes nothing (exit 1)"
  else
    fail "(d3) failing validation tool: $got"
  fi
}

# (d4) a BACKUP_DIR below a directory that cannot be entered stops the run before docker
if [ "$(id -u)" = 0 ]; then
  echo "SKIP: (d4) unreachable BACKUP_DIR: running as root, which enters mode-000 directories"
else
  mkdir -p "$WORKDIR/d4_locked"; chmod 000 "$WORKDIR/d4_locked"
  run_backup "$WORKDIR/d4_locked/dir"
  chmod 755 "$WORKDIR/d4_locked"
  if [ "$rc" = 1 ] && [ ! -s "$FAKE_DOCKER_LOG" ]; then
    pass "(d4) a BACKUP_DIR that cannot be reached -> exit 1 before any docker call"
  else
    fail "(d4) unreachable BACKUP_DIR: rc=$rc docker=[$(cat "$FAKE_DOCKER_LOG")]"
  fi
fi

# (e) rotation by count: 5 old dumps, KEEP_FILES=3 -> newest 3 remain, new dump among them
{
  d="$WORKDIR/e"; mkdir -p "$d"
  for i in 1 2 3 4 5; do
    echo old > "$d/depsight-2020010${i}_000000.sql"
    touch -t "20260101000$i" "$d/depsight-2020010${i}_000000.sql"
  done
  run_backup "$d" KEEP_FILES=3 KEEP_DAYS=36500
  left="$(find "$d" -maxdepth 1 -name 'depsight-*.sql' | wc -l | tr -d ' ')"
  if [ "$rc" -eq 0 ] && [ "$left" = 3 ] && [ ! -e "$d/depsight-20200101_000000.sql" ] \
    && [ ! -e "$d/depsight-20200102_000000.sql" ] && [ ! -e "$d/depsight-20200103_000000.sql" ] \
    && [ -e "$d/depsight-20200105_000000.sql" ] && [ -e "$d/depsight-20200104_000000.sql" ]; then
    pass "(e) rotation by count keeps the newest KEEP_FILES"
  else
    fail "(e) rotation by count: rc=$rc left=$left"
  fi
}

# (f) rotation by age: old dumps removed, the fresh one kept
{
  d="$WORKDIR/f"; mkdir -p "$d"
  echo old > "$d/depsight-20200101_000000.sql"
  touch -t 202001010000 "$d/depsight-20200101_000000.sql"
  run_backup "$d" KEEP_FILES=50 KEEP_DAYS=2
  if [ "$rc" -eq 0 ] && [ ! -e "$d/depsight-20200101_000000.sql" ] && [ "$(count_sql "$d")" = 1 ]; then
    pass "(f) rotation by age removes dumps older than KEEP_DAYS"
  else
    fail "(f) rotation by age: rc=$rc files=$(count_sql "$d")"
  fi
}

# (f2) a failed run does not rotate
{
  d="$WORKDIR/f2"; mkdir -p "$d"
  echo old > "$d/depsight-20200101_000000.sql"
  touch -t 202001010000 "$d/depsight-20200101_000000.sql"
  run_backup "$d" FAKE_MODE=no_marker KEEP_FILES=1 KEEP_DAYS=1
  if [ "$rc" -eq 1 ] && [ -e "$d/depsight-20200101_000000.sql" ]; then
    pass "(f2) failed run leaves older dumps alone"
  else
    fail "(f2) failed run rotated: rc=$rc"
  fi
}

# (g) hook success: called once with the dump path
{
  d="$WORKDIR/g"
  hook="$WORKDIR/hook_ok.sh"
  printf '#!/bin/sh\necho "$@" > "%s/hook_args"\n' "$WORKDIR" > "$hook"; chmod +x "$hook"
  run_backup "$d" BACKUP_OFFHOST_HOOK="$hook"
  f="$(find "$d" -maxdepth 1 -name 'depsight-*.sql' | head -1)"
  if [ "$rc" -eq 0 ] && [ "$(cat "$WORKDIR/hook_args")" = "$f" ]; then
    pass "(g) off-host hook receives the dump path"
  else
    fail "(g) hook success: rc=$rc args=$(cat "$WORKDIR/hook_args" 2>/dev/null)"
  fi
}

# (h) hook failure: exit 3, dump kept, rotation skipped
{
  d="$WORKDIR/h"; mkdir -p "$d"
  echo old > "$d/depsight-20200101_000000.sql"
  touch -t 202001010000 "$d/depsight-20200101_000000.sql"
  hook="$WORKDIR/hook_fail.sh"
  printf '#!/bin/sh\nexit 7\n' > "$hook"; chmod +x "$hook"
  run_backup "$d" BACKUP_OFFHOST_HOOK="$hook" KEEP_FILES=1 KEEP_DAYS=1
  if [ "$rc" -eq 3 ] && [ "$(count_sql "$d")" = 2 ] && [ -e "$d/depsight-20200101_000000.sql" ]; then
    pass "(h) hook failure -> exit 3, dump kept, rotation skipped"
  else
    fail "(h) hook failure: rc=$rc files=$(count_sql "$d")"
  fi
}

# (i) hook configured but not an executable file -> exit 2 before any docker call
{
  d="$WORKDIR/i"
  : > "$WORKDIR/not_exec.sh"
  run_backup "$d" BACKUP_OFFHOST_HOOK="$WORKDIR/not_exec.sh"
  if [ "$rc" -eq 2 ] && [ ! -s "$FAKE_DOCKER_LOG" ]; then
    pass "(i) non-executable hook -> exit 2 before docker"
  else
    fail "(i) non-executable hook: rc=$rc"
  fi
}

# (j) bad configuration: compose file missing, non-numeric / zero KEEP_*
{
  d="$WORKDIR/j"
  run_backup "$d" BACKUP_COMPOSE_FILE="$WORKDIR/missing.yml"
  r1=$rc
  run_backup "$d" KEEP_FILES=abc; r2=$rc
  run_backup "$d" KEEP_DAYS=0; r3=$rc
  if [ "$r1" = 2 ] && [ "$r2" = 2 ] && [ "$r3" = 2 ] && [ ! -d "$d" ]; then
    pass "(j) bad configuration -> exit 2, nothing written"
  else
    fail "(j) bad configuration: $r1 $r2 $r3"
  fi
}

# (j2) an empty KEEP_FILES / KEEP_DAYS is the same as unset: the default (14) applies
{
  d="$WORKDIR/j2"; mkdir -p "$d"
  for i in $(seq 1 16); do
    n="$(printf '%02d' "$i")"
    echo old > "$d/depsight-202001${n}_000000.sql"
    touch -t "$(date +%Y%m%d)00$n" "$d/depsight-202001${n}_000000.sql"
  done
  run_backup "$d" KEEP_FILES= KEEP_DAYS=
  if [ "$rc" -eq 0 ] && [ "$(count_sql "$d")" = 14 ]; then
    pass "(j2) empty KEEP_FILES/KEEP_DAYS fall back to 14"
  else
    fail "(j2) empty KEEP_*: rc=$rc files=$(count_sql "$d")"
  fi
}

# (k) stale temp files older than a day are reaped, fresh ones are not
{
  d="$WORKDIR/k"; mkdir -p "$d"
  : > "$d/.depsight-old.1.sql.tmp"; touch -t 202001010000 "$d/.depsight-old.1.sql.tmp"
  : > "$d/.depsight-new.2.sql.tmp"
  run_backup "$d"
  if [ "$rc" -eq 0 ] && [ ! -e "$d/.depsight-old.1.sql.tmp" ] && [ -e "$d/.depsight-new.2.sql.tmp" ]; then
    pass "(k) stale temp files are reaped"
  else
    fail "(k) stale temp files: rc=$rc"
  fi
}

# (l) BACKUP_SKIP_ROTATION: the dump is written, nothing is rotated away
{
  d="$WORKDIR/l"; mkdir -p "$d"
  for i in 1 2 3; do
    echo old > "$d/depsight-2020010${i}_000000.sql"
    touch -t "20200101000$i" "$d/depsight-2020010${i}_000000.sql"
  done
  run_backup "$d" KEEP_FILES=1 KEEP_DAYS=1 BACKUP_SKIP_ROTATION=1
  if [ "$rc" -eq 0 ] && [ "$(count_sql "$d")" = 4 ]; then
    pass "(l) BACKUP_SKIP_ROTATION keeps every dump"
  else
    fail "(l) skip rotation: rc=$rc files=$(count_sql "$d")"
  fi
}

# (m) two runs in the same second do not overwrite each other
{
  d="$WORKDIR/m"
  run_backup "$d" FAKE_DATE=20300101_000000; r1=$rc
  run_backup "$d" FAKE_DATE=20300101_000000; r2=$rc
  if [ "$r1" = 0 ] && [ "$r2" = 0 ] && [ "$(count_sql "$d")" = 2 ] && [ -e "$d/depsight-20300101_000000.sql" ]; then
    pass "(m) same-second runs keep both dumps"
  else
    fail "(m) same second: $r1 $r2 files=$(count_sql "$d")"
  fi
}

# (n) BACKUP_DIR inside the checkout but outside backups/ -> exit 2 before docker,
#     nothing created; backups/ itself and a directory outside the checkout are fine
{
  repo="$(cd "$SCRIPT_DIR/.." && pwd)"
  stray="$repo/.backup-test-stray-$$"
  run_backup "$stray"; r1=$rc; created=0; [ -e "$stray" ] && created=1; docker_used=0; [ -s "$FAKE_DOCKER_LOG" ] && docker_used=1
  run_backup "$repo/backups/../.backup-test-stray-$$"; r2=$rc
  run_backup "$repo/.backup-test-stray-$$/deeper"; r3=$rc
  link="$WORKDIR/link_into_repo"; ln -s "$repo" "$link"
  run_backup "$link/.backup-test-stray-$$"; r4=$rc
  had_backups=0; [ -e "$repo/backups" ] && had_backups=1
  sub="$repo/backups/.backup-test-$$"
  run_backup "$sub"; r5=$rc; sub_files="$(count_sql "$sub")"
  rm -rf "$stray" "$sub"; [ "$had_backups" = 1 ] || rmdir "$repo/backups" 2>/dev/null || true
  run_backup "$WORKDIR/outside"; r6=$rc
  if [ "$r1" = 2 ] && [ "$created" = 0 ] && [ "$docker_used" = 0 ] && [ "$r2" = 2 ] && [ "$r3" = 2 ] && [ "$r4" = 2 ] \
    && [ "$r5" = 0 ] && [ "$sub_files" = 1 ] && [ "$r6" = 0 ]; then
    pass "(n) BACKUP_DIR inside the checkout is refused unless it is backups/"
  else
    fail "(n) BACKUP_DIR in checkout: $r1 created=$created docker=$docker_used $r2 $r3 $r4 backups/=$r5/$sub_files outside=$r6"
  fi
}

# (o) BACKUP_COMPOSE_FILE precedence, with the variable truly absent (run_backup always
# sets it): unset and empty use the hosted docker-compose.traefik.yml of the checkout, a
# non-empty value (the self-hosting docker-compose.yml) wins
{
  repo="$(cd "$SCRIPT_DIR/.." && pwd)"
  SELF_COMPOSE="$WORKDIR/docker-compose.yml"; : > "$SELF_COMPOSE"
  used_files() { grep -o -- 'compose -f [^ ]*' "$FAKE_DOCKER_LOG" | sort -u | tr '\n' ' '; }
  : > "$FAKE_DOCKER_LOG"; r1=0
  env -u BACKUP_COMPOSE_FILE PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$WORKDIR/o1" "$BACKUP_SCRIPT" > /dev/null 2>&1 || r1=$?
  f1="$(used_files)"
  : > "$FAKE_DOCKER_LOG"; r2=0
  env BACKUP_COMPOSE_FILE= PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$WORKDIR/o2" "$BACKUP_SCRIPT" > /dev/null 2>&1 || r2=$?
  f2="$(used_files)"
  run_backup "$WORKDIR/o3" BACKUP_COMPOSE_FILE="$SELF_COMPOSE"; r3=$rc
  f3="$(used_files)"
  if [ "$r1$r2$r3" = 000 ] \
    && [ "$f1" = "compose -f $repo/docker-compose.traefik.yml " ] \
    && [ "$f2" = "compose -f $repo/docker-compose.traefik.yml " ] \
    && [ "$f3" = "compose -f $SELF_COMPOSE " ]; then
    pass "(o) BACKUP_COMPOSE_FILE: unset and empty use the hosted file, a set value wins"
  else
    fail "(o) compose file precedence: rc=$r1/$r2/$r3 used=[$f1] [$f2] [$f3]"
  fi
}

# ---- the compose-file guard (scripts/check-running-stack.sh), on its own, in backup.sh and
# behind the make targets. The fake docker answers `compose -f <file> ps -q` with FAKE_IDS
# (default none, plus the stopped FAKE_STOPPED_IDS) and every `docker inspect` with FAKE_INSPECT_OUT ("<project> <files>").
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
GUARD="$SCRIPT_DIR/check-running-stack.sh"
SELF_FILE="$WORKDIR/docker-compose.yml"; : > "$SELF_FILE"
HOSTED_LABEL="depsight /srv/depsight/docker-compose.traefik.yml"
SELF_LABEL="depsight /srv/depsight/docker-compose.yml"
# run_guard [--other-prod] <file> [VAR=value ...]; sets rc, out_text
run_guard() {
  local mode=()
  if [ "$1" = --other-prod ]; then mode=(--other-prod docker-compose.traefik.yml); shift; fi
  local f="$1"; shift
  : > "$FAKE_DOCKER_LOG"
  rc=0
  # DOCKER_HOST and DOCKER_CONTEXT: a real docker reached by mistake fails closed
  out_text="$(env PATH="$FAKE_BIN:$PATH" DOCKER_HOST=unix:///nonexistent DOCKER_CONTEXT=default "$@" "$GUARD" ${mode[@]+"${mode[@]}"} "$f" 2>&1)" || rc=$?
}
no_inspect() { ! grep -q '^inspect ' "$FAKE_DOCKER_LOG"; }

# (p1) no container, running or stopped: nothing to hit, passes without asking for labels
{
  run_guard "$SELF_FILE"
  if [ "$rc" -eq 0 ] && grep -q "compose -f $SELF_FILE ps -a -q" "$FAKE_DOCKER_LOG" && no_inspect; then
    pass "(p1) guard: no container of the project passes"
  else
    fail "(p1) guard no container: rc=$rc"
  fi
}

# (p2) the running containers came from the same file
{
  run_guard "$SELF_FILE" FAKE_IDS="c1 c2" FAKE_INSPECT_OUT="$SELF_LABEL"
  if [ "$rc" -eq 0 ] && [ "$(grep -c '^inspect ' "$FAKE_DOCKER_LOG")" = 2 ]; then
    pass "(p2) guard: same compose file passes (every container inspected)"
  else
    fail "(p2) guard same file: rc=$rc"
  fi
}

# (p3) the running containers came from the other file: exit 2, the message names that file
# and the right command, nothing else is called
{
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$HOSTED_LABEL"
  if [ "$rc" -eq 2 ] && grep -q "created from docker-compose.traefik.yml, not from docker-compose.yml;" <<< "$out_text" \
    && grep -q "docker compose -f docker-compose.traefik.yml " <<< "$out_text" \
    && [ "$(wc -l < "$FAKE_DOCKER_LOG" | tr -d ' ')" = 2 ]; then
    pass "(p3) guard: stack from the hosted file refused for the self-hosting file (exit 2, names the live file and the command)"
  else
    fail "(p3) guard mismatch: rc=$rc out=$out_text"
  fi
}

# (p3b) the other direction: a stack from the self-hosting file, checked against the hosted file
{
  HOSTED_FILE="$WORKDIR/docker-compose.traefik.yml"; : > "$HOSTED_FILE"
  run_guard "$HOSTED_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$SELF_LABEL"
  if [ "$rc" -eq 2 ] && grep -q "created from docker-compose.yml, not from docker-compose.traefik.yml;" <<< "$out_text"; then
    pass "(p3b) guard: stack from the self-hosting file refused for the hosted file"
  else
    fail "(p3b) guard reverse mismatch: rc=$rc out=$out_text"
  fi
}

# (p3c) one matching and one mismatching container: refused (every container counts);
# FAKE_INSPECT_OUT_<id> answers for one container
{
  run_guard "$SELF_FILE" FAKE_IDS="c1 c2" FAKE_INSPECT_OUT_c1="$SELF_LABEL" FAKE_INSPECT_OUT_c2="$HOSTED_LABEL"
  r1=$rc
  run_guard "$SELF_FILE" FAKE_IDS="c1 c2" FAKE_INSPECT_OUT_c1="$HOSTED_LABEL" FAKE_INSPECT_OUT_c2="$SELF_LABEL"
  if [ "$r1" -eq 2 ] && [ "$rc" -eq 2 ]; then
    pass "(p3c) guard: a mismatch in any container's labels refuses, whichever comes first"
  else
    fail "(p3c) guard mixed: $r1/$rc"
  fi
}

# (p4) a container without the label cannot be attributed: refused with its own message
{
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="depsight "
  if [ "$rc" -eq 2 ] && grep -q "has no com.docker.compose.project.config_files label" <<< "$out_text"; then
    pass "(p4) guard: container without the config_files label refused"
  else
    fail "(p4) guard missing label: rc=$rc out=$out_text"
  fi
}

# (p5) the override skips the check, without asking docker at all, and says so
{
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$HOSTED_LABEL" COMPOSE_GUARD_FORCE=1
  if [ "$rc" -eq 0 ] && [ ! -s "$FAKE_DOCKER_LOG" ] && grep -q "check skipped" <<< "$out_text"; then
    pass "(p5) guard: COMPOSE_GUARD_FORCE=1 skips the check"
  else
    fail "(p5) guard override: rc=$rc log=$(cat "$FAKE_DOCKER_LOG")"
  fi
}

# (p5b) only 1 and yes are an override: empty, 0, true and no are not
{
  rcs=""
  for v in "" 0 true no; do
    run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$HOSTED_LABEL" COMPOSE_GUARD_FORCE="$v"
    rcs="$rcs$rc"
  done
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$HOSTED_LABEL" COMPOSE_GUARD_FORCE=yes
  if [ "$rcs" = 2222 ] && [ "$rc" -eq 0 ]; then
    pass "(p5b) guard: COMPOSE_GUARD_FORCE empty, 0, true and no do not skip the check, yes does"
  else
    fail "(p5b) guard override values: $rcs / yes=$rc"
  fi
}

# (p5c) ps fails because compose cannot read the file (a required variable has no
# value, the fresh-host case with no .env): the message names the variable and .env
# and not the override, because the guarded compose command fails on the same file
COMPOSE_INTERP_ERR='error while interpolating services.db.environment.POSTGRES_PASSWORD: required variable POSTGRES_PASSWORD is missing a value: set POSTGRES_PASSWORD in .env (an existing database keeps its current password, depsight if you never changed it)'
{
  run_guard "$SELF_FILE" FAKE_PSQ_FAIL=1 FAKE_PSQ_ERR="$COMPOSE_INTERP_ERR"
  if [ "$rc" -eq 2 ] \
    && grep -q "required variable POSTGRES_PASSWORD is missing a value" <<< "$out_text" \
    && grep -q "POSTGRES_PASSWORD is required by the file and has no value" <<< "$out_text" \
    && grep -q "set POSTGRES_PASSWORD in the .env next to" <<< "$out_text" \
    && ! grep -q "COMPOSE_GUARD_FORCE" <<< "$out_text"; then
    pass "(p5c) guard: a compose file that cannot be interpolated names the missing variable and .env, not the override"
  else
    fail "(p5c) guard missing variable: rc=$rc out=$out_text"
  fi
}

# (p5d) any other ps failure keeps the compose answer and the old message with the
# override hint (the two cases of p5c and p5d must stay distinguishable)
{
  run_guard "$SELF_FILE" FAKE_PSQ_FAIL=1 FAKE_PSQ_ERR='error during connect: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.24/containers/json": dial unix /var/run/docker.sock: connect: no such file or directory'
  if [ "$rc" -eq 2 ] && grep -q 'error during connect' <<< "$out_text" \
    && grep -q "docker compose could not list the containers of" <<< "$out_text" \
    && grep -q "Set COMPOSE_GUARD_FORCE=1 to skip this check" <<< "$out_text"; then
    pass "(p5d) guard: another compose ps failure keeps the compose answer and the override hint"
  else
    fail "(p5d) guard other ps failure: rc=$rc out=$out_text"
  fi
}

# (p6) default mode (backup.sh, restore.sh): a label that lists several files matches when
# the file is one of them, none matching refuses
{
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="depsight /srv/a/docker-compose.override.yml,/srv/b/docker-compose.yml"
  r1=$rc
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="depsight /srv/a/docker-compose.override.yml,/srv/b/docker-compose.traefik.yml"
  if [ "$r1" -eq 0 ] && [ "$rc" -eq 2 ]; then
    pass "(p6) guard: several config files match by base name, none matching refuses"
  else
    fail "(p6) guard several files: $r1/$rc"
  fi
}

# (p6b) --other-prod docker-compose.traefik.yml (what make prod and prod-down pass): a label that
# lists the target file is refused when it also lists the other production file; the same
# label passes in default mode (backup.sh, restore.sh). A stack started with the documented
# override file (docker-compose.yml plus docker-compose.override.yml) passes in both modes.
BOTH_LABEL="depsight /srv/depsight/docker-compose.yml,/srv/depsight/docker-compose.traefik.yml"
OVERRIDE_LABEL="depsight /srv/depsight/docker-compose.yml,/srv/depsight/docker-compose.override.yml"
{
  run_guard --other-prod "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$BOTH_LABEL"
  r1=$rc; o1="$out_text"
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$BOTH_LABEL"
  r2=$rc
  run_guard --other-prod "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$SELF_LABEL"
  r3=$rc
  run_guard --other-prod "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$HOSTED_LABEL"
  r4=$rc
  run_guard --other-prod "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$OVERRIDE_LABEL"
  r5=$rc
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$OVERRIDE_LABEL"
  r6=$rc
  if [ "$r1" -eq 2 ] && grep -q "includes the other production file docker-compose.traefik.yml" <<< "$o1" \
    && [ "$r2" -eq 0 ] && [ "$r3" -eq 0 ] && [ "$r4" -eq 2 ] && [ "$r5" -eq 0 ] && [ "$r6" -eq 0 ]; then
    pass "(p6b) guard --other-prod: a stack with both production files is refused, the same label passes in default mode, the file alone and the file with the override file pass"
  else
    fail "(p6b) guard --other-prod: $r1/$r2/$r3/$r4/$r5/$r6 $o1"
  fi
}
# (p6b2) the option needs a file name
{
  rc=0; out_text="$(env PATH="$FAKE_BIN:$PATH" "$GUARD" --other-prod 2>&1)" || rc=$?
  r1=$rc
  rc=0; out_text="$(env PATH="$FAKE_BIN:$PATH" "$GUARD" --other-prod "$SELF_FILE" 2>&1)" || rc=$?
  r2=$rc
  # an empty name must not silently fall back to default mode (which would let a
  # stack from both production files pass)
  rc=0; out_text="$(env PATH="$FAKE_BIN:$PATH" DOCKER_HOST=unix:///nonexistent DOCKER_CONTEXT=default FAKE_IDS="c1" FAKE_INSPECT_OUT="$BOTH_LABEL" "$GUARD" --other-prod "" "$SELF_FILE" 2>&1)" || rc=$?
  if [ "$r1" -eq 2 ] && [ "$r2" -eq 2 ] && [ "$rc" -eq 2 ] && grep -q "usage:" <<< "$out_text"; then
    pass "(p6b2) guard: --other-prod without a file name, with an empty name or without a compose file refuses"
  else
    fail "(p6b2) guard --other-prod usage: $r1/$r2/$rc $out_text"
  fi
}

# (p6c) the hint names every live file as its own -f, and one file for BACKUP_COMPOSE_FILE
{
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="depsight /srv/a/one.yml,/srv/b/two.yml"
  o1="$out_text"; r1=$rc
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_OUT="$HOSTED_LABEL"
  if [ "$r1" -eq 2 ] && grep -q "docker compose -f one.yml -f two.yml <up" <<< "$o1" && ! grep -q "one.yml, two.yml <" <<< "$o1" \
    && grep -q "take one file" <<< "$o1" && grep -q "BACKUP_COMPOSE_FILE=docker-compose.traefik.yml" <<< "$out_text"; then
    pass "(p6c) guard: the command hint repeats -f per file and the scripts hint names a single file"
  else
    fail "(p6c) guard hint: $o1 // $out_text"
  fi
}

# (p6d) a stopped container counts: running ones are none, one stopped container came from
# the other file
{
  run_guard "$SELF_FILE" FAKE_STOPPED_IDS="c1" FAKE_INSPECT_OUT="$HOSTED_LABEL"
  r1=$rc
  run_guard "$SELF_FILE" FAKE_STOPPED_IDS="c1" FAKE_INSPECT_OUT="$SELF_LABEL"
  if [ "$r1" -eq 2 ] && [ "$rc" -eq 0 ] && grep -q 'ps -a -q' "$FAKE_DOCKER_LOG"; then
    pass "(p6d) guard: a stopped container of the other file is refused, one of the same file passes"
  else
    fail "(p6d) guard stopped: $r1/$rc"
  fi
}

# (p7) docker cannot be asked: refused, nothing is passed on
{
  run_guard "$SELF_FILE" FAKE_PSQ_FAIL=1
  r1=$rc
  run_guard "$SELF_FILE" FAKE_IDS="c1" FAKE_INSPECT_FAIL=1
  if [ "$r1" -eq 2 ] && [ "$rc" -eq 2 ] && grep -q "docker inspect failed" <<< "$out_text"; then
    pass "(p7) guard: a failing compose ps or inspect refuses"
  else
    fail "(p7) guard docker failure: $r1/$rc"
  fi
}

# (p8) bad usage and a missing file
{
  run_guard "$WORKDIR/no-such.yml"
  r1=$rc
  rc=0; out_text="$(env PATH="$FAKE_BIN:$PATH" "$GUARD" 2>&1)" || rc=$?
  if [ "$r1" -eq 2 ] && [ "$rc" -eq 2 ]; then
    pass "(p8) guard: missing file and missing argument refuse"
  else
    fail "(p8) guard usage: $r1/$rc"
  fi
}

# (q) backup.sh runs the guard before it writes anything. Precedence in the guard: the
# override wins over a mismatch; with no override a mismatch beats a running db service.
{
  d="$WORKDIR/q1"
  run_backup "$d" FAKE_IDS="c1" FAKE_INSPECT_OUT="depsight /srv/depsight/docker-compose.traefik.yml"
  r1=$rc; o1="$out_text"; no_dump1=1; grep -q pg_dump "$FAKE_DOCKER_LOG" && no_dump1=0
  d2="$WORKDIR/q2"
  run_backup "$d2" FAKE_IDS="c1" FAKE_INSPECT_OUT="depsight /srv/depsight/compose.yml"
  r2=$rc
  d3="$WORKDIR/q3"
  run_backup "$d3" FAKE_IDS="c1" FAKE_INSPECT_OUT="depsight /srv/depsight/docker-compose.traefik.yml" COMPOSE_GUARD_FORCE=1
  r3=$rc
  if [ "$r1" -eq 2 ] && [ "$no_dump1" = 1 ] && [ ! -d "$d" ] && grep -q "created from docker-compose.traefik.yml, not from compose.yml;" <<< "$o1" \
    && [ "$r2" -eq 0 ] && [ "$(count_sql "$d2")" = 1 ] \
    && [ "$r3" -eq 0 ] && [ "$(count_sql "$d3")" = 1 ]; then
    pass "(q) backup.sh: stack from another file refused before dumping (exit 2, no directory), same file and the override go on"
  else
    fail "(q) backup.sh guard: $r1 no_dump=$no_dump1 dir=$([ -d "$d" ] && echo yes || echo no) $r2/$r3"
  fi
}

# (r) the make targets call the guard before docker compose. The fake docker is on PATH,
# so `make prod` here changes nothing; an unexpected docker call exits 9. run_make <VAR=value ...> -- <make args>
run_make() {
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  shift
  : > "$FAKE_DOCKER_LOG"
  rc=0
  # DOCKER_HOST and DOCKER_CONTEXT: a real docker reached by mistake fails closed
  out_text="$(env PATH="$FAKE_BIN:$PATH" DOCKER_HOST=unix:///nonexistent DOCKER_CONTEXT=default ${envs[@]+"${envs[@]}"} make -C "$REPO_DIR" "$@" 2>&1)" || rc=$?
}
sent_up() { grep -q '^compose -f docker-compose.yml up ' "$FAKE_DOCKER_LOG"; }
# any step of make prod: the image build, the schema step or the start
sent_prod() { grep -qE '^compose -f docker-compose.yml (build|run|up) ' "$FAKE_DOCKER_LOG"; }
# the number of the first log line that is exactly this compose call, empty when not sent
line_of() { grep -nxF "compose -f docker-compose.yml $1" "$FAKE_DOCKER_LOG" | head -1 | cut -d: -f1 || true; }
sent_down() { grep -q 'compose -f docker-compose.yml down' "$FAKE_DOCKER_LOG"; }
if command -v make > /dev/null 2>&1; then
  # (r1) nothing running: the guard asks, then prod goes through; prod-down too
  run_make -- prod; a=$rc; l_ps="$(grep -n 'ps -a -q' "$FAKE_DOCKER_LOG" | head -1 | cut -d: -f1 || true)"
  l_build="$(line_of 'build app')"; l_run="$(line_of 'run --rm -T --build migrate')"; l_up="$(line_of 'up -d --wait --force-recreate app')"
  run_make -- prod-down; b=$rc
  if [ "$a" -eq 0 ] && [ "$b" -eq 0 ] && [ -n "$l_ps" ] && [ -n "$l_build" ] && [ -n "$l_run" ] && [ -n "$l_up" ] \
    && [ "$l_ps" -lt "$l_build" ] && [ "$l_build" -lt "$l_run" ] && [ "$l_run" -lt "$l_up" ] && sent_down; then
    pass "(r1) make prod and prod-down: nothing running passes; the guard, then the image build, the schema step and the start"
  else
    fail "(r1) make nothing running: $a/$b ps=$l_ps build=$l_build run=$l_run up=$l_up"
  fi
  # (r2) same file: passes
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="depsight /srv/depsight/docker-compose.yml" -- prod; a=$rc; up_a=0; sent_up && up_a=1
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="depsight /srv/depsight/docker-compose.yml" -- prod-down; b=$rc; dn_b=0; sent_down && dn_b=1
  if [ "$a" -eq 0 ] && [ "$b" -eq 0 ] && [ "$up_a" = 1 ] && [ "$dn_b" = 1 ]; then
    pass "(r2) make prod and prod-down: stack from docker-compose.yml passes"
  else
    fail "(r2) make same file: $a/$b up=$up_a down=$dn_b"
  fi
  # (r3) hosted stack: both refused, no up or down reaches docker, the message names the file
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" -- prod; a=$rc; o_a="$out_text"; up_a=0; sent_prod && up_a=1
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" -- prod-down; b=$rc; o_b="$out_text"; dn_b=0; sent_down && dn_b=1
  if [ "$a" -ne 0 ] && [ "$b" -ne 0 ] && [ "$up_a" = 0 ] && [ "$dn_b" = 0 ] \
    && grep -q "docker compose -f docker-compose.traefik.yml" <<< "$o_a" && grep -q "docker compose -f docker-compose.traefik.yml" <<< "$o_b"; then
    pass "(r3) make prod and prod-down: hosted stack refused, no build, run, up or down sent"
  else
    fail "(r3) make hosted stack: $a/$b up=$up_a down=$dn_b"
  fi
  # (r4) the override: FORCE=1 and FORCE=yes skip the guard; FORCE=0 and an empty FORCE do not
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" -- prod FORCE=1; a=$rc; up_a=0; sent_up && up_a=1; asked_a=0; grep -q 'ps -a -q' "$FAKE_DOCKER_LOG" && asked_a=1
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" -- prod-down FORCE=yes; b=$rc; dn_b=0; sent_down && dn_b=1
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" -- prod FORCE=0; c=$rc
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" -- prod FORCE=; d=$rc
  # FORCE from the shell environment is not an override, only FORCE on the command line is
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" FORCE=1 -- prod; e=$rc; up_e=0; sent_prod && up_e=1
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" FORCE=1 -- prod-down; f=$rc; dn_f=0; sent_down && dn_f=1
  # COMPOSE_GUARD_FORCE=0 in the environment is not an override either; =1 is
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" COMPOSE_GUARD_FORCE=0 -- prod; g=$rc
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" COMPOSE_GUARD_FORCE=1 -- prod; h=$rc
  if [ "$a" -eq 0 ] && [ "$up_a" = 1 ] && [ "$asked_a" = 0 ] && [ "$b" -eq 0 ] && [ "$dn_b" = 1 ] && [ "$c" -ne 0 ] && [ "$d" -ne 0 ] \
    && [ "$e" -ne 0 ] && [ "$up_e" = 0 ] && [ "$f" -ne 0 ] && [ "$dn_f" = 0 ] && [ "$g" -ne 0 ] && [ "$h" -eq 0 ]; then
    pass "(r4) make FORCE=1 and FORCE=yes on the command line skip the guard; FORCE=0, an empty FORCE and FORCE in the shell environment do not; COMPOSE_GUARD_FORCE=0 does not, =1 does"
  else
    fail "(r4) make FORCE: $a/$b/$c/$d/$e/$f/$g/$h up=$up_a down=$dn_b asked=$asked_a env=$up_e/$dn_f"
  fi
  # (r6) a stopped container of the hosted stack: prod and prod-down are refused too, and so is
  # a stack created from both production files; a stopped container of the same file passes
  run_make FAKE_STOPPED_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" -- prod; a=$rc; up_a=0; sent_prod && up_a=1
  run_make FAKE_STOPPED_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL" -- prod-down; b=$rc; dn_b=0; sent_down && dn_b=1
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$BOTH_LABEL" -- prod; c=$rc; up_c=0; sent_prod && up_c=1
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$BOTH_LABEL" -- prod-down; d=$rc; dn_d=0; sent_down && dn_d=1
  run_make FAKE_STOPPED_IDS=c1 FAKE_INSPECT_OUT="depsight /srv/depsight/docker-compose.yml" -- prod; e=$rc
  # a self-host stack started with the documented override file: prod and prod-down go through
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$OVERRIDE_LABEL" -- prod; f=$rc; up_f=0; sent_up && up_f=1
  run_make FAKE_IDS=c1 FAKE_INSPECT_OUT="$OVERRIDE_LABEL" -- prod-down; g=$rc; dn_g=0; sent_down && dn_g=1
  if [ "$a" -ne 0 ] && [ "$up_a" = 0 ] && [ "$b" -ne 0 ] && [ "$dn_b" = 0 ] \
    && [ "$c" -ne 0 ] && [ "$up_c" = 0 ] && [ "$d" -ne 0 ] && [ "$dn_d" = 0 ] && [ "$e" -eq 0 ] \
    && [ "$f" -eq 0 ] && [ "$up_f" = 1 ] && [ "$g" -eq 0 ] && [ "$dn_g" = 1 ]; then
    pass "(r6) make prod and prod-down: a stopped hosted container and a stack from both production files are refused; a stopped container of docker-compose.yml and a stack with docker-compose.override.yml pass"
  else
    fail "(r6) make stopped/both/override: $a/$b/$c/$d/$e/$f/$g up=$up_a/$up_c/$up_f down=$dn_b/$dn_d/$dn_g"
  fi
  # (r7) a failing step of make prod ends the target non-zero and nothing after it is sent
  steps_sent() { awk '$1 == "compose" && $4 ~ /^(build|run|up)$/ { printf "%s ", $4 }' "$FAKE_DOCKER_LOG"; }
  got=""
  for switch in FAKE_BUILD_FAIL FAKE_RUN_FAIL FAKE_UP_FAIL; do
    run_make "$switch=1" -- prod
    got="$got$switch:$([ "$rc" -ne 0 ] && echo failed || echo passed):$(steps_sent);"
  done
  if [ "$got" = "FAKE_BUILD_FAIL:failed:build ;FAKE_RUN_FAIL:failed:build run ;FAKE_UP_FAIL:failed:build run up ;" ]; then
    pass "(r7) make prod: a failing image build, schema step or health wait fails the target and stops there"
  else
    fail "(r7) make failing step: $got"
  fi
  # (r8) compose can ask before it recreates a volume whose configuration changed (the data is
  # lost): the schema step and the start get no input, so an answer on make's stdin is not read
  run_make FAKE_READ_STDIN=1 -- prod <<< $'y\ny'
  if [ "$rc" -eq 0 ] && sent_up && ! grep -q '^stdin:' "$FAKE_DOCKER_LOG"; then
    pass "(r8) make prod: no compose call can take an answer from stdin"
  else
    fail "(r8) make stdin: rc=$rc $(grep '^stdin:' "$FAKE_DOCKER_LOG" || true)"
  fi
  # (r9) the self-hosting backup and restore targets name docker-compose.yml. backup-selfhost is a
  # dry run (make prints the recipe). restore-selfhost runs for real against a stub
  # scripts/restore.sh that reports what reaches it: RESTORE_MIGRATE_SERVICE stays unset (the
  # migrate service runs) unless the make command line or the environment passes it empty (the
  # schema step is skipped), the command line wins over the environment, and no stdin is passed on.
  run_make -- -n backup-selfhost; a=$rc; o_a="$out_text"
  stub_dir="$WORKDIR/r9"; mkdir -p "$stub_dir/scripts"
  cat > "$stub_dir/scripts/restore.sh" <<'STUB'
#!/usr/bin/env bash
if IFS= read -r line; then in="$line"; else in=none; fi
echo "file=${BACKUP_COMPOSE_FILE-unset} migrate=${RESTORE_MIGRATE_SERVICE-unset} args=$* stdin=$in"
STUB
  chmod +x "$stub_dir/scripts/restore.sh"
  # <environment value or -> <make command line value or -> <what restore.sh must see>
  got=""; want=""
  while read -r in_env on_line seen; do
    envs=(); vars=()
    [ "$in_env" = - ] || envs=(RESTORE_MIGRATE_SERVICE="${in_env#=}")
    [ "$on_line" = - ] || vars=(RESTORE_MIGRATE_SERVICE="${on_line#=}")
    seen_text="$(env -u RESTORE_MIGRATE_SERVICE -u MAKEFLAGS ${envs[@]+"${envs[@]}"} make -s -C "$stub_dir" -f "$REPO_DIR/Makefile" \
      restore-selfhost FILE=dump.sql CONFIRM=yes ${vars[@]+"${vars[@]}"} 2>&1 <<< y | tr -s ' ')"
    got="$got$seen_text;"
    want="${want}file=docker-compose.yml migrate=${seen#=} args=--yes dump.sql stdin=none;"
  done <<'ROWS'
- - unset
- = =
= - =
schema = =
ROWS
  if [ "$a" -eq 0 ] && grep -q '^BACKUP_COMPOSE_FILE=docker-compose.yml scripts/backup.sh' <<< "$o_a" && [ "$got" = "$want" ]; then
    pass "(r9) make backup-selfhost and restore-selfhost pass the self-hosting file, the restore leaves the migrate service alone unless it is passed empty"
  else
    fail "(r9) make selfhost targets: $a $o_a // $got"
  fi
  # (r5) make backup passes the guard on to backup.sh: refused on a mismatch, FORCE=1 goes on
  run_make BACKUP_DIR="$WORKDIR/r5a" FAKE_IDS=c1 FAKE_INSPECT_OUT="$SELF_LABEL" -- backup; a=$rc; dir_a=0; [ -d "$WORKDIR/r5a" ] && dir_a=1
  run_make BACKUP_DIR="$WORKDIR/r5b" FAKE_IDS=c1 FAKE_INSPECT_OUT="$SELF_LABEL" -- backup FORCE=1; b=$rc
  if [ "$a" -ne 0 ] && [ "$dir_a" = 0 ] && [ "$b" -eq 0 ] && [ "$(count_sql "$WORKDIR/r5b")" = 1 ]; then
    pass "(r5) make backup: refused on a mismatch before writing, FORCE=1 reaches backup.sh as COMPOSE_GUARD_FORCE"
  else
    fail "(r5) make backup: $a dir=$dir_a $b"
  fi
else
  echo "SKIP: (r) make is not installed"
fi

# ---- --check mode: it reads BACKUP_DIR only, so it must never reach docker, never
# write, delete, rotate or create anything, and it must work while the stack is down.
# run_check <dir> [VAR=value ...]; sets rc, out_text (stdout only) and err_text (stderr
# only). Every row asserts on the stream the mode documents: the reason of a failed check
# on stderr with stdout empty, the line of a passing check on stdout with stderr empty.
run_check() {
  local dir="$1"; shift
  : > "$FAKE_DOCKER_LOG"
  rc=0
  env PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$dir" BACKUP_COMPOSE_FILE="$COMPOSE_FILE" \
    "$@" "$BACKUP_SCRIPT" --check > "$WORKDIR/check.out" 2> "$WORKDIR/check.err" || rc=$?
  out_text="$(cat "$WORKDIR/check.out")"
  err_text="$(cat "$WORKDIR/check.err")"
}
# A passing --check run: its line on stdout, nothing on stderr, no docker call
passing_check() { grep -qF "$1" <<< "$out_text" && [ -z "$err_text" ] && ! used_docker; }
used_docker() { [ -s "$FAKE_DOCKER_LOG" ]; }
# touch_age <file> <hours>: mtime to now minus that many hours (negative for a time in
# the future). GNU and BSD date spell the epoch argument differently; both forms are tried.
touch_age() {
  local ts
  ts="$(date -r "$(( $(date +%s) - $2 * 3600 ))" +%Y%m%d%H%M.%S 2>/dev/null || date -d "@$(( $(date +%s) - $2 * 3600 ))" +%Y%m%d%H%M.%S)"
  touch -t "$ts" "$1"
}
# dump_age <dir> <name> <hours ago>: a valid dump published at that age
dump_age() { valid_dump_body > "$1/$2"; touch_age "$1/$2" "$3"; }

# (s1) a fresh valid newest dump passes: exit 0 naming the file and its age, no docker
# call, and the directory is left exactly as it was (older dump and temp file kept). The
# fresh dump has the OLDER name and the older one the fresher modification time, so this
# row can only pass when the newest file is the one modification time makes it (an
# ordering by name, or a reverse one, picks the 100 h old dump and fails the row)
{
  d="$WORKDIR/s1"; mkdir -p "$d"
  dump_age "$d" depsight-20300101_000000.sql 100
  valid_dump_body > "$d/depsight-20200101_000000.sql"
  : > "$d/.depsight-20300101_000000.1.sql.tmp"
  before="$(find "$d" -maxdepth 1 | sort)"
  run_check "$d"
  after="$(find "$d" -maxdepth 1 | sort)"
  if [ "$rc" -eq 0 ] && passing_check "$d/depsight-20200101_000000.sql" && [ "$before" = "$after" ] \
    && grep -qE 'is [0-9]+ h [0-9]+ min old, within the limit of 26 h' <<< "$out_text" \
    && ! grep -qF 'depsight-20300101_000000.sql' <<< "$out_text" \
    && [ "$(count_sql "$d")" = 2 ] && [ "$(count_tmp "$d")" = 1 ]; then
    pass "(s1) --check: fresh newest dump passes with its name and age, no docker call, directory untouched (newest by modification time, not by name)"
  else
    fail "(s1) --check fresh dump: rc=$rc docker=$( used_docker && echo yes || echo no) changed=$([ "$before" = "$after" ] && echo no || echo yes) out=[$out_text] err=[$err_text]"
  fi
}

# (s2) no dump to check: an empty directory, and a directory that holds only a fresh
# hidden temp file (a temp file is not a dump): exit 4 each, with its own reason
{
  d="$WORKDIR/s2a"; mkdir -p "$d"
  run_check "$d"; r1=$rc; e1="$err_text"; o1="$out_text"
  d2="$WORKDIR/s2b"; mkdir -p "$d2"
  : > "$d2/.depsight-20300101_000000.1.sql.tmp"
  run_check "$d2"; r2=$rc; e2="$err_text"; o2="$out_text"
  if [ "$r1" = 4 ] && grep -qF "no dump: no depsight-*.sql file in $d" <<< "$e1" && [ -z "$o1" ] \
    && [ "$r2" = 4 ] && grep -qF "no dump: no depsight-*.sql file in $d2" <<< "$e2" && [ -z "$o2" ] && ! used_docker; then
    pass "(s2) --check: no dump in the directory (empty, or only a hidden temp file) -> exit 4 with the reason"
  else
    fail "(s2) --check no dump: $r1/$r2 [$e1] [$e2]"
  fi
}

# (s3) BACKUP_DIR does not exist, and BACKUP_DIR is a regular file: exit 4 naming it with
# the same reason, and the check does not create anything
{
  d="$WORKDIR/s3"
  run_check "$d"
  r1=$rc; e1="$err_text"; o1="$out_text"
  f="$WORKDIR/s3_file"; : > "$f"
  run_check "$f"; r2=$rc; e2="$err_text"; o2="$out_text"
  stray="$REPO_DIR/.backup-test-stray-check-$$"
  run_check "$stray"; r3=$rc; e3="$err_text"; o3="$out_text"
  if [ "$r3" = 2 ] && grep -qF "BACKUP_DIR $stray is inside the checkout but not backups/" <<< "$e3" \
    && [ -z "$o3" ] && [ ! -e "$stray" ] \
    && [ "$r1" = 4 ] && grep -qF "no dump: BACKUP_DIR $d does not exist or is not a directory" <<< "$e1" \
    && [ -z "$o1" ] && [ ! -e "$d" ] \
    && [ "$r2" = 4 ] && grep -qF "no dump: BACKUP_DIR $f does not exist or is not a directory" <<< "$e2" \
    && [ -z "$o2" ] && ! used_docker; then
    pass "(s3) --check: BACKUP_DIR missing or a regular file -> exit 4, inside the checkout -> exit 2, each with the reason, nothing is created"
  else
    fail "(s3) --check missing dir: $r1/$r2/$r3 exists=$([ -e "$d" ] && echo yes || echo no) [$e1] [$e2] [$e3]"
  fi
}

# (s4) the newest dump is older than the limit: exit 4 naming file, age and limit, and
# the same dump passes when BACKUP_MAX_AGE_HOURS allows that age (the limit is configurable)
{
  d="$WORKDIR/s4"; mkdir -p "$d"
  dump_age "$d" depsight-20300101_000000.sql 30
  run_check "$d"; r1=$rc; e1="$err_text"; o1="$out_text"
  run_check "$d" BACKUP_MAX_AGE_HOURS=31; r2=$rc; e2="$err_text"; o2="$out_text"
  if [ "$r1" = 4 ] && grep -qF "too old: newest dump $d/depsight-20300101_000000.sql is " <<< "$e1" \
    && grep -qF "old, over the limit of 26 h (BACKUP_MAX_AGE_HOURS)" <<< "$e1" && [ -z "$o1" ] \
    && [ "$r2" = 0 ] && grep -qF "within the limit of 31 h" <<< "$o2" && [ -z "$e2" ] && ! used_docker; then
    pass "(s4) --check: newest dump older than the limit -> exit 4; the same dump passes with a higher BACKUP_MAX_AGE_HOURS"
  else
    fail "(s4) --check too old: $r1/$r2 [$e1] [$o2]"
  fi
}

# (s5) a daily job passes the default: a dump 25 h old is within the default 26 h, a
# dump 27 h old is not (the margin either side of a daily cadence). The passing half
# pins the age the message prints (25 h), not just that it printed some age. With the
# clock fixed to the second, the limit is inclusive: 26 h passes, one second more fails,
# and the minutes of the message are exact.
{
  d="$WORKDIR/s5"; mkdir -p "$d"
  dump_age "$d" depsight-20300101_000000.sql 25
  run_check "$d"; r1=$rc; o1="$out_text"; e1="$err_text"
  touch_age "$d/depsight-20300101_000000.sql" 27
  run_check "$d"; r2=$rc; o2="$out_text"; e2="$err_text"
  m="$(stat -c %Y "$d/depsight-20300101_000000.sql" 2>/dev/null || stat -f %m "$d/depsight-20300101_000000.sql")"
  run_check "$d" FAKE_DATE="$((m + 26 * 3600))"; r3=$rc
  run_check "$d" FAKE_DATE="$((m + 26 * 3600 + 1))"; r4=$rc
  run_check "$d" FAKE_DATE="$((m + 25 * 3600 + 1800))"; o5="$out_text"
  if [ "$r3" = 0 ] && [ "$r4" = 4 ] && grep -qF " is 25 h 30 min old, " <<< "$o5" && [ "$r1" = 0 ] && grep -qF "newest dump $d/depsight-20300101_000000.sql is 25 h " <<< "$o1" \
    && grep -qF "within the limit of 26 h" <<< "$o1" && [ -z "$e1" ] \
    && [ "$r2" = 4 ] && grep -qF "over the limit of 26 h" <<< "$e2" && [ -z "$o2" ] && ! used_docker; then
    pass "(s5) --check: default 26 h passes a 25 h old dump (the message says 25 h) and one exactly 26 h old, refuses one a second or an hour older"
  else
    fail "(s5) --check default limit: $r1/$r2/$r3/$r4 [$o1] [$e2] [$o5]"
  fi
}

# (s5b) the size floor is inclusive: a dump of exactly 1024 bytes with its marker passes,
# one byte less is truncated
{
  d="$WORKDIR/s5b"; mkdir -p "$d"; got=""
  marker='-- PostgreSQL database dump complete'
  for size in 1024 1023; do
    printf '%0*d\n%s\n' "$((size - ${#marker} - 2))" 0 "$marker" > "$d/depsight-20300101_000000.sql"
    run_check "$d"
    got="$got$(wc -c < "$d/depsight-20300101_000000.sql" | tr -d ' '):$rc;"
  done
  if [ "$got" = "1024:0;1023:4;" ]; then
    pass "(s5b) --check: a dump of exactly 1024 bytes passes, 1023 bytes is truncated"
  else
    fail "(s5b) --check size floor: $got"
  fi
}

# (s6) the newest file decides alone: a truncated newest dump is refused (exit 4, its own
# reason) beside a valid older dump, in all three shapes the dump validation refuses:
# below the size floor, without the marker, with the marker only inside a data row
{
  got=""
  for kind in tiny no_marker marker_in_row; do
    d="$WORKDIR/s6_$kind"; mkdir -p "$d"
    valid_dump_body > "$d/depsight-20200101_000000.sql"
    touch_age "$d/depsight-20200101_000000.sql" 2
    newest="$d/depsight-20300101_000000.sql"
    case "$kind" in
      tiny) head -c 300 "$WORKDIR/valid_dump.sql" > "$newest" ;;
      no_marker)
        { printf -- '-- PostgreSQL database dump\n'
          for i in $(seq 1 80); do printf -- 'INSERT INTO t VALUES (%d);\n' "$i"; done; } > "$newest" ;;
      marker_in_row)
        { printf -- '-- PostgreSQL database dump\n'
          for i in $(seq 1 80); do printf -- 'INSERT INTO t VALUES (%d);\n' "$i"; done
          printf -- 'x -- PostgreSQL database dump complete\n'; } > "$newest" ;;
    esac
    case "$kind" in
      tiny) reason="is 300 bytes, below the 1024-byte floor" ;;
      *) reason="has no '-- PostgreSQL database dump complete' line" ;;
    esac
    run_check "$d"
    grep -qF "truncated: newest dump $newest $reason" <<< "$err_text" \
      && [ -z "$out_text" ] && ok=ok || ok=wrongreason
    got="$got$kind:$rc/$ok;"
  done
  if [ "$got" = "tiny:4/ok;no_marker:4/ok;marker_in_row:4/ok;" ] && ! used_docker; then
    pass "(s6) --check: a truncated newest dump is refused (exit 4) although an older dump is valid: size floor, missing marker, marker inside a row"
  else
    fail "(s6) --check truncated newest: $got"
  fi
}

# (s7) a modification time in the future counts as fresh (decided on purpose)
{
  d="$WORKDIR/s7"; mkdir -p "$d"
  valid_dump_body > "$d/depsight-20300101_000000.sql"
  touch_age "$d/depsight-20300101_000000.sql" -100
  run_check "$d"
  if [ "$rc" -eq 0 ] && passing_check "newest dump $d/depsight-20300101_000000.sql is 0 h 0 min old" \
    && grep -qF "within the limit of 26 h" <<< "$out_text"; then
    pass "(s7) --check: a dump with a modification time in the future counts as fresh (the age is reported as 0 h)"
  else
    fail "(s7) --check future mtime: rc=$rc out=[$out_text] err=[$err_text]"
  fi
}

# (s8) BACKUP_MAX_AGE_HOURS values, each its own row: zero, negative, a fraction, a word,
# over 876000, more than 6 digits and a digit string that wraps to a small number in
# 64-bit arithmetic are refused with exit 2 like KEEP_DAYS (in check mode, before
# anything is read); 1, 26 and 876000 are used as given. The variable belongs to this
# mode alone: the same bad value in a dump run is ignored, the dump is written and the
# run exits 0.
{
  d="$WORKDIR/s8"; mkdir -p "$d"
  valid_dump_body > "$d/depsight-20300101_000000.sql"
  got=""
  for spec in "0:2" "-1:2" "1.5:2" "abc:2" "876001:2" "0000000000:2" "0000026:2" "18446744073709551642:2" "1:0" "26:0" "876000:0"; do
    v="${spec%:*}"; want="${spec##*:}"
    run_check "$d" BACKUP_MAX_AGE_HOURS="$v"
    if [ "$rc" != "$want" ]; then
      got="$got$v:wrong$rc(want$want);"
    elif [ "$want" = 2 ] && { ! grep -qF "BACKUP_MAX_AGE_HOURS" <<< "$err_text" || [ -n "$out_text" ]; }; then
      got="$got$v:no_reason;"
    fi
  done
  before="$(count_sql "$d")"
  run_backup "$d" BACKUP_MAX_AGE_HOURS=abc
  if [ -z "$got" ] && [ "$rc" = 0 ] && [ "$(count_sql "$d")" = "$((before + 1))" ]; then
    pass "(s8) --check: BACKUP_MAX_AGE_HOURS 0, -1, 1.5, abc, 876001, 10 digits and a 20-digit value that wraps are refused with exit 2 and their reason on stderr; 1, 26 and 876000 are accepted; a bad value in a dump run is ignored and the dump is written"
  else
    fail "(s8) --check hours table: [$got] dump_run=$rc dumps=$(count_sql "$d")/$before"
  fi
}

# (s8b) a leading zero is read as decimal, never as octal and never as the arithmetic
# error bash makes of a bare 08: 08 h lets a 7 h old dump pass and refuses a 9 h old one;
# an empty value is the same as unset, so the default 26 applies
{
  d="$WORKDIR/s8b"; mkdir -p "$d"
  dump_age "$d" depsight-20300101_000000.sql 7
  run_check "$d" BACKUP_MAX_AGE_HOURS=08; r1=$rc; o1="$out_text"; e1="$err_text"
  touch_age "$d/depsight-20300101_000000.sql" 9
  run_check "$d" BACKUP_MAX_AGE_HOURS=08; r2=$rc; o2="$out_text"; e2="$err_text"
  run_check "$d" BACKUP_MAX_AGE_HOURS=; r3=$rc; o3="$out_text"; e3="$err_text"
  touch_age "$d/depsight-20300101_000000.sql" 30
  run_check "$d" BACKUP_MAX_AGE_HOURS=; r4=$rc
  if [ "$r1" = 0 ] && grep -qF "within the limit of 8 h" <<< "$o1" && [ -z "$e1" ] \
    && [ "$r2" = 4 ] && grep -qF "over the limit of 8 h" <<< "$e2" && [ -z "$o2" ] \
    && [ "$r3" = 0 ] && grep -qF "within the limit of 26 h" <<< "$o3" && [ -z "$e3" ] && [ "$r4" = 4 ]; then
    pass "(s8b) --check: BACKUP_MAX_AGE_HOURS 08 is 8 hours (decimal, not octal, not an error); an empty value is the default 26"
  else
    fail "(s8b) --check leading zero: $r1/$r2/$r3/$r4 [$e1] [$e2] [$e3]"
  fi
}

# (s9) an unknown argument, an empty argument, and --check with an argument after it:
# exit 2, no dump taken, the existing dumps left alone. An empty argument is an argument
# given, so it is refused; a run with no argument at all is the dump run (restore.sh).
{
  d="$WORKDIR/s9"; mkdir -p "$d"
  valid_dump_body > "$d/depsight-20300101_000000.sql"
  got=""
  for spec in "--chekc" "-c" "backups/depsight-x.sql" "--check extra" "--check --check"; do
    : > "$FAKE_DOCKER_LOG"; rc=0
    # shellcheck disable=SC2086  # deliberate split: every entry is one or two plain arguments
    env PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" BACKUP_COMPOSE_FILE="$COMPOSE_FILE" "$BACKUP_SCRIPT" $spec \
      >/dev/null 2>&1 || rc=$?
    got="$got$rc"
  done
  rc=0
  env PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" BACKUP_COMPOSE_FILE="$COMPOSE_FILE" "$BACKUP_SCRIPT" "" \
    >/dev/null 2>&1 || rc=$?
  empty_arg=$rc
  if [ "$got" = 22222 ] && [ "$empty_arg" = 2 ] && [ "$(count_sql "$d")" = 1 ] \
    && [ "$(count_tmp "$d")" = 0 ] && ! grep -q pg_dump "$FAKE_DOCKER_LOG"; then
    pass "(s9) --check: an unknown argument, an empty argument, an argument after --check or two --check refuse with exit 2 and take no dump"
  else
    fail "(s9) unknown argument: $got empty=$empty_arg dumps=$(count_sql "$d")"
  fi
}

# (s10) the check never asks docker: a stack without a running db, a stack created from
# the other compose file, a failing compose ps and a compose file or hook that does not
# exist all leave --check at exit 0 (the check needs only BACKUP_DIR)
{
  d="$WORKDIR/s10"; mkdir -p "$d"
  valid_dump_body > "$d/depsight-20300101_000000.sql"
  run_check "$d" FAKE_RUNNING=app; r1=$rc; a1=0; used_docker && a1=1
  run_check "$d" FAKE_RUNNING=app FAKE_IDS=c1 FAKE_INSPECT_OUT="$HOSTED_LABEL"; r2=$rc; a2=0; used_docker && a2=1
  run_check "$d" FAKE_PS_FAIL=1 FAKE_PSQ_FAIL=1 FAKE_INSPECT_FAIL=1; r3=$rc; a3=0; used_docker && a3=1
  run_check "$d" BACKUP_COMPOSE_FILE="$WORKDIR/no-such-compose.yml" BACKUP_OFFHOST_HOOK="$WORKDIR/no-such-hook.sh"; r4=$rc
  # started by its bare name from its own directory, as `bash backup.sh`
  r5=0; (cd "$SCRIPT_DIR" && env PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$d" bash backup.sh --check) >/dev/null 2>&1 || r5=$?
  if [ "$r5" = 0 ] && [ "$r1" = 0 ] && [ "$r2" = 0 ] && [ "$r3" = 0 ] && [ "$r4" = 0 ] && [ "$a1$a2$a3" = 000 ]; then
    pass "(s10) --check: works while the stack is down, for a stack of the other compose file, when compose cannot be asked and without a compose file or hook, and calls no docker command"
  else
    fail "(s10) --check no docker: $r1/$r2/$r3/$r4/$r5 docker=$a1$a2$a3"
  fi
}

# (s11) the check rotates and reaps nothing even when KEEP_FILES and KEEP_DAYS demand it
{
  d="$WORKDIR/s11"; mkdir -p "$d"
  for i in $(seq 1 20); do
    n="$(printf '%02d' "$i")"
    echo old > "$d/depsight-202001${n}_000000.sql"
    touch -t "2020010100$n" "$d/depsight-202001${n}_000000.sql"
  done
  valid_dump_body > "$d/depsight-20300101_000000.sql"
  : > "$d/.depsight-old.1.sql.tmp"; touch -t 202001010000 "$d/.depsight-old.1.sql.tmp"
  : > "$d/.depsight-new.2.sql.tmp"
  run_check "$d" KEEP_FILES=abc KEEP_DAYS=0; r1=$rc
  run_check "$d" KEEP_FILES=1 KEEP_DAYS=1
  if [ "$r1" -eq 0 ] && [ "$rc" -eq 0 ] && [ "$(count_sql "$d")" = 21 ] && [ "$(count_tmp "$d")" = 2 ] \
    && [ -e "$d/depsight-20200101_000000.sql" ] && [ -e "$d/.depsight-old.1.sql.tmp" ] && ! used_docker; then
    pass "(s11) --check: writes, deletes and rotates nothing even with KEEP_FILES=1 and KEEP_DAYS=1, reaps no temp file and does not validate KEEP_*"
  else
    fail "(s11) --check no rotation: rc=$r1/$rc sql=$(count_sql "$d") tmp=$(count_tmp "$d")"
  fi
}

# (s12) a directory or a newest dump that cannot be read is a read failure, not "no dump":
# exit 4 with its own reason on stderr, nothing on stdout, no docker call and no dump
# written (the check ends with 0, 2 or 4 whatever fails inside it, so it can never fall
# through to the dump below). The row is skipped when the driver runs as root, which
# reads a mode-000 file anyway.
{
  if [ "$(id -u)" = 0 ]; then
    echo "SKIP: (s12) --check unreadable: running as root, which reads mode-000 files"
  else
    got=""
    d="$WORKDIR/s12_dir"; mkdir -p "$d"
    valid_dump_body > "$d/depsight-20300101_000000.sql"
    chmod 000 "$d"
    run_check "$d"; chmod 755 "$d"
    [ "$rc" = 4 ] && grep -qF "cannot read: BACKUP_DIR $d cannot be listed" <<< "$err_text" \
      && [ -z "$out_text" ] && ! used_docker && ok=ok || ok="rc=$rc/[$err_text]"
    got="$got$ok;"
    d="$WORKDIR/s12_file"; mkdir -p "$d"
    valid_dump_body > "$d/depsight-20300101_000000.sql"
    chmod 000 "$d/depsight-20300101_000000.sql"
    run_check "$d"; chmod 600 "$d/depsight-20300101_000000.sql"
    [ "$rc" = 4 ] && grep -qF "cannot read: newest dump $d/depsight-20300101_000000.sql cannot be read" <<< "$err_text" \
      && [ -z "$out_text" ] && ! used_docker \
      && [ "$(count_sql "$d")" = 1 ] && [ "$(count_tmp "$d")" = 0 ] && ok=ok || ok="rc=$rc/[$err_text]"
    got="$got$ok;"
    d="$WORKDIR/s12_link"; mkdir -p "$d"
    ln -s "$d/gone.sql" "$d/depsight-20300101_000000.sql"
    run_check "$d"
    [ "$rc" = 4 ] && grep -qF "cannot read: newest dump $d/depsight-20300101_000000.sql cannot be read" <<< "$err_text" \
      && [ -z "$out_text" ] && ! used_docker \
      && [ "$(count_sql "$d")" = 1 ] && [ "$(count_tmp "$d")" = 0 ] && ok=ok || ok="rc=$rc/[$err_text]"
    got="$got$ok;"
    d="$WORKDIR/s12_311"; mkdir -p "$d"
    valid_dump_body > "$d/depsight-20300101_000000.sql"
    chmod 311 "$d"
    run_check "$d"; chmod 755 "$d"
    [ "$rc" = 4 ] && [ "$err_text" = "backup --check: cannot read: BACKUP_DIR $d cannot be listed" ] \
      && [ -z "$out_text" ] && ! used_docker && ok=ok || ok="rc=$rc/[$err_text]"
    got="$got$ok;"
    # below a directory that cannot be entered: an existing and a not existing BACKUP_DIR
    mkdir -p "$WORKDIR/s12_locked/there"
    chmod 000 "$WORKDIR/s12_locked"
    for d in "$WORKDIR/s12_locked/there" "$WORKDIR/s12_locked/absent"; do
      run_check "$d"
      [ "$rc" = 4 ] && [ "$err_text" = "backup --check: cannot read: BACKUP_DIR $d cannot be resolved" ] \
        && [ -z "$out_text" ] && ! used_docker && ok=ok || ok="rc=$rc/[$err_text]"
      got="$got$ok;"
    done
    chmod 755 "$WORKDIR/s12_locked"
    if [ "$got" = "ok;ok;ok;ok;ok;ok;" ]; then
      pass "(s12) --check: a BACKUP_DIR that cannot be listed or reached and an unreadable newest dump (mode 000, 311, dangling symlink) -> exit 4 with 'cannot read', no dump written"
    else
      fail "(s12) --check unreadable: $got"
    fi
  fi
}

# broken_check <name> <tool> <stub body> <reason>: --check on $bd with that tool replaced.
# Appends to $got unless it ends with 4 and exactly that one line on stderr, nothing on
# stdout, no docker call, and $bd untouched (KEEP_DAYS=1 would delete its old dump).
broken_check() {
  local before
  before="$(find "$bd" | sort)"
  run_check "$bd" PATH="$(stub_path "$1" "$2" "$3")" KEEP_DAYS=1 KEEP_FILES=1
  [ "$rc" = 4 ] && [ "$err_text" = "backup --check: $4" ] && [ -z "$out_text" ] && ! used_docker \
    && [ "$before" = "$(find "$bd" | sort)" ] || got="$got$1:rc=$rc/[$err_text];"
}
bd="$WORKDIR/broken"; mkdir -p "$bd"
valid_dump_body > "$bd/depsight-20300101_000000.sql"
valid_dump_body > "$bd/depsight-20200101_000000.sql"
touch -t 202001010000 "$bd/depsight-20200101_000000.sql"
newest="$bd/depsight-20300101_000000.sql"

# (s12b) a clock or a modification time that is not a number, or comes from a failing
# command, is a read failure: never a pass, never "too old", never arithmetic on it
{
  got=""
  clock="cannot read: the current time cannot be read (date +%s)"
  broken_check date_format date "echo %s" "$clock"
  broken_check date_empty date "exit 0" "$clock"
  broken_check date_fail date "exit 1" "$clock"
  broken_check date_status date "echo 4000000000; exit 1" "$clock"
  mtime_reason="cannot read: newest dump $newest cannot be read"
  broken_check stat_two stat "echo 12 34" "$mtime_reason"
  broken_check stat_empty stat "exit 0" "$mtime_reason"
  broken_check stat_fail stat "exit 1" "$mtime_reason"
  # shellcheck disable=SC2016  # the stub expands $1
  broken_check stat_status stat 'case "$1" in -f) echo 1 ;; esac; exit 1' "$mtime_reason"
  if [ -z "$got" ]; then
    pass "(s12b) --check: date or stat that fails or prints no number -> exit 4 with the one 'cannot read' line, nothing written or deleted"
  else
    fail "(s12b) --check clock and mtime: $got"
  fi
}

# (s12c) a failing head, ls, wc or grep is a read failure: never a pass, never "no dump"
# and never "truncated"; so is a dirname that gives no parent for a missing BACKUP_DIR
{
  got=""
  sort_reason="cannot read: the newest dump in $bd cannot be determined"
  broken_check head_status head "$(command -v head) \"\$@\"; exit 1" "$sort_reason"
  broken_check head_127 head "exit 127" "$sort_reason"
  broken_check head_empty head "exit 0" "$sort_reason"
  broken_check ls_sort ls "$(command -v ls) \"\$@\" || exit; case \"\$*\" in *depsight-*) exit 2 ;; esac" "$sort_reason"
  read_reason="cannot read: newest dump $newest cannot be read"
  broken_check wc_fail wc "exit 1" "$read_reason"
  broken_check wc_empty wc "exit 0" "$read_reason"
  broken_check grep_fail grep "exit 2" "$read_reason"
  # no answer, its own argument back, and a parent from a failing call. The stubs give up
  # after 20 calls, so a check that keeps asking still ends.
  absent="$WORKDIR/broken_absent/dir"
  # shellcheck disable=SC2016  # the stub expands these, not the driver
  counted='echo >> "$0.calls"; [ "$(wc -l < "$0.calls")" -le 20 ] || { echo /; exit 0; }'
  # shellcheck disable=SC2016
  for action in ':' 'echo "$1"' "$(command -v dirname) \"\$@\"; exit 1"; do
    n=$((${n:-0} + 1))
    run_check "$absent" PATH="$(stub_path "dirname_$n" dirname "$counted; $action")"
    [ "$rc" = 4 ] && [ "$err_text" = "backup --check: cannot read: BACKUP_DIR $absent cannot be resolved" ] \
      && [ -z "$out_text" ] || got="${got}dirname_$n:rc=$rc/[$err_text];"
  done
  if [ -z "$got" ]; then
    pass "(s12c) --check: a failing or silent head, ls, wc, grep or dirname -> exit 4 with the one 'cannot read' line"
  else
    fail "(s12c) --check broken tool: $got"
  fi
}

# (s12d) whatever else stops the evaluation is exit 4 "the check itself failed": a value
# that is digits but no number to bash (09), a pass line that never arrives although the
# function ends with 0 (an exported echo that drops it), other text before the pass line,
# and a pass line or a reason that cannot be written
{
  got=""
  broken_check date_octal date "echo 09" "the check itself failed (status 1)"
  broken_check grep_noise grep "echo noise" "the check itself failed (status 0)"
  # shellcheck disable=SC2329  # invoked by the script under test
  echo() { case "$*" in "backup --check: newest dump "*) return 0 ;; *) builtin echo "$@" ;; esac; }
  export -f echo
  run_check "$bd"
  unset -f echo
  [ "$rc" = 4 ] && [ "$err_text" = "backup --check: the check itself failed (status 0)" ] \
    && [ -z "$out_text" ] && ! used_docker || got="${got}no_line:rc=$rc/[$err_text];"
  # bash directly and not through env: the env of uutils opens a closed stream as /dev/null
  : > "$FAKE_DOCKER_LOG"; rc=0
  PATH="$FAKE_BIN:$PATH" BACKUP_DIR="$bd" "$BASH" "$BACKUP_SCRIPT" --check >&- 2>/dev/null || rc=$?
  [ "$rc" = 4 ] && ! used_docker || got="${got}closed_stdout:rc=$rc;"
  rc=0
  PATH="$(stub_path closed_stderr date "echo 09")" BACKUP_DIR="$bd" "$BASH" "$BACKUP_SCRIPT" --check >/dev/null 2>&- || rc=$?
  [ "$rc" = 4 ] && ! used_docker || got="${got}closed_stderr:rc=$rc;"
  if [ -z "$got" ]; then
    pass "(s12d) --check: an arithmetic error, a missing or disturbed pass line and a closed stdout or stderr -> exit 4, no dump"
  else
    fail "(s12d) --check failed evaluation: $got"
  fi
}

# (s13) whatever fails inside the check it ends there: every broken case of the mode
# (missing directory, no dump, unreadable newest dump, truncated, too old, refused
# limit) exits 2 or 4 with one line on stderr, no docker call and no dump written or
# rotated away
{
  d="$WORKDIR/s13"; mkdir -p "$d"
  valid_dump_body > "$d/depsight-20200101_000000.sql"
  touch_age "$d/depsight-20200101_000000.sql" 100
  got=""
  for spec in "MISSING:4" "EMPTY:4" "LINK:4" "TINY:4" "NOMARK:4" "OLD:4" "HOURS=abc:2" "HOURS=0:2" "HOURS=08:4"; do
    v="${spec%%:*}"; want="${spec##*:}"
    case "$v" in
      MISSING) c="$WORKDIR/s13_missing" ;;
      EMPTY) c="$WORKDIR/s13_empty"; mkdir -p "$c" ;;
      LINK) c="$WORKDIR/s13_link"; mkdir -p "$c"
        ln -s "$c/gone.sql" "$c/depsight-20300101_000000.sql" ;;
      TINY) c="$WORKDIR/s13_tiny"; mkdir -p "$c"; head -c 300 "$WORKDIR/valid_dump.sql" > "$c/depsight-20300101_000000.sql" ;;
      NOMARK) c="$WORKDIR/s13_nomark"; mkdir -p "$c"; head -c 1100 "$WORKDIR/valid_dump.sql" > "$c/depsight-20300101_000000.sql" ;;
      OLD) c="$d" ;;
      HOURS=*) c="$d" ;;
    esac
    case "$v" in
      HOURS=*) run_check "$c" BACKUP_MAX_AGE_HOURS="${v#HOURS=}" ;;
      *) run_check "$c" ;;
    esac
    case "$rc" in 0 | 2 | 4) ok=ok ;; *) ok="rc=$rc" ;; esac
    [ "$rc" = "$want" ] || ok="$ok/want$want"
    used_docker && ok="$ok/docker"
    [ "$(grep -c . <<< "$err_text")" = 1 ] || ok="$ok/stderr=[$err_text]"
    got="$got$v:$ok;"
  done
  if [ "$got" = "MISSING:ok;EMPTY:ok;LINK:ok;TINY:ok;NOMARK:ok;OLD:ok;HOURS=abc:ok;HOURS=0:ok;HOURS=08:ok;" ] \
    && [ "$(count_sql "$d")" = 1 ] && [ "$(count_tmp "$d")" = 0 ] \
    && [ -e "$d/depsight-20200101_000000.sql" ]; then
    pass "(s13) --check: every broken case ends in the check with exit 2 or 4 and one reason, no docker call, nothing written, deleted or rotated"
  else
    fail "(s13) --check always ends in the check: $got sql=$(count_sql "$d")"
  fi
}

echo "backup tests: $pass_count passed, $fail_count failed"
[ "$fail_count" -eq 0 ]
