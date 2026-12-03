#!/usr/bin/env bash
# Test driver for scripts/check-frame-ancestors-image.sh. Fakes for `docker`, `curl`
# and `npm` on PATH let every case pick the outcome, so no image is built and no
# container is started. Run directly or from CI:
#   bash scripts/check-frame-ancestors-image.test.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
CHECK_SCRIPT="$SCRIPT_DIR/check-frame-ancestors-image.sh"

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT
FAKE_BIN="$WORKDIR/bin"
mkdir -p "$FAKE_BIN"

# The same expectations the script under test states (kept independent here so a
# change to either side shows up as a failing case).
EXPECTED_CSP="frame-ancestors 'self' https://project-pilot.opentriologue.ai https://a.example https://b.example"
IMAGE_TAG='depsight-frame-ancestors-check:valid'
IMAGE_TAG_INVALID='depsight-frame-ancestors-check:invalid'
CONTAINER='depsight-frame-ancestors-check'

fail_count=0
pass_count=0
pass() { pass_count=$((pass_count + 1)); echo "PASS: $1"; }
fail() { fail_count=$((fail_count + 1)); echo "FAIL: $1"; }

# Fake docker. FAKE_INVALID_BUILD picks what the build of the invalid value does
# (reject: the default, prints the validator's message and fails; succeed: exits 0;
# succeed_msg: prints the validator's message but exits 0; fail_other: fails with a
# different error). The frame-ancestors value reaches the build only through
# --build-arg, as with real docker: NAME=VALUE carries it, a bare NAME takes it from
# the environment, no --build-arg means the build gets nothing. Every call is logged.
export FAKE_DOCKER_LOG="$WORKDIR/docker.log"
cat > "$FAKE_BIN/docker" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$FAKE_DOCKER_LOG"
value=''
prev=''
for a in "$@"; do
  if [ "$prev" = '--build-arg' ]; then
    case "$a" in
      DEPSIGHT_FRAME_ANCESTORS=*) value=${a#*=} ;;
      DEPSIGHT_FRAME_ANCESTORS) value="${DEPSIGHT_FRAME_ANCESTORS:-}" ;;
    esac
  fi
  prev=$a
done
case "$1" in
  info) exit 0 ;;
  build)
    if [ "$value" = 'http://x.example' ]; then
      case "${FAKE_INVALID_BUILD:-reject}" in
        reject) echo "error: value http://x.example is not an https origin" >&2; exit 1 ;;
        succeed) exit 0 ;;
        succeed_msg) echo "note: http://x.example is not an https origin" >&2; exit 0 ;;
        fail_other) echo "error: dockerhub unreachable" >&2; exit 1 ;;
      esac
    fi
    printf 'fake build DEPSIGHT_FRAME_ANCESTORS=[%s]\n' "$value"
    exit 0
    ;;
  run | rm | rmi) exit 0 ;;
  logs) echo 'fake container logs' ;;
  *) echo "fake docker: unexpected call: $*" >&2; exit 9 ;;
esac
EOF
chmod +x "$FAKE_BIN/docker"

# Fake curl. The readiness probe (no -I) answers FAKE_HTTP_CODE (000 when
# FAKE_NEVER_READY=1). The header read (-I) answers a CRLF header block for the URL,
# like a real HTTP answer: the header name is mixed case (so the script's
# case-insensitive match is what makes it find it) and the value comes from FAKE_CSP,
# or FAKE_CSP_HEALTH for /api/health; with FAKE_NO_CSP=1 no CSP header is sent.
export FAKE_HTTP_CODE=200
cat > "$FAKE_BIN/curl" <<'EOF'
#!/usr/bin/env bash
url=''
mode='probe'
for a in "$@"; do
  case "$a" in
    -[a-zA-Z]*I*) mode='headers' ;;
    http://* | https://*) url=$a ;;
  esac
done
if [ "$mode" = 'probe' ]; then
  if [ -n "${FAKE_NEVER_READY:-}" ]; then echo 000; else echo "${FAKE_HTTP_CODE:-200}"; fi
  exit 0
fi
value="$EXPECTED_CSP"
case "$url" in
  */api/health) [ -z "${FAKE_CSP_HEALTH+set}" ] || value=$FAKE_CSP_HEALTH ;;
  *) [ -z "${FAKE_CSP+set}" ] || value=$FAKE_CSP ;;
