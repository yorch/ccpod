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

# Another container refreshed the Claude login while this one got an MCP login.
echo '{"claudeAiOauth":{"refreshToken":"NEW","expiresAt":2000000000005},"mcpOAuth":{}}' > "$CREDS/.credentials.json"
in_container a "echo '{\"claudeAiOauth\":{\"refreshToken\":\"STALE\",\"expiresAt\":1},\"mcpOAuth\":{\"mine\":1}}' > ~/.claude/.credentials.json"
[ "$(jq -c '[.claudeAiOauth.refreshToken,.mcpOAuth.mine]' "$CREDS/.credentials.json")" = '["NEW",1]' ] || fail "logins were not merged"

# .claude.json: shared by older versions, then kept per project.
echo '{"projects":{"/workspace":{"hasTrustDialogAccepted":true,"mcpServers":{"old":{}}}}}' > "$CREDS/.claude.json"
in_container a 'jq -e ".projects[\"/workspace\"] == {mcpServers:{old:{}}}" ~/.claude.json' >/dev/null || fail "upgrade lost MCP servers or kept shared trust"
in_container a "echo '{\"theme\":\"dark\",\"projects\":{\"/workspace\":{\"trust\":\"a\"}}}' > ~/.claude.json"
in_container b '! grep -q trust ~/.claude.json && grep -q theme ~/.claude.json' || fail "trust leaked to another project"
in_container b "echo '{\"theme\":\"light\",\"projects\":{\"/workspace\":{\"trust\":\"b\"}}}' > ~/.claude.json"
in_container a 'jq -e ".projects[\"/workspace\"].trust == \"a\" and .theme == \"light\" and .ccpodProjects == null" ~/.claude.json' >/dev/null || fail "another project erased this one's entries"

echo '{"enabledPlugins":{"off@m":false}}' > "$CONFIG/settings.json"
chmod -R a+rX "$CONFIG"
# A plugin installed by an earlier container is enabled, unless the profile's own
# settings turn it off.
enabled="$(docker run --rm -e CCPOD_PLUGINS_TO_INSTALL=a,b@m,off@m -v "$CONFIG:/ccpod/config:ro" --entrypoint sh "$IMAGE" -c '
  mkdir -p /ccpod/plugins
  echo "{\"plugins\":{\"a@m\":[],\"b@m\":[],\"off@m\":[],\"other@m\":[]}}" > /ccpod/plugins/installed_plugins.json
  exec /usr/local/bin/entrypoint.sh sh -c "jq -c .enabledPlugins ~/.claude/settings.json"')"
[ "$enabled" = '{"a@m":true,"b@m":true,"off@m":false}' ] || fail "declared plugins are not enabled: $enabled"
rm "$CONFIG/settings.json"

echo 'exit 3' > "$CONFIG/post-init.sh"
chmod -R a+rX "$CONFIG"
rc=0
docker run --rm -v "$CONFIG:/ccpod/config:ro" "$IMAGE" true 2>/dev/null || rc=$?
[ "$rc" = 3 ] || fail "a failing init command did not stop the start (rc $rc)"

out="$(docker run --rm -i -e CCPOD_SHELL_MODE=1 "$IMAGE" sh -c 'cat; exit 0' <<< piped)"
[ "$out" = piped ] || fail "stdin did not reach the command: $out"

# Without a TTY the command must see a stop request, or it outlives ccpod.
name="ccpod-check-$$"
docker run -d --name "$name" -e CCPOD_SHELL_MODE=1 "$IMAGE" sh -c 'trap "exit 4" TERM; while :; do sleep 0.1; done' >/dev/null
sleep 2
docker stop -t 10 "$name" >/dev/null
rc="$(docker inspect -f '{{.State.ExitCode}}' "$name")"
docker rm -f "$name" >/dev/null
[ "$rc" = 4 ] || fail "a stop request did not reach the command (rc $rc)"

rc=0
docker run --rm --cap-add NET_ADMIN -e CCPOD_NETWORK_POLICY=restricted -e CCPOD_ALLOWED_HOSTS=nope.invalid \
  "$IMAGE" sh -c '! timeout 4 bash -c "</dev/tcp/1.1.1.1/443" 2>/dev/null' 2>"$CONFIG/log" || rc=$?
[ "$rc" = 0 ] || fail "restricted network let a connection out"
grep -q "cannot resolve allowed host 'nope.invalid'" "$CONFIG/log" || fail "unresolvable host was not reported"
docker run --rm -e CCPOD_NETWORK_POLICY=restricted "$IMAGE" true 2>/dev/null && fail "restricted without NET_ADMIN did not fail closed"

echo "entrypoint checks passed"
