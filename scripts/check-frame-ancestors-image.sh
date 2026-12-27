#!/usr/bin/env bash
# Proves that the multi-origin Content-Security-Policy of next.config.ts is really on the
# artifact that ships, not only in a unit test of the config:
#
#   default          build the image with two probe origins as a build argument, start the
#                    container and read the header off its answers, then build again with an
#                    invalid value and require the build to fail with the validator's message
#                    (the CI job docker-image-headers in .github/workflows/ci.yml; needs docker)
#   --manifest PATH  read the header value baked into a Next routes manifest, which is what
#                    `next build` writes from buildHeaders() and what the image carries in its
#                    .next/standalone tree (no docker: the same assertion on a host build)
#   --invalid-build  require a build with an invalid value to fail with the validator's
#                    message, through `npm run build` instead of `docker build` (no docker)
#
# The container is started with throwaway credentials and no database to talk to: the header
# comes from the routes manifest, so it is on every answer, including /api/health's 503 and the
# 200 of the landing page, both of which the image answers before any schema is applied.
#
# Exit status: 0 when every check passed, 1 when one failed (the reason is printed), 2 for a
# bad argument. Nothing is pushed: the two image tags are local and removed again.
set -eu

# PROBE_ANCESTORS is what the build is given; EXPECTED_CSP is the header value buildHeaders() in
# next.config.ts then writes, written out in full so the file states exactly what is asserted:
# 'self' plus exactly the two probe origins, in that order.
# The comparison is exact, so a header that dropped or reordered an origin fails.
readonly PROBE_ANCESTORS='https://a.example https://b.example'
readonly EXPECTED_CSP="frame-ancestors 'self' https://a.example https://b.example"
readonly INVALID_ANCESTOR='http://x.example'
# The part of the validator's message that names the rule (next.config.ts throws with it);
# checked with a plain substring match so a reworded example at its end still counts.
readonly VALIDATOR_MESSAGE='is not an https origin'

IMAGE_TAG='depsight-frame-ancestors-check:valid'
IMAGE_TAG_INVALID='depsight-frame-ancestors-check:invalid'
CONTAINER='depsight-frame-ancestors-check'
HOST_PORT="${CHECK_PORT:-3981}"
# The server answers within a couple of seconds of the container starting; the bound covers a
# cold build cache and a slow runner. The image build itself is not timed here (docker's own).
WAIT_TRIES="${CHECK_WAIT_TRIES:-90}"
WAIT_SECONDS="${CHECK_WAIT_SECONDS:-2}"

log_file=''
created_container=''
created_images=''

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

note() {
  printf 'ok: %s\n' "$*"
}

cleanup() {
  if [ -n "$log_file" ]; then
    rm -f "$log_file"
  fi
  # Only what this run created is touched, and an absent one is not a finding either way.
  if [ -n "$created_container" ]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  if [ -n "$created_images" ]; then
    docker rmi -f "$IMAGE_TAG" "$IMAGE_TAG_INVALID" >/dev/null 2>&1 || true
  fi
}

usage() {
  cat <<'TEXT'
usage: check-frame-ancestors-image.sh [--manifest <routes-manifest.json>] [--invalid-build]

Builds the shipped image with DEPSIGHT_FRAME_ANCESTORS="<probe origins>", asserts the exact
Content-Security-Policy on its answers, and asserts that an invalid value fails the build.

  --manifest <path>  assert the baked header in one routes manifest instead (no docker)
  --invalid-build    assert that npm run build rejects an invalid value (no docker)

Environment: CHECK_PORT (host port of the probe container, default 3981),
CHECK_WAIT_TRIES and CHECK_WAIT_SECONDS (how long to wait for the first HTTP answer).
TEXT
}

# One header line of an HTTP answer, its value only: everything after the first colon of the
# header line whose name is content-security-policy, whatever case the server used.
csp_of_url() {
  curl -sI -m 20 "$1" | tr -d '\r' |
    awk -F: 'tolower($1) == "content-security-policy" { sub(/^[^:]*:[ \t]*/, ""); print; exit }'
}

assert_csp() {
  local got=$1 where=$2
  if [ "$got" = "$EXPECTED_CSP" ]; then
    note "$where sends the expected Content-Security-Policy"
  else
    printf 'FAIL: %s sends Content-Security-Policy [%s], expected [%s]\n' "$where" "$got" "$EXPECTED_CSP" >&2
    exit 1
  fi
}

# Reads the CSP value out of a routes manifest (the file `next build` bakes buildHeaders() into).
csp_of_manifest() {
  node -e '
    const fs = require("fs");
    const manifest = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const headers = (manifest.headers || []).flatMap((rule) => rule.headers || []);
    const csp = headers.find((header) => String(header.key).toLowerCase() === "content-security-policy");
    if (!csp) {
      console.error("no Content-Security-Policy header in the routes manifest");
      process.exit(3);
    }
    process.stdout.write(String(csp.value));
  ' "$1"
}

