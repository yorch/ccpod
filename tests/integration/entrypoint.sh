#!/bin/bash
# Behaviour checks for docker/entrypoint.sh against a built image:
#   tests/integration/entrypoint.sh <image>
set -euo pipefail
IMAGE="$1"
CREDS="$(mktemp -d)"
CONFIG="$(mktemp -d)"
trap 'rm -rf "$CREDS" "$CONFIG"' EXIT
OWNER="$(stat -c %u "$CREDS")"

fail() { echo "FAIL: $*" >&2; exit 1; }
# in_container <project-hash> <command>
in_container() {
  docker run --rm -e "CCPOD_PROJECT_HASH=$1" \
    -e "CCPOD_HOST_UID=$(id -u)" -e "CCPOD_HOST_GID=$(id -g)" \
    -v "$CREDS:/ccpod/credentials" "$IMAGE" sh -c "$2"
}
login() {
  printf '{"claudeAiOauth":{"refreshToken":"%s","expiresAt":%s},"mcpOAuth":{"m":{"expiresAt":1}}}' "$1" "$2"
}

login OLD 2000000000000 > "$CREDS/.credentials.json"
before="$(stat -c '%i %Y' "$CREDS/.credentials.json")"
in_container a true
[ "$before" = "$(stat -c '%i %Y' "$CREDS/.credentials.json")" ] || fail "unchanged login was rewritten"

in_container a "echo '$(login NEW 2000000000005)' > ~/.claude/.credentials.json"
grep -q NEW "$CREDS/.credentials.json" || fail "refreshed login was not saved"
[ "$(stat -c '%u %a' "$CREDS/.credentials.json")" = "$OWNER 600" ] || fail "saved login has the wrong owner or mode"

in_container a "echo '$(login STALE 2000000000001)' > ~/.claude/.credentials.json"
grep -q NEW "$CREDS/.credentials.json" || fail "an older login replaced a newer one"

in_container a "echo '{\"theme\":\"dark\",\"projects\":{\"/workspace\":{}}}' > ~/.claude.json"
in_container a 'grep -q projects ~/.claude.json' || fail "a project lost its own trust decisions"
in_container b '! grep -q projects ~/.claude.json && grep -q theme ~/.claude.json' || fail "trust leaked to another project"

echo 'exit 3' > "$CONFIG/post-init.sh"
chmod -R a+rX "$CONFIG"
rc=0
docker run --rm -v "$CONFIG:/ccpod/config:ro" "$IMAGE" true 2>/dev/null || rc=$?
[ "$rc" = 3 ] || fail "a failing init command did not stop the start (rc $rc)"

out="$(docker run --rm -i -e CCPOD_SHELL_MODE=1 "$IMAGE" sh -c 'cat; exit 0' <<< piped)"
[ "$out" = piped ] || fail "stdin did not reach the command: $out"

rc=0
docker run --rm --cap-add NET_ADMIN -e CCPOD_NETWORK_POLICY=restricted -e CCPOD_ALLOWED_HOSTS=nope.invalid \
  "$IMAGE" sh -c '! timeout 4 bash -c "</dev/tcp/1.1.1.1/443" 2>/dev/null' 2>"$CONFIG/log" || rc=$?
[ "$rc" = 0 ] || fail "restricted network let a connection out"
grep -q "cannot resolve allowed host 'nope.invalid'" "$CONFIG/log" || fail "unresolvable host was not reported"
docker run --rm -e CCPOD_NETWORK_POLICY=restricted "$IMAGE" true 2>/dev/null && fail "restricted without NET_ADMIN did not fail closed"

echo "entrypoint checks passed"
