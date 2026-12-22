#!/bin/bash
# Behaviour checks for docker/entrypoint.sh against a built image:
#   tests/integration/entrypoint.sh <image>
set -euo pipefail
IMAGE="$1"
CREDS="$(mktemp -d)"
CONFIG="$(mktemp -d)"
REPOS="$(mktemp -d)"
STATE=
trap 'rm -rf "$CREDS" "$CONFIG" "$REPOS" ${STATE:+"$STATE"}' EXIT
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

# Token auth: the saved Claude login stays out, MCP logins and settings do not.
echo '{"claudeAiOauth":{"refreshToken":"HOST","expiresAt":2000000000005},"mcpOAuth":{"m":1}}' > "$CREDS/.credentials.json"
token_mode() {
  docker run --rm -e CCPOD_TOKEN_AUTH=1 -e CCPOD_PROJECT_HASH=a \
    -e "CCPOD_HOST_UID=$(id -u)" -e "CCPOD_HOST_GID=$(id -g)" \
    -v "$CREDS:/ccpod/credentials" "$IMAGE" sh -c "$1"
}
token_mode '! grep -q HOST ~/.claude/.credentials.json && grep -q mcpOAuth ~/.claude/.credentials.json &&
  jq -e ".hasCompletedOnboarding and .theme" ~/.claude.json' >/dev/null || fail "token auth restored the login or kept the onboarding"
token_mode "echo '{\"claudeAiOauth\":{\"refreshToken\":\"SESSION\",\"expiresAt\":3000000000000},\"mcpOAuth\":{\"m\":2}}' > ~/.claude/.credentials.json"
[ "$(jq -c '[.claudeAiOauth.refreshToken,.mcpOAuth.m]' "$CREDS/.credentials.json")" = '["HOST",2]' ] || fail "token auth changed the saved login"

# Prompt history lives in the state, also if a session replaced the link.
STATE="$(mktemp -d)"
with_state() {
  docker run --rm -e "CCPOD_HOST_UID=$(id -u)" -e "CCPOD_HOST_GID=$(id -g)" \
    -v "$STATE:/ccpod/state" "$IMAGE" sh -c "cd ~/.claude && $1"
}
with_state 'echo one > new && mv new history.jsonl'
with_state 'echo two >> history.jsonl'
with_state 'printf "two\nthree\n" > new && mv new history.jsonl'
[ "$(tr '\n' ' ' < "$STATE/history.jsonl")" = "one two three " ] || fail "prompt history was lost: $(cat "$STATE/history.jsonl")"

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

# Git identity: the lowest layer, set as given.
name='Zoë "Z" $HOME; x'
in_git() { docker run --rm -e CCPOD_HOST_UID="$(id -u)" -e CCPOD_HOST_GID="$(id -g)" "$@"; }
[ "$(in_git -e "CCPOD_GIT_USER_NAME=$name" "$IMAGE" git config user.name)" = "$name" ] || fail "git user.name was not set"
[ "$(in_git -e CCPOD_GIT_USER_NAME=host "$IMAGE" sh -c 'git config --global user.name own; git config user.name')" = own ] || fail "the host's git identity was not overridable"
in_git "$IMAGE" git config user.name && fail "a git identity appeared from nowhere"
# Root must not run git with what the project can put in the environment.
in_git -e GIT_TRACE=/etc/planted -e CCPOD_GIT_USER_NAME=x "$IMAGE" test ! -e /etc/planted || fail "root's git used GIT_TRACE"

# A linked worktree and a submodule, mounted the way src/container/git-mount.ts
# does it. git must work inside, and the host must not notice.
g() { git -c user.name=t -c user.email=t@t -c protocol.file.allow=always -C "$REPOS/$1" "${@:2}"; }
mkdir "$REPOS/lib" "$REPOS/main"
g lib init -q; g lib commit -q --allow-empty -m lib
g main init -q; g main submodule -q add "$REPOS/lib" sub; g main commit -q -m main
g main worktree add -q ../wt; g main worktree add -q ../idle; g wt submodule -q update --init
touch -d '-400 days' "$REPOS"/main/.git/worktrees/idle/*
before="$(cat "$REPOS"/main/.git/worktrees/*/gitdir "$REPOS"/wt/.git)"
echo /workspace/.git > "$REPOS/back"
work='set -e; git status --short; git commit -q --allow-empty -m inside; git rev-parse --show-toplevel'

at=/ccpod/git/main/.git
echo "gitdir: $at/worktrees/wt" > "$REPOS/link"
out="$(in_git -w /workspace -e CCPOD_GIT_USER_NAME=n -e CCPOD_GIT_USER_EMAIL=e@e \
  -e CCPOD_GIT_DIR=main/.git -e CCPOD_GIT_PROJECT=wt \
  -v "$REPOS/wt:/workspace" -v "$REPOS/link:/workspace/.git:ro" -v "$REPOS/main/.git:$at" \
  -v "$REPOS/main/.git/worktrees:$at/worktrees:ro" -v "$REPOS/main/.git/worktrees/wt:$at/worktrees/wt" \
  -v "$REPOS/back:$at/worktrees/wt/gitdir" "$IMAGE" \
  sh -c "$work; git worktree prune 2>/dev/null; git -C sub rev-parse --show-toplevel; ! git -C /tmp status 2>/dev/null")"
[ "$out" = "$(printf '/workspace\n/workspace/sub')" ] || fail "git in a worktree: $out"
[ "$before" = "$(cat "$REPOS"/main/.git/worktrees/*/gitdir "$REPOS"/wt/.git)" ] || fail "a worktree link changed on the host"
[ "$(g wt log -1 --format=%s%an)" = insiden ] || fail "the commit is not in the host's worktree"
g idle status >/dev/null || fail "another worktree broke"

echo 'gitdir: /ccpod/git/.git/modules/sub' > "$REPOS/link"
out="$(in_git -w /workspace -e CCPOD_GIT_USER_NAME=n -e CCPOD_GIT_USER_EMAIL=e@e \
  -e CCPOD_GIT_DIR=.git/modules/sub -e CCPOD_GIT_PROJECT=sub \
  -v "$REPOS/main/sub:/workspace" -v "$REPOS/link:/workspace/.git:ro" \
  -v "$REPOS/main/.git/modules/sub:/ccpod/git/.git/modules/sub" "$IMAGE" sh -c "$work")"
[ "$out" = /workspace ] || fail "git in a submodule: $out"
[ "$(g main/sub log -1 --format=%s)" = inside ] || fail "the commit is not in the host's submodule"

# gc in an ordinary checkout, whose other worktrees are not in the container.
in_git -w /workspace -v "$REPOS/main:/workspace" "$IMAGE" git gc -q
[ -d "$REPOS/main/.git/worktrees/idle" ] || fail "gc dropped a worktree it cannot see"

echo "entrypoint checks passed"