esac
printf 'HTTP/1.1 200 OK\r\n'
printf 'Content-Type: text/html; charset=utf-8\r\n'
if [ -z "${FAKE_NO_CSP:-}" ]; then
  printf 'Content-Security-Policy: %s\r\n' "$value"
fi
printf 'X-Content-Type-Options: nosniff\r\n'
printf '\r\n'
EOF
chmod +x "$FAKE_BIN/curl"

# Fake npm: `npm run build` stands in for next build, rejecting an invalid
# DEPSIGHT_FRAME_ANCESTORS from the environment with the validator's message.
cat > "$FAKE_BIN/npm" <<'EOF'
#!/usr/bin/env bash
if [ "${DEPSIGHT_FRAME_ANCESTORS:-}" = 'http://x.example' ]; then
  echo 'Failed to read next.config.ts: DEPSIGHT_FRAME_ANCESTORS entry http://x.example is not an https origin' >&2
  exit 1
fi
echo 'fake next build ok'
EOF
chmod +x "$FAKE_BIN/npm"

# run_check [VAR=value ...] -- [script args ...]; sets rc, out_text. The wait for the
# first answer is bounded to 0s x 1 try by default (2 tries where a case needs it to
# run out), so the never-ready case stays fast.
run_check() {
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != -- ]; do envs+=("$1"); shift; done
  shift
  : > "$FAKE_DOCKER_LOG"
  rc=0
  out_text="$(env PATH="$FAKE_BIN:$PATH" TMPDIR="$WORKDIR" \
    CHECK_PORT=3981 CHECK_WAIT_TRIES="${FAKE_WAIT_TRIES:-1}" CHECK_WAIT_SECONDS=0 \
    EXPECTED_CSP="$EXPECTED_CSP" ${envs[@]+"${envs[@]}"} "$CHECK_SCRIPT" "$@" 2>&1)" || rc=$?
}
sent_build() { grep -q -- 'build --build-arg DEPSIGHT_FRAME_ANCESTORS=https://a.example https://b.example' "$FAKE_DOCKER_LOG"; }

# (a) exact CSP passes: the whole happy path (build, ready, both asserts, the invalid
#     build rejected with the validator's message) exits 0, and the build was given
#     the two probe origins
{
  run_check --
  if [ "$rc" -eq 0 ] && sent_build && grep -q 'on / (HTTP 200) sends the expected' <<< "$out_text" \
    && grep -q 'on /api/health sends the expected' <<< "$out_text" \
    && grep -q "rejected the invalid value with the validator's message" <<< "$out_text"; then
    pass "(a) exact CSP passes on / and /api/health, and the invalid build is rejected"
  else
    fail "(a) happy path: rc=$rc out=$out_text"
  fi
}

# (b) a missing origin fails: the probe origin https://b.example is gone
{
  run_check FAKE_CSP="frame-ancestors 'self' https://project-pilot.opentriologue.ai https://a.example" --
  if [ "$rc" -eq 1 ] && grep -q 'sends Content-Security-Policy' <<< "$out_text"; then
    pass "(b) a header missing an origin fails"
  else
    fail "(b) missing origin: rc=$rc out=$out_text"
  fi
}

# (c) an extra origin fails: one origin more than the two probes were given
{
  run_check FAKE_CSP="$EXPECTED_CSP https://c.example" --
  if [ "$rc" -eq 1 ] && grep -q 'sends Content-Security-Policy' <<< "$out_text"; then
    pass "(c) a header with an extra origin fails"
  else
    fail "(c) extra origin: rc=$rc out=$out_text"
  fi
}

# (d) reordered origins fail: the same four origins, the two probes swapped
{
  run_check FAKE_CSP="frame-ancestors 'self' https://project-pilot.opentriologue.ai https://b.example https://a.example" --
  if [ "$rc" -eq 1 ] && grep -q 'sends Content-Security-Policy' <<< "$out_text"; then
    pass "(d) a header with the origins reordered fails"
  else
    fail "(d) reordered origins: rc=$rc out=$out_text"
  fi
}