# The build of an invalid value must fail, and its output must carry the validator's message.
# Used for the image build and for the docker-free npm build, so both prove the same rule.
rejects_invalid_value() {
  local where=$1
  shift
  if DEPSIGHT_FRAME_ANCESTORS="$INVALID_ANCESTOR" "$@" >"$log_file" 2>&1; then
    tail -n 30 "$log_file" >&2
    fail "$where accepted the invalid DEPSIGHT_FRAME_ANCESTORS value ${INVALID_ANCESTOR}: the validator did not stop the build"
  fi
  if ! grep -q "$VALIDATOR_MESSAGE" "$log_file"; then
    tail -n 30 "$log_file" >&2
    fail "$where failed without naming the validator (no ${VALIDATOR_MESSAGE} in its output)"
  fi
  note "$where rejected the invalid value with the validator's message"
}

check_manifest() {
  local manifest=$1
  if [ ! -f "$manifest" ]; then
    fail "no routes manifest at $manifest (build first: DEPSIGHT_FRAME_ANCESTORS=\"${PROBE_ANCESTORS}\" npm run build)"
  fi
  local got
  if ! got=$(csp_of_manifest "$manifest"); then
    fail "could not read a Content-Security-Policy out of $manifest"
  fi
  assert_csp "$got" "the routes manifest $manifest"
}

check_invalid_build() {
  rejects_invalid_value "npm run build" npm run build
}

check_image() {
  for tool in docker curl; do
    if ! command -v "$tool" >/dev/null 2>&1; then
      fail "$tool is not on PATH; the image proof needs it (without docker use --manifest and --invalid-build)"
    fi
  done
  if ! docker info >/dev/null 2>&1; then
    fail "the docker daemon is not reachable; the image proof needs it (the CI job docker-image-headers runs it; without docker use --manifest and --invalid-build)"
  fi

  echo "building the image with DEPSIGHT_FRAME_ANCESTORS=\"${PROBE_ANCESTORS}\""
  docker build --build-arg "DEPSIGHT_FRAME_ANCESTORS=${PROBE_ANCESTORS}" -t "$IMAGE_TAG" .
  created_images=1
  note "the image built with the two probe origins"

  # Throwaway values only, none of them real: the auth startup check needs the OAuth pair and a
  # secret, and the database URL points at a port nothing listens on. With no database the image
  # still answers, and the header is on the answer.
  created_container=1
  docker run -d --name "$CONTAINER" \
    -p "127.0.0.1:${HOST_PORT}:3000" \
    -e NEXTAUTH_SECRET=not-a-real-secret-frame-ancestors-check \
    -e NEXTAUTH_URL="http://127.0.0.1:${HOST_PORT}" \
    -e GITHUB_CLIENT_ID=not-a-real-client-id \
    -e GITHUB_CLIENT_SECRET=not-a-real-client-secret \
    -e DATABASE_URL='postgresql://depsight:not-a-real-password@127.0.0.1:1/depsight' \
    "$IMAGE_TAG" >/dev/null

  local url="http://127.0.0.1:${HOST_PORT}"
  local code='000'
  local i
  for ((i = 1; i <= WAIT_TRIES; i++)); do
    code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$url/" || true)
    if [ "$code" != '000' ]; then
      break
    fi
    sleep "$WAIT_SECONDS"
  done
  if [ "$code" = '000' ]; then
    docker logs --tail 80 "$CONTAINER" >&2 || true
    fail "the container answered nothing on ${url}/ within $((WAIT_TRIES * WAIT_SECONDS))s"
  fi
  note "the container answered $code on / after ${i} probes"

  # The landing page (no database needed) and one API route: the config header is a property of
  # the routing table, so both carry it, and /api/health proves it on a 503 too.
  assert_csp "$(csp_of_url "$url/")" "the running image on / (HTTP $code)"
  assert_csp "$(csp_of_url "$url/api/health")" "the running image on /api/health"

  docker rm -f "$CONTAINER" >/dev/null
  note "the container is removed"

  # The invalid value must stop the image build, with the validator's message in its log. The
  # build argument without a value takes it from the environment the build runs with.
  echo "building the image with the invalid DEPSIGHT_FRAME_ANCESTORS=\"${INVALID_ANCESTOR}\""
  rejects_invalid_value "docker build" docker build --build-arg DEPSIGHT_FRAME_ANCESTORS -t "$IMAGE_TAG_INVALID" .
}

main() {
  local mode='image'
  local manifest=''
  while [ $# -gt 0 ]; do
    case "$1" in
      --manifest)
        if [ $# -lt 2 ]; then
          printf 'missing argument for --manifest\n' >&2
          usage >&2
          exit 2
        fi
        mode='manifest'
        manifest=$2
        shift 2
        ;;
      --invalid-build)
        mode='invalid-build'
        shift
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        printf 'unknown argument: %s\n' "$1" >&2
        usage >&2
        exit 2
        ;;
    esac
  done

  cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

  # Both build modes write the output of a build that is expected to fail, so both need the log.
  if [ "$mode" != 'manifest' ]; then
    # The template form (not mktemp -t, which on BSD ignores TMPDIR) so the log honours TMPDIR.
    log_file=$(mktemp "${TMPDIR:-/tmp}/depsight-frame-ancestors.XXXXXX")
    trap cleanup EXIT
  fi

  case "$mode" in
    manifest) check_manifest "$manifest" ;;
    invalid-build) check_invalid_build ;;
    image) check_image ;;
  esac
}

main "$@"
