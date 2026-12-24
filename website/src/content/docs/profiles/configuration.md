---
title: Profile Configuration Reference
description: "Every field in ccpod's profile.yml with defaults, validation rules, and examples: config source, image, auth, state, SSH, network, ports, plugins, and services."
---

A profile is a YAML file at `~/.ccpod/profiles/<name>/profile.yml`. ccpod validates it with [Zod](https://zod.dev) at load time — invalid files fail fast with a readable error.

The defaults below apply when a field is absent. The setup wizard writes stricter values into new profiles: a [filtered network](../../features/network/#what-the-wizard-writes), no SSH agent, and state per project.

## Full example

```yaml
name: personal
description: My personal Claude environment

config:
  source: local                 # "local" | "git"
  path: ~/.my-claude-config     # local path to config dir
  # source: git
  # repo: https://github.com/org/claude-config
  # sync: daily                 # "always" | "daily" | "pin"
  # ref: main
  # shared: true                # read ccpod-shared.yml from there

image:
  use: ghcr.io/yorch/ccpod:latest
  # use: build
  # dockerfile: "{{profile_dir}}/Dockerfile"

auth:
  type: api-key                 # "api-key" | "oauth" | "oauth-token" | "proxy"
  keyEnv: ANTHROPIC_API_KEY     # env var to read from (api-key only)
  # keyFile: ~/.ccpod/credentials/default/api-key  # must be under ~/.ccpod (api-key only)
  # viaProxy: true              # keep the key on the host (api-key only)

state: ephemeral                # "ephemeral" (default) | "persistent"

ssh:
  agentForward: true            # forward SSH_AUTH_SOCK
  mountSshDir: false            # mount ~/.ssh read-only

git:
  identity: true                # commit as the host's global user.name / user.email

network:
  policy: full                  # "full" | "restricted"
  allow: []                     # domains/IPs allowed in restricted mode
  filter: address               # "address" | "hostname" (HTTP(S) only, stricter)

ports:
  list:
    - "3000:3000"               # host:container, on all host interfaces
  autoDetectMcp: true           # expose HTTP/SSE MCP ports from .mcp.json

security:
  privileges: minimal           # "minimal" (default) | "docker" (needed for sudo)

# resources:                    # memory and cpus: no limit unless set
#   memory: 8g
#   cpus: 4
#   pids: 4096                  # the default

plugins:
  - mcp-server-brave-search     # delta-installed on first run
pluginIsolation: per-project    # "per-project" (default) | "per-profile"

env:
  - DATABASE_URL                # host env vars to forward

services:
  postgres:
    image: postgres:17
    env:
      POSTGRES_PASSWORD: dev
    volumes:
      - ccpod-pg-data:/var/lib/postgresql/data
```

## Field reference

Unknown keys are reported with a warning, and a suggestion when they look like a typo. Top-level keys starting with `x-` are ignored, so they can hold YAML anchors.

### `name` *(required)*

`/^[a-zA-Z0-9_-]{1,64}$/`. Used as a directory name and Docker label. Validated at parse time.

### `config` *(required)*

| Field | Type | Notes |
|---|---|---|
| `source` | `local` \| `git` | Where to read the Claude config tree. |
| `path` | string | `source: local` only. Tilde-expanded; relative paths are resolved against the profile directory. Defaults to `config/` in the profile directory. If the path does not exist, `ccpod run` warns and starts without the profile's settings, and `ccpod config validate` fails. |
| `repo` | string | Required when `source: git`. Accepts `https://`, `http://`, `ssh://`, `git://`, or scp-style `user@host:path` URLs; values starting with `-` are rejected. Cached checkouts are verified as clean, owned Git repositories with the configured origin before reuse or reset. Unsafe destinations fail closed; a failed remote fetch may use a previously verified cached copy. |
| `sync` | `always` \| `daily` \| `pin` | When to refresh the clone. `pin` never re-pulls. |
| `ref` | string | Branch, tag, or commit to check out. Defaults to remote HEAD. |
| `shared` | boolean | Default `true`: if the config source has a [`ccpod-shared.yml`](../team/#share-plugins-sidecars-and-commands), add its `plugins`, `services`, `init`, `claudeArgs` and `permissions` to this profile. `false` ignores the file. |
| `allowSharedSetup` | boolean | Default `false`. Matters only with `network.policy: restricted`: `true` lets the `init` commands and `plugins` of `ccpod-shared.yml` run, which happens before the network filter starts. |

### `image` *(required)*

| Field | Type | Notes |
|---|---|---|
| `use` | string | Image reference (e.g. `ghcr.io/yorch/ccpod:latest`) or the literal `build`. |
| `dockerfile` | string | Optional. Setting it selects a build, whatever `use` says. With `use: build` and no `dockerfile`, defaults to `Dockerfile` in the profile directory. Absolute path, path relative to the **profile directory** (never the project — a cloned repo's own Dockerfile is not built), or `{{profile_dir}}/Dockerfile`. |

When `use: build`, both `ccpod run` and `ccpod image build` use the same tag `ccpod-local-<profile>-<hash>:latest` (hash derived from the Dockerfile contents, any `entrypoint.sh` and `egress-proxy.mjs` beside it or in the build context, and the ccpod version, so upgrading ccpod rebuilds once). Running `ccpod image build` pre-builds the image so `ccpod run` reuses it without rebuilding. Override the tag with `--tag`. Force a rebuild with `ccpod run --rebuild`.

### `auth` *(required)*

| Field | Type | Notes |
|---|---|---|
| `type` | `api-key` \| `oauth` \| `oauth-token` \| `proxy` | |
| `keyEnv` | string | Env var name to read on the host (`api-key` only). |
| `keyFile` | string | File on the host to read (`api-key` only). Must be a path under `~/.ccpod/` (no `..`; any symlink below `~/.ccpod/` and any non-regular file is rejected, because the credentials dir is writable from the container); use `keyEnv` for keys stored elsewhere. |
| `viaProxy` | boolean | Keep the API key on the host (`api-key` only). Default `false`. See below. |
| `tokenEnv` | string | Env var name to read on the host (`oauth-token` only). Default `CLAUDE_CODE_OAUTH_TOKEN`. |
| `tokenFile` | string | File on the host to read when `tokenEnv` is not set (`oauth-token` only). Same rules as `keyFile`. |

For `api-key`, the key is an environment variable in the container, so code in it can read the key and send it elsewhere. With `viaProxy: true`, which the setup wizard offers, the key stays on the host:

```yaml
auth:
  type: api-key
  keyEnv: ANTHROPIC_API_KEY
  viaProxy: true
```

ccpod then starts a small HTTP proxy on the host for each session. The container gets the proxy's address and a random key that only works there, and the proxy replaces it with yours.

- **It does not stop code from using the key.** As long as the session runs, any code in the container can send its own requests through the proxy, to every API endpoint that the key may use, and you pay for them. It cannot take the key along. Give the key a spend limit.
- MCP servers, their logins and preferences are saved between sessions as usual, and code in the container can read them. A Claude login or API key saved from earlier sessions stays out. This needs an image of the same release as ccpod; with an older one, nothing is saved and ccpod warns.
- ccpod does not pass on variables that contain the key, also under another name, nor `ANTHROPIC_AUTH_TOKEN` and the `CLAUDE_CODE_USE_*` switches, which Claude would use instead of the key. It warns when it drops one. It cannot find copies of the key in your project or in the files of your profile.
- For an LLM gateway, put `ANTHROPIC_BASE_URL=https://...` under `env:`. The proxy sends the requests there, with your key as `x-api-key`; it does not put the key in an `Authorization` header. The address is used from the host, so write `localhost` instead of `host.docker.internal`, and publish the port of a sidecar on `127.0.0.1`. Use a gateway that you trust: one that repeats request headers in its answers, for example in error messages, would hand the key to the container. ccpod stops with an error if the profile's `settings.json` sets `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`, because Claude would then go around the proxy.
- The session ends with `ccpod run`: you cannot detach from it and reattach. Start more sessions with `--session`.
- With `network.policy: restricted`, the container reaches only the proxy, not Anthropic itself. Add `api.anthropic.com` to `network.allow` if you want WebFetch.
- If Anthropic refuses the key, Claude says that it is invalid, and ccpod names the variable or file it came from when the session ends.

For `oauth`, ccpod manages tokens in `~/.ccpod/credentials/<name>/`.

For `oauth-token`, ccpod passes a long-lived token to Claude as `CLAUDE_CODE_OAUTH_TOKEN`. Create one with `claude setup-token` (Pro, Max, Team or Enterprise plan). It is valid for a year and is never refreshed, so it suits headless runs and several containers at once:

```yaml
auth:
  type: oauth-token
  tokenFile: ~/.ccpod/credentials/default/oauth_token   # chmod 600; or export CLAUDE_CODE_OAUTH_TOKEN
```

- A missing token, or an API key or refresh token in its place, stops `ccpod run` with an error that does not show the value.
- Claude prefers `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and the `CLAUDE_CODE_USE_*` provider switches to this token. ccpod does not pass them on in this mode, and warns when it drops one. It also warns when the profile's `settings.json` sets one of them or an `apiKeyHelper`.
- A saved login from an earlier `auth.type: oauth` stays on the host and does not enter the container.
- Code in the container can read the token, as with an API key. Use `proxy`, or an API key with `viaProxy`, to keep the credential on the host.
- `claude --bare` ignores this token, and it cannot fetch claude.ai connectors or start Remote Control sessions.

For `proxy`, ccpod starts a local HTTP proxy that shares the host's OAuth session without copying credentials into the container. The container runs claude in API-key mode with a sentinel key, and the proxy injects the real OAuth bearer token into each request. This eliminates the refresh-token rotation race that occurs when multiple containers share the same OAuth login. The proxy holds the only refresh token, serializes refreshes with a single-flight lock, and writes refreshed tokens back to the host credential store (the Keychain on macOS, the credentials file elsewhere). Requires host OAuth credentials — run `claude /login` on the host first. If native `claude` runs concurrently on the host and refreshes the same OAuth session, the proxy re-reads the host credential store to recover, but a brief window of 401s is possible.

### `state`

`ephemeral` (default) wipes Claude history and session state when the container exits. `persistent` binds `~/.ccpod/state/<name>/` on the host into the container — history, prompt history, todos, plans and file history survive across runs. Override per run with `--no-state`.

### `stateIsolation`

`per-profile` (the default when the field is absent) shares state across all projects using the same profile. `per-project`, which `ccpod init` writes into new profiles, isolates state per project (`ccpod state isolate` switches an existing profile and keeps its history) — each project gets its own `~/.ccpod/state/<name>/<projectHash>/` directory, preventing cross-project state leakage. Only meaningful with `state: persistent`. See [State Persistence](../../features/state/) for details.

### `plugins`

A list of Claude Code plugin names to install on first run. ccpod passes them to the container entrypoint, which delta-installs only the ones not already present — subsequent runs are fast.

```yaml
plugins:
  - mcp-server-brave-search
  - mcp-server-filesystem
```

### `pluginIsolation`

`per-project` (default) gives each project its own Docker volume for installed plugins, so the plugins above are installed once per project. A plugin you install by hand with `/plugin` exists only in that project; list it under `plugins` to have it everywhere.

Marketplaces you add are kept with the plugins, so each project needs them too. Only the official one is there from the start. Let `init`, which runs before plugins are installed, add the others:

```yaml
init:
  - claude plugin marketplace add your-org/your-marketplace
plugins:
  - some-plugin@your-marketplace
```

`per-profile` shares one volume between all projects of the profile. Code running in any of them can then alter an installed plugin, and the next project runs that plugin, hooks included, with its own files and login. Use it only for a profile whose projects you all trust.

Switching keeps the other mode's volumes. ccpod never copies plugins from the shared volume to a project, because it cannot tell whether they were altered.

### `ssh`

| Field | Default | Notes |
|---|---|---|
| `agentForward` | `true` | Forwards your SSH agent into the container, and mounts `~/.ssh/known_hosts` read-only. See [SSH](../../features/ssh/). Not supported with Podman (skipped with a warning). |
| `mountSshDir` | `false` | Mounts `~/.ssh` read-only. Skipped with a warning if it does not exist. |

### `git`

| Field | Default | Notes |
|---|---|---|
| `identity` | `true` | Uses `user.name` and `user.email` from your global git config (includes are followed) for commits made in the container. Nothing else is copied. It is the lowest layer: the repo's own config, `init` commands and `GIT_AUTHOR_*` variables win. Set `false` to keep your name and email out of the container. |
| `worktree` | `true`, or `false` with `isolation: true` | When the project is a linked worktree or a submodule, its `.git` is a file that points at a repository elsewhere. This mounts that repository read-write so git works. |

ccpod mounts the repository only if the repository itself lists the project as its worktree or submodule, so a `.git` file in a cloned repo cannot name some other directory. Otherwise it prints a warning with the reason and starts without the mount. After moving a worktree or its repository, run `git worktree repair` on the host.

Things to know in such a session:

- The container can write to the whole shared repository, hooks and config included, as it can in an ordinary checkout. In a worktree that also affects the main checkout. For a submodule only its own part is mounted.
- Your other worktrees are mounted read-only and cannot be removed from inside. This also means `git worktree add` and `git gc` fail there: run them on the host.
- In an ordinary checkout, do not run `git worktree prune` in the container: worktrees that are not inside the project look deleted from there, and git would drop their index and `HEAD`. (`git gc` is safe with the current image.)
- Run `git submodule update --init` on the host. A submodule set up inside the container gets a path that only works there.
- Repositories created with `worktree.useRelativePaths` (git 2.48 or later) need the same git version in the image.
- The entrypoint has to support this, so rebuild custom images that carry an older copy.

### `network`

| Field | Notes |
|---|---|
| `policy` | `full` (default, bridge with internet) or `restricted` (allow-list only). |
| `allow` | Hostnames/IPs to allow in restricted mode. The profile's own `services` are allowed without being listed. |
| `filter` | `address` (default) resolves `allow` at container start and filters by IP address. `hostname` sends HTTP(S) through a filtering proxy and blocks everything else, DNS included. It needs `policy: restricted` and also takes `*.example.com` and `host:port` entries. |

See [Network Policy](../../features/network/).

### `security`

| `privileges` | |
|---|---|
| `minimal` (default) | The container starts without Docker's usual [capabilities](https://docs.docker.com/engine/security/#linux-kernel-capabilities), except the few its setup needs, and with `no-new-privileges`. Claude and everything it starts run as a normal user, and cannot become root in the container. |
| `docker` | Docker's default capabilities, and setuid programs such as `sudo` work. ccpod 0.11 and older did this. |

With `minimal`, these do not work:

- `sudo`, `su` and other setuid programs, in `init` commands, custom images and sessions. `sudo` says `The "no new privileges" flag is set`. Install packages in a [Dockerfile](#image-required) instead of with `sudo apt-get` in `init`, or set `privileges: docker`.
- Programs that were given file capabilities with `setcap`: the kernel refuses to start them (`Operation not permitted`). Only `cap_net_bind_service` is fine. `ping` from Debian needs none.

Listening on a port below 1024 works as before with Docker.

With `network.policy: restricted`, `no-new-privileges` stays on also with `docker`, so `sudo` does not work there: root could remove the firewall.

The setting applies to the containers of `ccpod run`, `shell`, `exec` and `plugins update`, not to [sidecars](../../features/sidecars/). A project's `.ccpod.yml` cannot change it, and `ccpod profile install` lists `docker` among the things to look at.

### `resources`

Limits for the container that Claude runs in. Without `memory` and `cpus` it can use all of the machine, or of the Docker VM on macOS. Sidecars are not limited.

| Field | Notes |
|---|---|
| `memory` | A size with a unit: `512m`, `8g`. When it is used up, the kernel kills a process in the container, often Claude itself; ccpod then names this setting. With swap on the host, the container may use as much again in swap. |
| `cpus` | CPU time in CPUs, for example `1.5`. Docker refuses more than the machine has, so a profile used on several machines needs the smallest. |
| `pids` | Most processes and threads at once: a number of at least 64, or `unlimited`. Default `4096`. It stops fork bombs. An idle session has about 20, a Node.js test runner about 12 per worker, so the default leaves room for large parallel builds. With `unlimited`, ccpod sets no limit; Podman then applies its own of 2048. |

ccpod passes them to Docker as `--memory`, `--cpus` and `--pids-limit`. Rootless Docker and Podman need cgroup v2 with these controllers delegated to your user; without that they refuse the container or ignore the limit. If yours refuses the default of `pids`, set `pids: unlimited`. To see what applies: `ccpod exec -- cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/pids.max`.

A project's `.ccpod.yml` cannot set them. A changed limit applies to new containers: when you reattach to a running session, ccpod warns that its options differ.

### `ports`

| Field | Notes |
|---|---|
| `list` | Manual `host:container` mappings, published on all host interfaces. |
| `autoDetectMcp` | Default `true`. If the project has a `.mcp.json`, the ports of HTTP/SSE servers on `localhost` are published on `127.0.0.1`. |

### `env`

A list of entries describing env vars to expose in the container. Three forms are supported:

| Form | Behaviour |
|---|---|
| `KEY` | Forward the host value of `KEY` (skipped if unset on host). |
| `KEY=value` | Set a literal value. |
| `KEY=${HOST_VAR}` / `KEY=${HOST_VAR:-default}` | Interpolate a host variable into the value at run time. Missing vars without a `:-default` substitute an empty string and emit a warning. |

```yaml
env:
  - DATABASE_URL                       # forward host DATABASE_URL
  - NODE_ENV=development               # literal
  - GH_TOKEN=${GITHUB_TOKEN}           # interpolate
  - REGION=${AWS_REGION:-us-east-1}    # interpolate with default
```

Interpolation syntax follows POSIX shell: `${NAME}` and `${NAME:-default}` only (no `:?`, `:+`, command substitution, or nesting). Names match `[A-Za-z_][A-Za-z0-9_]*`. The `:-default` portion is a literal string — variable references inside it (e.g. `${REGION:-us-${ZONE}}`) are not expanded. Following POSIX semantics, a host var set to the empty string is still considered "set" and wins over `:-default`; only an unset var triggers the default. Interpolation is currently scoped to **`env` values only**; other string fields (`image`, `binds`, `claudeArgs`, etc.) take their values literally. Project `.ccpod.yml` `env:` entries and `--env KEY=VALUE` CLI overrides accept the same syntax.

### `allowProjectEnvForward`

Default `[]`. A list of host variable names that a project's `.ccpod.yml` `env:` is allowed to forward by bare name (e.g. `- GITHUB_TOKEN`). By default a project entry that names a host variable is ignored with a warning, because a cloned repo could otherwise pull any secret from your shell into the container — the same reason `${VAR}` interpolation is blocked in project env.

```yaml
allowProjectEnvForward:
  - GITHUB_TOKEN
  - NPM_TOKEN
```

Project `KEY=literal` entries do not need this, but [blocked names](../../project-config/overview/#what-a-project-cant-do) stay blocked. Profile `env:` and `--env` are trusted and can forward anything.

### `allowProjectServices`

Default `false`. When `true`, the `services:` declared in a project's `.ccpod.yml` are started as sidecars. Otherwise they are ignored with a warning. With `network.policy: restricted`, only those start whose names are in `network.allow`, because a [sidecar has unrestricted network access](../../features/sidecars/#with-a-restricted-network). Even when enabled, project service volumes and ports are sanitized (named volumes only, loopback ports only) unless `allowProjectHostMounts` is also set. Named volumes whose names start with `ccpod-` are rejected, so a project cannot mount ccpod's plugin volumes. See [Untrusted repos](../../guides/untrusted-repos/).

### `allowProjectClaudeArgs`

Default `false`. A project's `claudeArgs` may then contain only `--model`, `--effort`, `--fallback-model` and `--verbose`; other flags are ignored with a warning, and the profile's own `claudeArgs` always apply, also with `merge: override`. When `true`, a project may pass any flag to `claude`. That includes turning off permission prompts, and `--settings`, which can redirect API traffic together with your key. Turn it on only for repos you trust, or put the flags in the profile.

### `allowProjectInit`

Default `false`. When `true`, the `init:` commands in a project's `.ccpod.yml` run inside the container. Otherwise they are ignored with a warning. Profile `init:` commands always run.

### `allowProjectHostMounts`

Default `false`. When `true`, project sidecar services may bind-mount host paths. Otherwise only named volumes are allowed. Only matters when `allowProjectServices` is also `true`.

### `description`

Optional free-text label shown in `ccpod profile list`. It has no effect on the container.

### `claudeArgs`

A list of extra CLI flags passed verbatim to the `claude` command on every run. They come before the `claudeArgs` of the project config, which are limited unless [`allowProjectClaudeArgs`](#allowprojectclaudeargs) is on.

```yaml
claudeArgs:
  - "--dangerously-skip-permissions"
```

### `init`

A list of shell commands run inside the container as the `node` user in `/workspace` after config is seeded and before Claude starts. Commands execute with `set -e` (exit on error).

```yaml
init:
  - npm install
  - git config --global pull.rebase true
```

Merge behaviour: in `deep` mode (default) profile commands run first, project commands appended. In `override` mode, project commands replace profile commands entirely. Both need `allowProjectInit: true`; without it the profile's commands always run. When `isolation: true`, project `init` is ignored.

### `isolation`

Default `false`. When `true`, the profile ignores **all** project-level config for this run:

- `.ccpod.yml` settings (network, claudeArgs, services, env, ports, merge strategy)
- Project `CLAUDE.md`
- Project `.claude/` (settings, hooks, skills): Claude Code is started with `--setting-sources user`
- Project `.mcp.json` (MCP port auto-detection)

It also turns off `git.worktree` unless you set that explicitly.

The profile config is used as-is. Useful for security-sensitive profiles where you want a guaranteed, unmodifiable environment regardless of the repo being run.

```yaml
isolation: true
```

> **Note:** `isolation` does not prevent profile selection — a project's `.ccpod.yml` can still specify `profile: my-isolated-profile` to opt into it (ccpod asks you to approve a project's profile choice the first time, and remembers it; `--profile` skips the prompt). CLI flags (`--no-state`, `--env`, `--rebuild`) continue to work.

### `permissions`

Default: none (no preset injected). Sets a Claude Code `permissions.allow` preset as the lowest-priority layer — your profile's `settings.json` always overrides it, and so do the project's settings once Claude Code trusts the folder.

| Preset | Effect |
|--------|--------|
| `conservative` | Auto-allow `Edit` and `Write` — file edits skip prompts, `Bash` still prompts |
| `moderate` | Auto-allow `Bash`, `Edit`, `Write` — no prompts for typical dev work |
| `permissive` | Sets `defaultMode: bypassPermissions` — skips all prompts, including Claude's confirmation of the mode itself (Docker is the trust boundary) |

```yaml
permissions: moderate
```

`Read`, `Glob`, and `Grep` require no permission in Claude Code and are always free — no need to list them. `permissive` uses Claude Code's `bypassPermissions` mode rather than listing individual tools, so it covers all current and future tools automatically.

The preset is injected as the lowest-priority layer. If your profile's `settings.json` already sets `permissions.allow`, those entries are unioned with the preset (deduplicated). Explicit entries always survive.

:::note
Without a preset, Claude Code uses its own defaults — which means permission prompts for most tool calls. Set `moderate` to eliminate prompt fatigue during typical development sessions inside a container.
:::

### `services`

Sidecar containers (Postgres, Redis, queues, anything with a Docker image). Reachable from the Claude container by service name on a shared network. Optional `dependsOn` lists other declared services to start first; dependencies are validated for missing names and cycles before Docker changes. Optional `ready.timeoutSeconds` (1–3600, default 60) bounds create/start and waits for a configured image healthcheck to report `healthy`. The image must define a healthcheck when `ready` is set; without `ready`, ccpod does not wait for health. Service names must match `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`. Project-declared services (when allowed by `allowProjectServices`) cannot mount named volumes whose names start with `ccpod-`, because that prefix is reserved for ccpod's own volumes. See [Sidecar Services](../../features/sidecars/).

## Validate it

```sh
ccpod config validate
ccpod config show              # print resolved merged config
```
