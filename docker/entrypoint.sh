#!/bin/sh
set -e

# PID 1 ignores a signal without a handler, so a Ctrl-C or stop request during
# the setup below would have to wait for the kill.
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# Entrypoint runs as root for setup (iptables, file seeding), then drops to
# the 'node' user (uid 1000) before exec'ing claude. This satisfies Claude
# Code's refusal to run --dangerously-skip-permissions as root.
NODE_HOME=/home/node

# Root-run commands (cp, chown, iptables, gosu, ...) must resolve from a fixed,
# root-owned PATH. The image PATH starts with node-writable dirs
# (/home/node/.local/bin, /home/node/.bun/bin); anything running as node —
# init commands, plugin installs, the agent itself — could plant a fake
# `iptables` there and have root execute it. USER_PATH is what the node user
# gets (including any PATH set via profile env).
USER_PATH="${PATH}"
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH
# Resolve gosu once, here, under the root PATH. `PATH=... gosu` / `env PATH=...
# gosu` would look the binary up using the *new* (node-writable) PATH.
GOSU="$(command -v gosu)" || { echo "ccpod: gosu not found" >&2; exit 1; }
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-${NODE_HOME}/.claude}"
mkdir -p "${CLAUDE_DIR}"

# The saved logins are mounted below a directory only root can enter: on Linux
# they belong to the uid that `node` gets, so their own mode does not keep it
# out. Has to come before anything runs as node.
PRIVATE_DIR=/ccpod/private
mkdir -p "${PRIVATE_DIR}" && chown root:root "${PRIVATE_DIR}" && chmod 700 "${PRIVATE_DIR}" || {
  echo "ccpod: FATAL: could not protect ${PRIVATE_DIR}" >&2
  exit 1
}
# A container started again has whatever node left behind.
case "$(readlink -f "${CLAUDE_DIR}")/" in
  "${PRIVATE_DIR}"/*)
    echo "ccpod: FATAL: ${CLAUDE_DIR} points into ${PRIVATE_DIR}" >&2
    exit 1
    ;;
esac
CREDENTIALS_DIR="${PRIVATE_DIR}/credentials"
# Where ccpod before 0.11 mounts them.
[ -d "${CREDENTIALS_DIR}" ] || CREDENTIALS_DIR=/ccpod/credentials

# 0. Native Linux: run `node` as the host user's uid/gid (CCPOD_HOST_UID/GID)
# so bind-mounted dirs (project, ~/.ccpod/state) stay owned by the host user
# instead of being chown-ed to whatever uid 1000 is on the host. usermod also
# re-owns /home/node. Skipped when unset (macOS) or already matching.
case "${CCPOD_HOST_UID}:${CCPOD_HOST_GID}" in
  *[!0-9:]*|:*|*:) ;;  # not numeric / incomplete: leave node as-is
  *)
    if [ "${CCPOD_HOST_UID}" != "0" ] && \
       { [ "${CCPOD_HOST_UID}" != "$(id -u node)" ] || [ "${CCPOD_HOST_GID}" != "$(id -g node)" ]; }; then
      groupmod -o -g "${CCPOD_HOST_GID}" node 2>/dev/null || true
      # usermod also chown-s the home dir and exits non-zero if part of it is
      # a read-only bind mount (e.g. ~/.ssh) even though the id change itself
      # succeeded, so judge success by the resulting ids, not the exit code.
      usermod -o -u "${CCPOD_HOST_UID}" -g "${CCPOD_HOST_GID}" node 2>/dev/null || true
      if [ "$(id -u node)" != "${CCPOD_HOST_UID}" ]; then
        echo "ccpod: warning: could not remap node to uid ${CCPOD_HOST_UID}" >&2
      fi
    fi
    ;;
esac

# 1. Seed config (CLAUDE.md, settings.json, skills/, extensions/) — ro source → rw dest
if [ -d /ccpod/config ]; then
  cp -r --remove-destination /ccpod/config/. "${CLAUDE_DIR}/"
fi

# 2. Restore persisted auth files:
#   .credentials.json — OAuth access/refresh tokens (lives inside CLAUDE_CONFIG_DIR)
#   .claude.json      — account state, migration flags (fixed at $HOME, not in CLAUDE_CONFIG_DIR)
# Proxy mode (CCPOD_PROXY_AUTH=1) skips this — the container uses a sentinel
# API key + ANTHROPIC_BASE_URL, no credential file is needed. With
# CCPOD_PROXY_SAVE=1 as well (auth.viaProxy), all but the saved Claude login and
# API key is restored and saved.
#
# All projects of a profile use one directory, but only the login and a few
# preferences (`shared` below) are common to them. Anything else a session
# changes, such as MCP servers and their logins, goes to the project's own file
# (.claude.<hash>.json, .credentials.<hash>.json). That holds the differences
# from the common file, with null for what was removed. What else is in the
# common file, from older versions or added by the user, is a baseline: every
# project sees it and no session changes it. `projects` is in the common file
# as well, under `ccpodProjects`, where older versions look for it.
#
# SEED_DIR keeps what each file looked like at start, so the exit path can tell
# whether this session changed it. Root-only: node must not be able to edit it.
SEED_DIR="$(mktemp -d "${PRIVATE_DIR}/seed.XXXXXX")"
case "${CCPOD_PROJECT_HASH}" in
  *[!0-9A-Za-z]*) echo "ccpod: FATAL: invalid CCPOD_PROJECT_HASH" >&2; exit 1 ;;
esac
# $h: the common file, $o: the project's own, $p: project hash. Without one
# (old ccpod versions) there is nothing to tell projects apart by.
JQ_LIB='
  def shared:
    if $name == ".credentials.json" then ["claudeAiOauth", "organizationUuid"]
    else ["oauthAccount", "primaryApiKey", "customApiKeyResponses", "userID",
      "hasCompletedOnboarding", "lastOnboardingVersion", "theme", "editorMode",
      "preferredNotifChannel", "verbose", "autoCompactEnabled"] end;
  def obj: if type == "object" then . else {} end;
  def only_shared: with_entries(select(.key as $k | shared | index($k)));
  def without_shared: with_entries(select(.key as $k | shared | index($k) | not));
  # The end of an approved key is part of it.
  def without_key: del(.primaryApiKey, .customApiKeyResponses);
  def own: without_shared | del(.projects, .ccpodProjects);
  # Two levels, so that one MCP server or login comes whole from one side.
  def diff($from; $to; $depth): reduce (($from + $to) | keys[]) as $k ({};
    if $from[$k] == $to[$k] then .
    elif $depth > 1 and ($from[$k] | type) == "object" and ($to[$k] | type) == "object"
    then .[$k] = diff($from[$k]; $to[$k]; $depth - 1)
    else .[$k] = $to[$k] end);
  def patch($changes; $depth): reduce ($changes | keys[]) as $k (.;
    if $changes[$k] == null then del(.[$k])
    elif $depth > 1 and (.[$k] | type) == "object" and ($changes[$k] | type) == "object"
    then .[$k] |= patch($changes[$k]; $depth - 1)
    else .[$k] = $changes[$k] end);
  # What a session of this project gets to see.
  def view: ($h[0] | obj) as $h | ($o[0] | obj) as $o |
    if $p == "" then $h | del(.ccpodProjects)
    elif $name == ".credentials.json" then $h | patch($o | own; 2)
    else ($h | del(.ccpodProjects) | patch($o | own; 2)) +
      # Every project is /workspace, so a common `projects`, from older versions,
      # shares folder trust. Take over its MCP servers, but not that.
      {projects: (($h.ccpodProjects | obj)[$p] //
        ($h.projects | obj | map_values({mcpServers: (obj | .mcpServers // {})})))} end;
'
# with_saved <file name> <filter> [jq options]: on the copies fetch_saved made.
with_saved() {
  _name="$1"; _filter="$2"; shift 2
  jq "$@" --arg name "${_name}" --arg p "${CCPOD_PROJECT_HASH}" \
    --slurpfile h "${SEED_DIR}/common" --slurpfile o "${SEED_DIR}/own" "${JQ_LIB}${_filter}"
}
own_name() { echo "${1%.json}.${CCPOD_PROJECT_HASH}.json"; }
is_json_object() { jq -e 'type == "object"' "$1" >/dev/null 2>&1; }
# fetch_one <saved file name> <copy in SEED_DIR>: `{}` and false if there is
# none. Never through a symlink: with the old mount path node can plant one.
fetch_one() {
  _file="${CREDENTIALS_DIR}/$1"; _copy="${SEED_DIR}/$2"
  if [ -f "$_file" ] && [ ! -L "$_file" ] && \
     cp -P -f --remove-destination "$_file" "$_copy" && [ ! -L "$_copy" ]; then
    if [ -n "${HAVE_JQ}" ] && ! is_json_object "$_copy"; then
      echo "ccpod: warning: ignoring the saved $1: not valid JSON" >&2
      echo '{}' > "$_copy"
    fi
    return 0
  fi
  echo '{}' > "${_copy}.new" && mv -fT "${_copy}.new" "$_copy"
  return 1
}
fetch_saved() {
  _found=1
  if fetch_one "$1" common; then _found=0; fi
  if fetch_one "$(own_name "$1")" own; then _found=0; fi
  return "$_found"
}
HAVE_JQ=
if command -v jq >/dev/null 2>&1; then HAVE_JQ=1; fi
# The saved Claude login is not for this session, only what is next to it.
NO_LOGIN="${CCPOD_TOKEN_AUTH:-${CCPOD_PROXY_SAVE}}"
# Whether to restore and save anything. Without jq, no key could be left out.
SAVES=1
if [ -n "${CCPOD_PROXY_AUTH}" ] && [ -z "${CCPOD_PROXY_SAVE:+${HAVE_JQ}}" ]; then SAVES=; fi
# restore_saved <file name> <where to>
restore_saved() {
  fetch_saved "$1" || return 0
  if [ -n "${HAVE_JQ}" ]; then
    _view=view
    # CLAUDE_CODE_OAUTH_TOKEN is the login. Keep an old one out of the
    # container, but not the MCP server logins next to it.
    [ -z "${NO_LOGIN}" ] || [ "$1" != .credentials.json ] || _view='view | without_shared'
    [ -z "${CCPOD_PROXY_SAVE}" ] || [ "$1" != .claude.json ] || _view='view | without_key'
    with_saved "$1" "$_view" -n > "${SEED_DIR}/view" || {
      echo "ccpod: warning: could not restore the saved $1" >&2
      return 0
    }
    mv -f "${SEED_DIR}/view" "${SEED_DIR}/$1"
  elif [ -n "${CCPOD_TOKEN_AUTH}" ] && [ "$1" = .credentials.json ]; then
    return 0
  else
    echo "ccpod: warning: the image has no jq, so the projects of this profile share all of $1 (folder trust, MCP servers and their logins)" >&2
    cp -f "${SEED_DIR}/common" "${SEED_DIR}/$1"
  fi
  (umask 077; cp -f --remove-destination "${SEED_DIR}/$1" "$2")
}
# Nothing asks for a login in these modes, so skip the onboarding (theme,
# welcome, login method). The file exists already: Claude's installer creates it
# in the image. $1: more jq to apply to it, $2: the value of $k in there.
skip_onboarding() {
  [ -f "${NODE_HOME}/.claude.json" ] || echo '{}' > "${NODE_HOME}/.claude.json"
  jq --arg k "${2:-}" "{theme: \"dark\"} + . + {hasCompletedOnboarding: true} $1" \
    "${NODE_HOME}/.claude.json" > "${SEED_DIR}/onboarded" 2>/dev/null && \
    cp -f --remove-destination "${SEED_DIR}/onboarded" "${NODE_HOME}/.claude.json" || true
}
if [ -n "${SAVES}" ]; then
  restore_saved .credentials.json "${CLAUDE_DIR}/.credentials.json"
  restore_saved .claude.json "${NODE_HOME}/.claude.json"
fi
if [ -n "${CCPOD_TOKEN_AUTH}" ]; then
  skip_onboarding ''
elif [ -n "${CCPOD_PROXY_AUTH}" ] && [ -n "${ANTHROPIC_API_KEY}" ]; then
  # The sentinel key is another one on every start, and each would bring the
  # question whether to use it. Claude identifies an approved key by its last
  # 20 characters.
  skip_onboarding '+ {customApiKeyResponses: {approved: [$k], rejected: []}}' \
    "$(printf '%s' "${ANTHROPIC_API_KEY}" | tail -c 20)"
fi

# 3. Plugins — symlink named volume so installs persist across runs
mkdir -p /ccpod/plugins
rm -rf "${CLAUDE_DIR}/plugins"
ln -sf /ccpod/plugins "${CLAUDE_DIR}/plugins"

# 4. State — symlink named volume or tmpfs mount
for dir in projects todos statsig file-history plans tasks; do
  mkdir -p "/ccpod/state/${dir}"
  rm -rf "${CLAUDE_DIR}/${dir}"
  ln -sf "/ccpod/state/${dir}" "${CLAUDE_DIR}/${dir}"
done
# Prompt history. Claude appends to it through the link, and leaves out its own
# clean-up of old prompts when the file is one (that would replace it).
rm -rf "${CLAUDE_DIR}/history.jsonl"
ln -s /ccpod/state/history.jsonl "${CLAUDE_DIR}/history.jsonl"

# 5. Git. System-level config is the lowest layer: the repo's own config, a
# mounted ~/.gitconfig and init commands all override it.
if command -v git >/dev/null 2>&1; then
  # Empty environment and cwd /: root's git must not act on GIT_* variables the
  # project may set (GIT_TRACE names a file to write to) or on its repository.
  system_git_config() {
    env -i PATH="${PATH}" git -C / config --file /etc/gitconfig "$@" 2>/dev/null
  }
  git_default() {
    system_git_config --get "$1" >/dev/null || system_git_config "$1" "$2" || \
      echo "ccpod: warning: could not set git $1" >&2
  }
  [ -z "${CCPOD_GIT_USER_NAME}" ] || git_default user.name "${CCPOD_GIT_USER_NAME}"
  [ -z "${CCPOD_GIT_USER_EMAIL}" ] || git_default user.email "${CCPOD_GIT_USER_EMAIL}"
  # Worktrees of this repo elsewhere on the host look deleted from in here.
  git_default gc.worktreePruneExpire never
  # With the other worktrees mounted read-only, gc fails and leaves a gc.log
  # that also stops the host's automatic gc.
  [ -z "${CCPOD_GIT_DIR}" ] || git_default gc.auto 0
fi
# The project is a worktree or submodule: its repository is mounted below
# /ccpod/git, at the same place relative to the project as on the host. Link the
# project there too, for paths from the repository to it (core.worktree).
if [ -n "${CCPOD_GIT_PROJECT}" ] && [ ! -e "/ccpod/git/${CCPOD_GIT_PROJECT}" ]; then
  mkdir -p "$(dirname "/ccpod/git/${CCPOD_GIT_PROJECT}")"
  ln -s /workspace "/ccpod/git/${CCPOD_GIT_PROJECT}"
fi
# Submodules inside the project have `../../..` paths to the repository, which
# end at / in here. Only these two directories: a complete repository at /.git
# would be picked up by git everywhere in the container.
if [ -n "${CCPOD_GIT_DIR}" ]; then
  for dir in modules worktrees; do
    if [ -d "/ccpod/git/${CCPOD_GIT_DIR}/${dir}" ] && [ ! -e "/${CCPOD_GIT_DIR}/${dir}" ]; then
      mkdir -p "/${CCPOD_GIT_DIR}"
      ln -s "/ccpod/git/${CCPOD_GIT_DIR}/${dir}" "/${CCPOD_GIT_DIR}/${dir}"
    fi
  done
fi

# Fix ownership so the node user can read/write everything. The saved
# logins are deliberately excluded: only root reads/writes them, and they are a
# host bind mount — chown-ing it would hand a 0700 host directory of OAuth
# tokens to another uid. (With step 0, `node` already is the host uid on Linux,
# so chown-ing the state bind mount is a no-op there.)
chown -R node:node "${CLAUDE_DIR}" "${NODE_HOME}" /ccpod/plugins /ccpod/state 2>/dev/null || true

# 5b. SSH: let `node` use what the host shared.
if [ -f /etc/ssh/ssh_known_hosts2 ] && ! "${GOSU}" node test -r /etc/ssh/ssh_known_hosts2; then
  # A 0600 file of another uid (root on the host): give ssh a readable copy.
  cat /etc/ssh/ssh_known_hosts2 >> /etc/ssh/ssh_known_hosts && \
    chmod 644 /etc/ssh/ssh_known_hosts
fi
if [ -n "${SSH_AUTH_SOCK}" ] && [ ! -S "${SSH_AUTH_SOCK}" ]; then
  echo "ccpod: warning: the host offers no SSH agent (with Colima, start it with --ssh-agent)" >&2
elif [ -n "${SSH_AUTH_SOCK}" ] && [ "$(stat -c %u "${SSH_AUTH_SOCK}")" != "$(id -u node)" ]; then
  # Another uid owns the socket (always root on Docker Desktop, or root on a
  # Linux host). Opening its mode would not do: ssh-agent itself refuses other
  # users. So root relays. `env -i`, because NODE_OPTIONS could load code that
  # `node` can write; the path is also known to src/container/runner.ts.
  if command -v node >/dev/null 2>&1; then
    rm -f /run/ccpod-ssh-agent.sock
    (cd / && umask 177 && exec env -i "$(command -v node)" -e '
      const net = require("net"), fs = require("fs");
      const [from, to, uid, gid] = process.argv.slice(1);
      // Ctrl-C in the terminal reaches the whole process group.
      for (const s of ["SIGINT", "SIGQUIT", "SIGHUP"]) process.on(s, () => {});
      net.createServer({ allowHalfOpen: true }, (client) => {
        const agent = net.connect({ path: from, allowHalfOpen: true });
        client.on("error", () => agent.destroy()).pipe(agent);
        agent.on("error", () => client.destroy()).pipe(client);
      }).listen(to, () => fs.chownSync(to, +uid, +gid));
    ' "${SSH_AUTH_SOCK}" /run/ccpod-ssh-agent.sock "$(id -u node)" "$(id -g node)") </dev/null >/dev/null 2>&1 &
    _n=0
    until [ "$(stat -c %u /run/ccpod-ssh-agent.sock 2>/dev/null)" = "$(id -u node)" ] || [ "$_n" -ge 50 ]; do
      sleep 0.1
      _n=$((_n + 1))
    done
    export SSH_AUTH_SOCK=/run/ccpod-ssh-agent.sock
  else
    echo "ccpod: warning: the SSH agent belongs to another user and this image has no node to relay it; ssh cannot use it" >&2
  fi
fi

# What to filter by under a restricted network. Anything unexpected means that
# ccpod asked for something this image does not know: do not run with less.
HOSTNAME_FILTER=0
case "${CCPOD_NETWORK_POLICY}:${CCPOD_NETWORK_FILTER:-address}" in
  restricted:hostname) HOSTNAME_FILTER=1 ;;
  *:address) ;;
  *)
    echo "ccpod: FATAL: unsupported network filter '${CCPOD_NETWORK_FILTER}' (policy '${CCPOD_NETWORK_POLICY}')." >&2
    exit 1
    ;;
esac
# The egress proxy only starts in step 8. Until then the network is open, as it
# is for init commands and plugin installs under any policy.
if [ "${HOSTNAME_FILTER}" = "1" ]; then
  EGRESS_URL="${HTTP_PROXY}"
  EGRESS_NO_PROXY="${NO_PROXY}"
  unset HTTP_PROXY http_proxy HTTPS_PROXY https_proxy NO_PROXY no_proxy
fi

# Under a restricted network, whoever controls the profile's Claude config (it may
# be a team's repository) must not get code to run in steps 6 and 7, before the
# firewall. Claude applies the `env` of these files to everything it starts, so
# PATH or GIT_SSH_COMMAND in there is enough. The same goes for what an earlier
# session left in .claude.json. So until the firewall is up:
#   settings.json, .claude.json     only have the keys listed here. Allow-lists:
#                                   Claude gains settings that run something.
#   other .* and *.json files       are absent. Claude reads some of them, such as
#     directly in the config        .config.json, in place of .claude.json.
SETTINGS_KEYS='["enabledPlugins"]'
STATE_KEYS='["installMethod", "autoUpdates", "autoUpdatesProtectedForNative",
  "firstStartTime", "firstStartVersion", "machineID", "migrationVersion", "userID",
  "oauthAccount", "primaryApiKey", "customApiKeyResponses", "hasCompletedOnboarding",
  "lastOnboardingVersion", "theme", "editorMode", "preferredNotifChannel", "verbose",
  "autoCompactEnabled"]'
HELD_BACK=
hold_failed() {
  echo "ccpod: FATAL: restricted network: $1" >&2
  exit 1
}
# node owns these files and what is above them, so root touches them only as node.
read_as_node() { "${GOSU}" node sh -c '[ ! -f "$1" ] || cat "$1"' sh "$1"; }
write_as_node() {
  "${GOSU}" node sh -c 'umask 077; rm -f "$1.new" && cat > "$1.new" && mv -fT "$1.new" "$1"' sh "$1"
}
# hold_back <file> <keys that stay>: the rest waits in SEED_DIR.
hold_back() {
  _held="${SEED_DIR}/held-${1##*/}"
  read_as_node "$1" > "$_held" || hold_failed "could not read $1"
  if [ ! -s "$_held" ]; then
    rm -f "$_held"
    return 0
  fi
  is_json_object "$_held" || hold_failed "$1 is not valid JSON"
  jq --argjson keys "$2" 'with_entries(select(.key as $k | $keys | index($k)))' \
    "$_held" > "${SEED_DIR}/kept" && write_as_node "$1" < "${SEED_DIR}/kept" || \
    hold_failed "could not hold back settings in $1"
}
# put_back <file> <keys that stayed>: add the rest to what init commands and
# plugin installs made of the file.
put_back() {
  _held="${SEED_DIR}/held-${1##*/}"
  [ -f "$_held" ] || return 0
  read_as_node "$1" > "${SEED_DIR}/now" || hold_failed "could not read $1"
  [ -s "${SEED_DIR}/now" ] || echo '{}' > "${SEED_DIR}/now"
  is_json_object "${SEED_DIR}/now" || \
    hold_failed "an init command or plugin install left $1 without valid JSON"
  jq --argjson keys "$2" --slurpfile held "$_held" '
    # $in: the key that holds the two. One server or marketplace comes whole from
    # one side. `claude mcp add` writes defaults next to the server, such as "not
    # trusted", so in `projects` what was saved wins.
    def add_to($held; $in; $saved_wins):
      if type == "object" and ($held | type) == "object" then
        . as $now | reduce keys[] as $k ($held;
          .[$k] = if has($k) and ($in | IN("mcpServers", "extraKnownMarketplaces") | not)
            then .[$k] as $old | $now[$k] | add_to($old; $k; $saved_wins or $k == "projects")
            else $now[$k] end)
      elif type == "array" and ($held | type) == "array" then $held + (. - $held)
      elif $saved_wins then (if $held == null then . else $held end)
      else . end;
    add_to($held[0] | with_entries(select(.key as $k | $keys | index($k) | not)); ""; false)' \
    "${SEED_DIR}/now" > "${SEED_DIR}/whole" && write_as_node "$1" < "${SEED_DIR}/whole" || \
    hold_failed "could not put the held back settings into $1"
}
# with_held_files <command...>: with the names of those other files, if any.
with_held_files() {
  for _file in /ccpod/config/.[!.]* /ccpod/config/*.json; do
    case "${_file##*/}" in settings.json) continue ;; esac
    [ ! -f "$_file" ] || set -- "$@" "./${_file##*/}"
  done
  case "$*" in *" ./"*) "$@" ;; esac
}
remove_held_files() { "${GOSU}" node sh -c 'cd "$1" && shift && rm -rf "$@"' sh "${CLAUDE_DIR}" "$@"; }
copy_held_files() {
  tar -C /ccpod/config -cf "${SEED_DIR}/files.tar" "$@" && \
    "${GOSU}" node tar -C "${CLAUDE_DIR}" -xf - --unlink-first < "${SEED_DIR}/files.tar"
}
if [ "${CCPOD_NETWORK_POLICY}" = "restricted" ] && \
   { [ -f /ccpod/config/post-init.sh ] || [ -n "${CCPOD_PLUGINS_TO_INSTALL}" ]; }; then
  [ -n "${HAVE_JQ}" ] || hold_failed "init commands and plugins need jq in the image"
  HELD_BACK=1
  with_held_files remove_held_files || hold_failed "could not hold back the config"
  hold_back "${CLAUDE_DIR}/settings.json" "${SETTINGS_KEYS}"
  hold_back "${NODE_HOME}/.claude.json" "${STATE_KEYS}"