# (e) no CSP header at all fails
{
  run_check FAKE_NO_CSP=1 --
  if [ "$rc" -eq 1 ] && grep -q 'sends Content-Security-Policy \[\]' <<< "$out_text"; then
    pass "(e) an answer with no Content-Security-Policy header fails"
  else
    fail "(e) no CSP header: rc=$rc out=$out_text"
  fi
}

# (f) a mismatch only on /api/health fails: / sends the expected header, the API
#     route is missing the built-in dashboard origin
{
  run_check FAKE_CSP_HEALTH="frame-ancestors 'self' https://a.example https://b.example" --
  if [ "$rc" -eq 1 ] && grep -q 'on / (HTTP 200) sends the expected' <<< "$out_text" \
    && grep -q 'on /api/health sends Content-Security-Policy' <<< "$out_text"; then
    pass "(f) a header that matches on / but not on /api/health fails"
  else
    fail "(f) /api/health mismatch: rc=$rc out=$out_text"
  fi
}

# (g) an invalid build that succeeds fails, and says it was accepted: the exit code
#     of the build is what decides, whatever else the log holds
{
  run_check FAKE_INVALID_BUILD=succeed --
  if [ "$rc" -eq 1 ] && grep -q 'accepted the invalid DEPSIGHT_FRAME_ANCESTORS value' <<< "$out_text"; then
    pass "(g) an invalid build that exits 0 fails the check with the accepted-invalid reason"
  else
    fail "(g) invalid build succeeds: rc=$rc out=$out_text"
  fi
}

# (h) an invalid build that succeeds while logging the validator's message still
#     fails: the message is no substitute for the build actually failing
{
  run_check FAKE_INVALID_BUILD=succeed_msg --
  if [ "$rc" -eq 1 ] && grep -q 'accepted the invalid DEPSIGHT_FRAME_ANCESTORS value' <<< "$out_text"; then
    pass "(h) an invalid build that logs the message but exits 0 still fails the check"
  else
    fail "(h) invalid build succeeds with message: rc=$rc out=$out_text"
  fi
}

# (i) a build that fails for another reason (no validator text) fails with the
#     "without naming the validator" reason
{
  run_check FAKE_INVALID_BUILD=fail_other --
  if [ "$rc" -eq 1 ] && grep -q 'failed without naming the validator' <<< "$out_text"; then
    pass "(i) an invalid build failing for another reason fails the check"
  else
    fail "(i) invalid build other failure: rc=$rc out=$out_text"
  fi
}

# (j) a container that never answers fails, on the bounded wait (2 tries x 0s)
{
  run_check FAKE_NEVER_READY=1 FAKE_WAIT_TRIES=2 --
  if [ "$rc" -eq 1 ] && grep -q 'answered nothing' <<< "$out_text"; then
    pass "(j) a container that never answers fails within the bounded wait"
  else
    fail "(j) never ready: rc=$rc out=$out_text"
  fi
}

# (k) cleanup removes the container and both tags: on the happy path the container
#     is removed twice (the explicit removal plus the exit trap) and the trap removes
#     both local tags
{
  run_check --
  n_rm="$(grep -c "^rm -f $CONTAINER\$" "$FAKE_DOCKER_LOG")"
  if [ "$rc" -eq 0 ] && [ "$n_rm" = 2 ] \
    && grep -q "^rmi -f $IMAGE_TAG $IMAGE_TAG_INVALID\$" "$FAKE_DOCKER_LOG"; then
    pass "(k) cleanup removes the container (twice) and both image tags"
  else
    fail "(k) cleanup: rc=$rc rm_count=$n_rm log=$(tr '\n' ';' < "$FAKE_DOCKER_LOG")"
  fi
}

# (l) --invalid-build (the docker-free mode): npm run build rejecting the invalid
#     value with the validator's message passes the check
{
  run_check -- --invalid-build
  if [ "$rc" -eq 0 ] && grep -q 'npm run build rejected the invalid value' <<< "$out_text"; then
    pass "(l) --invalid-build passes when npm run build rejects with the validator's message"
  else
    fail "(l) --invalid-build: rc=$rc out=$out_text"
  fi
}

echo "check-frame-ancestors-image tests: $pass_count passed, $fail_count failed"
[ "$fail_count" -eq 0 ]