fi

# A command as node before the firewall. Skills and installed plugins stay where
# they are and can bring hooks and MCP servers, as can the project: in safe mode a
# session that such a command starts (`claude -p`) loads none of them.
before_firewall() {
  if [ -n "${HELD_BACK}" ]; then
    CLAUDE_CODE_SAFE_MODE=1 HOME="${NODE_HOME}" PATH="${USER_PATH}" "${GOSU}" node "$@"
  else
    HOME="${NODE_HOME}" PATH="${USER_PATH}" "${GOSU}" node "$@"
  fi
}

# 6. Run user-defined init commands (as node user, in /workspace)
# Runs the copy: the 0700 mount is unreadable for node when the host user is root.
if [ -f /ccpod/config/post-init.sh ]; then
  echo "ccpod: running init commands..." >&2
  before_firewall \
    sh -c 'cd /workspace && sh "$1"' sh "${CLAUDE_DIR}/post-init.sh" >&2 || {
    STATUS=$?
    echo "ccpod: an init command failed (exit ${STATUS}); not starting." >&2
    exit "${STATUS}"
  }
fi

# 7. Delta-install missing plugins (comma-separated list from env)
if [ -n "${CCPOD_PLUGINS_TO_INSTALL}" ]; then
  for plugin in $(printf '%s' "${CCPOD_PLUGINS_TO_INSTALL}" | tr ',' '\n'); do
    # Installed plugins are the keys of this file: "name@marketplace".
    case "${plugin}" in
      *@*) _key="\"${plugin}\"" ;;
      *) _key="\"${plugin}@" ;;
    esac
    if [ -n "${plugin}" ] && \
       ! grep -qF "${_key}" "${CLAUDE_DIR}/plugins/installed_plugins.json" 2>/dev/null; then
      echo "ccpod: installing plugin: ${plugin}" >&2
      before_firewall claude plugin install "${plugin}" >&2 </dev/null || \
        echo "ccpod: warning: could not install plugin ${plugin}" >&2
    fi
  done
  # The install is kept in the volume, but `enabledPlugins` lives in this
  # container's settings.json. Enable what the profile declares, unless its own
  # settings say otherwise. As node: it owns the file and could have replaced it.
  _filter='
    (($want | split(",")) as $want | [$have[0].plugins // {} | keys[] | . as $key
      | select($want | any(. == $key or . == ($key | sub("@[^@]*$"; ""))))
      | {($key): true}] | add // {}) as $on
    | .enabledPlugins = $on + (.enabledPlugins // {})'
  HOME="${NODE_HOME}" PATH="${USER_PATH}" "${GOSU}" node sh -c '
    cd "$1" || exit 1
    [ -f plugins/installed_plugins.json ] || exit 0
    [ -f settings.json ] || echo "{}" > settings.json
    new=$(jq --arg want "$2" --slurpfile have plugins/installed_plugins.json "$3" settings.json) &&
      printf "%s\n" "$new" > settings.json
  ' sh "${CLAUDE_DIR}" "${CCPOD_PLUGINS_TO_INSTALL}" "${_filter}" || \
    echo "ccpod: warning: could not enable the profile's plugins" >&2
fi

# 8. Network restriction — apply iptables rules before launching claude (requires root)
if [ "${CCPOD_NETWORK_POLICY}" = "restricted" ]; then
  # Fail CLOSED: a restricted profile must never silently run wide open. If the
  # firewall cannot be enforced, abort rather than expose the credential-bearing
  # container to unrestricted egress.
  fail_closed() {
    echo "ccpod: FATAL: restricted network requested but could not be enforced ($1)." >&2
    echo "ccpod: refusing to start with unrestricted egress. Some rootless and VM-based runtimes cannot filter;" >&2
    echo "ccpod: to run there without restrictions, set 'network.policy: full' in the profile's profile.yml." >&2
    exit 1
  }

  command -v iptables >/dev/null 2>&1 || fail_closed "iptables not available"

  # Is IPv6 filtering in play? Only when the kernel has IPv6; then ip6tables is
  # mandatory (fail closed if missing, or IPv6 egress would leak past IPv4-only
  # rules).
  HAVE_IP6=0
  if [ -d /proc/sys/net/ipv6 ]; then
    command -v ip6tables >/dev/null 2>&1 || fail_closed "ip6tables not available"
    HAVE_IP6=1
  fi

  # Resolve the iptables binary for an address by family, or empty when that
  # family isn't being filtered (IPv6 literals contain ':'; IPv6 is skipped when
  # the kernel has no IPv6). `return 0` keeps `_ipt=$(ipt_bin …)` from tripping
  # `set -e` on the no-match case. ACCEPTs below are fail-safe, so tolerated.
  ipt_bin() {
    case "$1" in
      *:*) [ "$HAVE_IP6" = "1" ] && echo ip6tables ;;
      *) echo iptables ;;
    esac
    return 0
  }
  allow_dst() {
    _ipt=$(ipt_bin "$1"); [ -n "$_ipt" ] || return 0
    "$_ipt" -A OUTPUT -d "$1" -j ACCEPT 2>/dev/null || true
  }
  # Every IPv4 and IPv6 address of a name. Not `getent hosts`: it returns only
  # the IPv6 ones when a host has both.
  resolve_host() {
    { getent ahostsv4 "$1"; getent ahostsv6 "$1"; } 2>/dev/null | \
      awk '$1 !~ /^::ffff:/ {print $1}' | sort -u
  }
  allow_dns() {
    _ipt=$(ipt_bin "$1"); [ -n "$_ipt" ] || return 0
    "$_ipt" -A OUTPUT -p udp -d "$1" --dport 53 -j ACCEPT 2>/dev/null || true
    "$_ipt" -A OUTPUT -p tcp -d "$1" --dport 53 -j ACCEPT 2>/dev/null || true
  }

  # Append a rule to both families.
  both() {
    iptables -A OUTPUT "$@" || return 1
    [ "$HAVE_IP6" = "0" ] || ip6tables -A OUTPUT "$@"
  }

  if [ "$HOSTNAME_FILTER" = "1" ]; then
    # Only the egress proxy gets out, told apart by a uid nothing else has.
    EGRESS_UID=64901
    [ "$(id -u node)" != "$EGRESS_UID" ] || EGRESS_UID=64902
    # DNS for the proxy, and for root: that is this script, and Docker's own
    # resolver, which forwards queries from inside the container.
    for uid in 0 "$EGRESS_UID"; do
      both -p udp --dport 53 -m owner --uid-owner "$uid" -j ACCEPT && \
        both -p tcp --dport 53 -m owner --uid-owner "$uid" -j ACCEPT && \
        iptables -A OUTPUT -d 127.0.0.11 -m owner --uid-owner "$uid" -j ACCEPT || \
        fail_closed "DNS rule"
    done
    # Resolvers on loopback, such as Docker's on user-defined networks, would
    # pass the next rule. Block the address, for node: Docker rewrites the port
    # before this table sees it.
    for ns in 127.0.0.11 $(awk '/^nameserver/ {print $2}' /etc/resolv.conf 2>/dev/null); do
      case "$ns" in 127.*|::1) ;; *) continue ;; esac
      _ipt=$(ipt_bin "$ns"); [ -n "$_ipt" ] || continue
      "$_ipt" -A OUTPUT -d "$ns" -j REJECT 2>/dev/null || \
        "$_ipt" -A OUTPUT -d "$ns" -j DROP || fail_closed "resolver rule"
    done
    both -o lo -j ACCEPT || fail_closed "loopback rule"
    # Answers only: connections opened before the firewall end here.
    both -m conntrack --ctstate ESTABLISHED,RELATED --ctdir REPLY -j ACCEPT || \
      fail_closed "established/related rule"
    both -p tcp -m owner --uid-owner "$EGRESS_UID" -j ACCEPT || fail_closed "egress proxy rule"
    # The kernel finishes closed connections (last data, FIN) without an owner.
    both -p tcp -m owner ! --socket-exists -m conntrack --ctstate ESTABLISHED -j ACCEPT || \
      fail_closed "closing connections rule"
    if [ "$HAVE_IP6" = "1" ]; then
      for _type in neighbour-solicitation neighbour-advertisement; do
        ip6tables -A OUTPUT -p ipv6-icmp --icmpv6-type "$_type" -j ACCEPT 2>/dev/null || true
      done
    fi
  else
    # Allow loopback and established connections (both families).
    iptables -A OUTPUT -o lo -j ACCEPT || fail_closed "loopback rule"
    iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || \
      iptables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT || \
      fail_closed "established/related rule"
    if [ "$HAVE_IP6" = "1" ]; then
      ip6tables -A OUTPUT -o lo -j ACCEPT || fail_closed "IPv6 loopback rule"
      ip6tables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || \
        ip6tables -A OUTPUT -m state --state ESTABLISHED,RELATED -j ACCEPT || \
        fail_closed "IPv6 established/related rule"
    fi

    # Allow DNS only to the container's configured resolvers, not to any host —
    # an open :53 to the world is a ready-made exfiltration channel.
    for ns in $(awk '/^nameserver/ {print $2}' /etc/resolv.conf 2>/dev/null); do
      allow_dns "$ns"
    done
  fi

  # Proxy auth mode: allow the host-side auth proxy on its single port only,
  # not the whole host gateway (every host service listening on 0.0.0.0 would
  # otherwise be reachable). Host and port come from ANTHROPIC_BASE_URL, which
  # ccpod sets to http://host.docker.internal:<port>.
  if [ -n "${CCPOD_PROXY_AUTH}" ]; then
    _hp="${ANTHROPIC_BASE_URL#*://}"
    _hp="${_hp%%/*}"
    _proxy_host="${_hp%:*}"
    _proxy_port="${_hp##*:}"
    case "${_proxy_port}" in
      ''|*[!0-9]*) fail_closed "cannot determine auth proxy port from ANTHROPIC_BASE_URL" ;;
    esac
    for ip in $(resolve_host "${_proxy_host}"); do
      _ipt=$(ipt_bin "$ip"); [ -n "$_ipt" ] || continue
      "$_ipt" -A OUTPUT -p tcp -d "$ip" --dport "${_proxy_port}" -j ACCEPT || \
        fail_closed "auth proxy rule"
    done
  fi

  # Allow declared hosts (resolve domains to IPs at startup), dispatching each
  # resolved address to the matching IPv4/IPv6 table. With hostname filtering
  # these are only the allowed sidecars; the proxy handles the rest.
  set -f # `*.example.com` must not match files in the project
  for host in $(printf '%s' "${CCPOD_ALLOWED_HOSTS:-}" | tr ',' '\n'); do
    [ -z "$host" ] && continue
    case "$host" in
      *:*|*/*)
        # IPv6 address or CIDR — use directly
        allow_dst "$host"
        ;;
      *[!0-9.]*)
        _ips=$(resolve_host "$host")
        [ -n "$_ips" ] || \
          echo "ccpod: warning: cannot resolve allowed host '$host'; it stays blocked" >&2
        for ip in $_ips; do
          allow_dst "$ip"
          # node has no DNS then.
          [ "$HOSTNAME_FILTER" = "0" ] || printf '%s %s\n' "$ip" "$host" >> /etc/hosts
        done
        ;;
      *)
        # IPv4 literal (digits and dots only) — use directly
        allow_dst "$host"
        ;;
    esac
  done
  set +f

  # Fail fast rather than time out in tools that ignore the proxy settings.
  [ "$HOSTNAME_FILTER" = "0" ] || both -j REJECT 2>/dev/null || true

  # Drop all other outbound — the load-bearing rules; if they do not install,
  # we are not actually restricted.
  iptables -A OUTPUT -j DROP || fail_closed "default-deny rule"
  if [ "$HAVE_IP6" = "1" ]; then
    ip6tables -A OUTPUT -j DROP || fail_closed "IPv6 default-deny rule"
  fi

  if [ "$HOSTNAME_FILTER" = "1" ]; then
    EGRESS_LOG=/run/ccpod/egress.log
    EGRESS_PORT="${EGRESS_URL##*:}"
    EGRESS_SCRIPT=/usr/local/lib/ccpod/egress-proxy.mjs
    case "${EGRESS_PORT}" in
      ''|*[!0-9]*) fail_closed "cannot determine the egress proxy port from HTTP_PROXY" ;;
    esac
    [ -f "$EGRESS_SCRIPT" ] || fail_closed "the image has no egress proxy"
    NODE_BIN="$(command -v node)" || fail_closed "the image has no Node.js for the egress proxy"
    mkdir -p "${EGRESS_LOG%/*}" && : > "$EGRESS_LOG" && \
      chmod 755 "${EGRESS_LOG%/*}" && chmod 644 "$EGRESS_LOG" || fail_closed "egress proxy log"
    # A clean environment, and its own session so Ctrl-C does not reach it.
    (cd / && exec setsid env -i CCPOD_EGRESS_PORT="$EGRESS_PORT" UV_THREADPOOL_SIZE=16 \
      CCPOD_ALLOWED_HOSTNAMES="${CCPOD_ALLOWED_HOSTNAMES}" \
      "$GOSU" "${EGRESS_UID}:${EGRESS_UID}" "$NODE_BIN" "$EGRESS_SCRIPT" \
      </dev/null >>"$EGRESS_LOG" 2>&1) &
    EGRESS_PID=$!
    _tries=0
    until grep -qx ready "$EGRESS_LOG"; do
      _tries=$((_tries + 1))
      if [ "$_tries" -gt 150 ] || ! kill -0 "$EGRESS_PID" 2>/dev/null; then
        cat "$EGRESS_LOG" >&2
        fail_closed "the egress proxy did not start"
      fi
      sleep 0.1
    done
    export HTTP_PROXY="$EGRESS_URL" http_proxy="$EGRESS_URL" \
      HTTPS_PROXY="$EGRESS_URL" https_proxy="$EGRESS_URL" \
      NO_PROXY="$EGRESS_NO_PROXY" no_proxy="$EGRESS_NO_PROXY"
    echo "ccpod: restricted network active, filtering by host name (${CCPOD_ALLOWED_HOSTS:+sidecars: ${CCPOD_ALLOWED_HOSTS}; }refusals: ${EGRESS_LOG})" >&2
  else
    echo "ccpod: restricted network active (allowed: ${CCPOD_ALLOWED_HOSTS:-none})" >&2
  fi
fi

if [ -n "${HELD_BACK}" ]; then
  with_held_files copy_held_files || hold_failed "could not put back the config"
  put_back "${CLAUDE_DIR}/settings.json" "${SETTINGS_KEYS}"
  put_back "${NODE_HOME}/.claude.json" "${STATE_KEYS}"
fi

# Save both auth files for the next container. Only what this session changed is
# written, so a long-lived container cannot put back a refresh token that a
# newer one has already replaced.
expires_at() {
  # The Claude login's own expiry; the file can hold MCP server tokens too.
  tr -d '\n' < "$1" 2>/dev/null | grep -o '"claudeAiOauth"[^}]*' | \
    grep -o '"expiresAt"[^,}]*' | head -n 1 | tr -dc 0-9
}
# take_session <file name> <where from>: node controls the source and everything
# above it, so read it as node. As root, a link could point at the saved files.
take_session() {
  _taken="${SEED_DIR}/session$1"
  "${GOSU}" node sh -c '[ -f "$1" ] && [ ! -L "$1" ] && exec timeout 10 cat "$1"' \
    sh "$2" > "$_taken" 2>/dev/null || : > "$_taken"
}
# put_saved <new content> <file name>
put_saved() {
  # Renamed into place: a container starting right now must not see half a file.
  _dst="${CREDENTIALS_DIR:?}/${2:?}"
  _tmp="${_dst}.$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  (umask 077; cp -P -f --remove-destination "$1" "$_tmp" 2>/dev/null) || {
    rm -f "${_tmp:?}"
    echo "ccpod: warning: could not save $2" >&2
    return 0
  }
  # Written by root: give it to whoever owns the directory on the host.
  chown -h --reference="${CREDENTIALS_DIR}" "$_tmp" 2>/dev/null || true
  # Someone may still want to repair what was not JSON.
  if [ -n "${HAVE_JQ}" ] && [ -s "$_dst" ] && [ ! -L "$_dst" ] && ! is_json_object "$_dst"; then
    mv -fT "$_dst" "${_dst}.invalid" 2>/dev/null || true
  fi
  mv -fT "$_tmp" "$_dst" 2>/dev/null || rm -f "${_tmp:?}"
}
# save_auth <file name>: $s is what the session left, $b what it started with.
save_auth() {
  _src="${SEED_DIR}/session$1"; _seed="${SEED_DIR}/$1"
  if [ ! -s "$_src" ] || cmp -s "$_src" "$_seed"; then
    return 0
  fi
  [ -f "$_seed" ] || echo '{}' > "$_seed"
  # What the host has now, which another container may have changed meanwhile.
  fetch_saved "$1" || true
  if [ -z "${HAVE_JQ}" ]; then
    # All or nothing.
    if [ "$1" = .credentials.json ]; then
      [ -z "${CCPOD_TOKEN_AUTH}" ] || return 0
      _new=$(expires_at "$_src"); _old=$(expires_at "${SEED_DIR}/common")
      if [ "${_old:-0}" -gt "${_new:-0}" ]; then
        return 0
      fi
    fi
    put_saved "$_src" "$1"
    return 0
  fi
  # Cut short: no reason to drop what the host has.
  is_json_object "$_src" || return 0
  with_saved "$1" '
      # Per key: what this session changed, else what the host has. Another
      # session may have added a trust decision or MCP server.
      def merge($s; $b; $d; $depth):
        if $s == $b then $d
        elif $depth > 0 and ($s | type) == "object" and ($d | type) == "object" then
          ($b | obj) as $b | reduce (($s + $d) | keys[]) as $k ({};
            merge($s[$k]; $b[$k]; $d[$k]; $depth - 1) as $v |
            if $v == null then . else .[$k] = $v end)
        else $s end;
      def expiry: .claudeAiOauth | obj | .expiresAt | numbers // 0;
      ($s[0] | if $proxy != "" and $name == ".claude.json" then without_key else . end) as $s |
      ($b[0] | obj) as $b | view as $now | ($h[0] | obj) as $h |
      (if $name == ".credentials.json" then
        # The parts of a login belong together. It is never replaced by one that
        # expires earlier, nor by a /login in a token session.
        (if $token != "" or ($s | only_shared) == ($b | only_shared) or
            ($now | expiry) > ($s | expiry)
         then $now else $s end | only_shared) +
        merge($s | without_shared; $b | without_shared; $now | without_shared; 2)
      else
        merge($s | del(.ccpodProjects) | .projects |= obj; $b | .projects |= obj; $now; 100)
      end) as $new |
      if $p == "" then
        {common: ($new + ($h | {ccpodProjects} | with_entries(select(.value != null))))}
      else {
        common: (($h | without_shared) + ($new | only_shared) +
          if $name == ".credentials.json" then {}
          else {ccpodProjects: (($h.ccpodProjects | obj) + {($p): ($new.projects // {})})} end),
        own: diff($h | own; $new | own; 2)
      } end |
      if .common == $h then .common = null else . end |
      if .own == ($o[0] | obj) then .own = null else . end' \
    -n --arg token "${NO_LOGIN}" --arg proxy "${CCPOD_PROXY_SAVE}" --slurpfile s "$_src" --slurpfile b "$_seed" \
    > "${SEED_DIR}/merged" || {
      echo "ccpod: warning: could not save the changes to $1" >&2
      return 0
    }
  if jq -e '.common // empty' "${SEED_DIR}/merged" > "${SEED_DIR}/new"; then
    put_saved "${SEED_DIR}/new" "$1"
  fi
  if jq -e '.own // empty' "${SEED_DIR}/merged" > "${SEED_DIR}/new"; then
    put_saved "${SEED_DIR}/new" "$(own_name "$1")"
  fi
}
# If a Claude version replaced the history link by a file after all, bring what
# is new in it back to the state. As node, which can write to both places.
save_history() {
  if [ -f "${CLAUDE_DIR}/history.jsonl" ] && [ ! -L "${CLAUDE_DIR}/history.jsonl" ]; then
    "${GOSU}" node sh -c 'touch "$2" && awk "FILENAME == ARGV[1] { seen[\$0]; next } !(\$0 in seen)" "$2" "$1" > "$1.new" && cat "$1.new" >> "$2"' \
      sh "${CLAUDE_DIR}/history.jsonl" /ccpod/state/history.jsonl || true
  fi
}
save_all_auth() {
  [ ! -d /ccpod/state ] || (
    flock -w 5 9 2>/dev/null || true
    save_history
  ) 9< /ccpod/state
  [ -n "${SAVES}" ] && [ -d "${CREDENTIALS_DIR}" ] || return 0
  # Before the lock: its descriptor would be a way past PRIVATE_DIR for node.
  take_session .credentials.json "${CLAUDE_DIR}/.credentials.json"
  take_session .claude.json "${NODE_HOME}/.claude.json"
  (
    # Sessions that end together must not both merge into the same old file.
    flock -w 5 9 2>/dev/null || true
    save_auth .credentials.json
    save_auth .claude.json
  ) 9< "${CREDENTIALS_DIR}"
}

# Tools often only say that a connection failed. Name the hosts, without the
# telemetry that Claude Code tries to send.
report_refusals() {
  [ "${HOSTNAME_FILTER}" = "1" ] || return 0
  _hosts="$(sed -n 's/^[^ ]* refused: \([^ ]*\) is not in network\.allow$/\1/p' "$EGRESS_LOG" | \
    sed 's/:443$//; s/:80$//' | grep -v 'datadoghq\.com$' | sort -u | head -n 10 | paste -sd ' ' -)" || true
  [ -z "${_hosts}" ] || \
    echo "ccpod: the network filter refused: ${_hosts} (add the ones you trust to network.allow in the profile)" >&2
}

# Drop to node user. An interactive shell runs in the foreground so bash gets TTY
# process group control (backgrounding prevents tcsetpgrp and causes immediate
# exit). Without a TTY the path below is used, because it forwards signals: this
# script is PID 1, and the command would never see them.
if [ "${CCPOD_SHELL_MODE}" = "1" ] && [ -t 0 ]; then
  trap - INT TERM HUP
  STATUS=0
  HOME="${NODE_HOME}" PATH="${USER_PATH}" "${GOSU}" node "$@" || STATUS=$?
  save_all_auth
  report_refusals
  exit $STATUS
fi

# A backgrounded child gets stdin=/dev/null in a non-interactive sh; keep the
# real stdin via fd 3 (`<&0` alone does not work).
exec 3<&0
# It also ignores SIGINT there, and so would everything it starts. Undo that,
# and give the command its own process group, so that a Ctrl-C can go to all of
# it like in a terminal. Absolute paths: see GOSU.
set -- "${GOSU}" node "$@"
if [ ! -t 0 ] && _setsid="$(command -v setsid)"; then
  set -- "${_setsid}" "$@"
fi
if env --default-signal=INT,QUIT true 2>/dev/null; then
  set -- "$(command -v env)" --default-signal=INT,QUIT "$@"
fi
HOME="${NODE_HOME}" PATH="${USER_PATH}" "$@" <&3 3<&- &
CHILD_PID=$!
trap 'kill -TERM "$CHILD_PID" 2>/dev/null' TERM HUP
if [ -t 0 ]; then
  # The terminal has already sent it to the command as well.
  trap : INT
else
  # Once: `docker start --attach` and ccpod may both pass on the same Ctrl-C.
  trap '[ -n "${INTERRUPTED}" ] || kill -INT "-$CHILD_PID" 2>/dev/null || kill -INT "$CHILD_PID" 2>/dev/null; INTERRUPTED=1' INT
fi
# `wait` returns early (>128) when a trapped signal arrives while the child is
# still alive; keep waiting so we copy back credentials only after it exits.
# STATUS is overwritten on every pass so the final value is the child's own.
while :; do
  STATUS=0
  wait $CHILD_PID || STATUS=$?
  kill -0 "$CHILD_PID" 2>/dev/null || break
done
# The child may end between such an early return and the check above. Then its own
# code is still to be collected (127: it was).
if [ "$STATUS" -gt 128 ]; then
  LAST=0
  wait "$CHILD_PID" 2>/dev/null || LAST=$?
  [ "$LAST" = 127 ] || STATUS=$LAST
fi

save_all_auth
report_refusals
exit $STATUS
