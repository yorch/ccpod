---
title: ccpod Internals Reference
description: Deep-dive reference — dependencies, type definitions, entrypoint assembly, startup sequence, config merging, runtime sockets, image tags, and testing.
---

Implementation details for contributors and advanced users.

## Dependencies

| Package | Purpose |
|---|---|
| `citty` | CLI framework (lightweight, Bun-native) |
| `zod` | Schema validation for config files |
| `yaml` | YAML parse/serialize |
| `deepmerge` | Deep-merge for `settings.json` |
| `@inquirer/prompts` | Interactive wizard prompts |
| `simple-git` | Git operations for profile sync |
| `chalk` | Terminal output colouring |

Docker operations use the `docker` CLI via `Bun.spawn` — no Docker SDK dependency. Captured commands support optional kill-and-reap timeouts. Resolved env for `run`/`create` is transported with a private temporary env-file, never in the Docker client's environment or argv, then cleaned up after the child completes; values containing line breaks (which the line-based file format cannot carry) fall back to a bare `-e KEY` read from the Docker client's environment. Because that puts the value in the Docker CLI's own environment, `assertSafeInlineEnv` (`src/runtime/env-file.ts`) refuses such values for any key that could steer the CLI itself (`HOME`, `PATH`, `TMPDIR`, `XDG_*`, `SSH_*`, `GIT_*`, `SSL_*`, `CURL_*`, `LD_*`, `DYLD_*`, `DOCKER_*`, `CCPOD_*`, `*_PROXY`, Go toolchain vars) or that would replace a different value already in that environment. This also covers sidecar env. Directories are PID-tagged and dead-owner leftovers from SIGKILL are swept on the next start.

## Core types

Most shared types live in `src/types/index.ts`. The `ContainerSpec` type is the exception — it is declared in `src/container/builder.ts` next to its builder.

```typescript
export type SyncStrategy = 'always' | 'daily' | 'pin';
export type PermissionsPreset = 'conservative' | 'moderate' | 'permissive';

type MergeStrategy = 'deep' | 'override';
type StateMode = 'ephemeral' | 'persistent';
type NetworkPolicy = 'full' | 'restricted';
type NetworkFilter = 'address' | 'hostname';
type AuthType = 'api-key' | 'oauth' | 'oauth-token' | 'proxy';
type ClaudeMdMerge = 'append' | 'override';

interface PortsConfig {
  autoDetectMcp: boolean;
  list: string[];
}

interface PortMapping {
  host: number;
  container: number;
}

export interface ServiceConfig {
  image: string;
  env?: Record<string, string>;
  volumes?: string[];
  ports?: string[];
}

export interface ProfileConfig {
  name: string;
  description?: string;
  claudeArgs: string[];
  config: {
    source: 'local' | 'git';
    path?: string;
    repo?: string;
    sync?: SyncStrategy;
    ref?: string;
    shared: boolean;            // read ccpod-shared.yml
    allowSharedSetup: boolean;
  };
  image: {
    use: string;
    dockerfile?: string;
  };
  init: string[];
  auth: {
    type: AuthType;
    keyEnv?: string;
    keyFile?: string;
    tokenEnv?: string;
    tokenFile?: string;
  };
  permissions?: PermissionsPreset;
  pluginIsolation: 'per-profile' | 'per-project';
  plugins: string[];
  state: StateMode;
  ssh: {
    agentForward: boolean;
    mountSshDir: boolean;
  };
  git: {
    identity: boolean;
    worktree?: boolean;         // default: !isolation
  };
  isolation: boolean;
  network: {
    filter: NetworkFilter;
    policy: NetworkPolicy;
    allow: string[];
  };
  ports: PortsConfig;
  resources: { cpus?: number; memory?: string; pids: number | 'unlimited' };
  security: { privileges: 'docker' | 'minimal' };
  services: Record<string, ServiceConfig>;
  env: string[];
  allowProjectHostMounts: boolean;
  allowProjectEnvForward: string[];
  allowProjectClaudeArgs: boolean;
  allowProjectInit: boolean;
  allowProjectServices: boolean;
}

export interface ProjectConfig {
  profile?: string;
  merge?: MergeStrategy;
  claudeArgs?: string[];
  init?: string[];
  config?: {
    claudeMd?: ClaudeMdMerge;
  };
  network?: Partial<ProfileConfig['network']>;
  ports?: Partial<PortsConfig>;
  services?: Record<string, ServiceConfig>;
  env?: string[];
}

// Fully resolved config after all layers merged
export interface ResolvedConfig {
  profileName: string;
  image: string;
  dockerfile?: string;
  auth: ProfileConfig['auth'];
  autoDetectMcp: boolean;
  state: StateMode;
  ssh: ProfileConfig['ssh'];
  network: ProfileConfig['network'];
  resources?: ProfileConfig['resources'];
  security?: ProfileConfig['security'];
  ports: PortMapping[];
  services: Record<string, ServiceConfig>;
  env: Record<string, string>;
  git?: { binds: string[]; env: string[] };
  init: string[];
  pluginIsolation: 'per-profile' | 'per-project';
  plugins: string[];
  mergedConfigDir: string;
  claudeArgs: string[];
}
```

`ContainerSpec` is consumed by `src/container/runner.ts` and by `buildContainerSpec` callers in `src/cli/commands/`.

## ~/.claude assembly

Four mount points feed `~/.claude/` inside the container. `docker/entrypoint.sh` assembles the final directory at startup:

```
Host mounts                     Inside container         ~/.claude/ result
─────────────────               ─────────────────        ─────────────────────
${TMPDIR}/ccpod-u<uid>/ccpod-<hash>/ ──ro──►   /ccpod/config/      ──►  settings.json (copied)
  settings.json                                          CLAUDE.md     (copied)
  CLAUDE.md                                              skills/       (copied)
  hooks/                                                 hooks/        (copied)
  skills/                                                extensions/   (copied)
  extensions/                                            …             (copied)

~/.ccpod/credentials/<p>/  ──rw──►   /ccpod/private/credentials/ ──►  *.json auth files
                                                          (overlays config)

ccpod-plugins-<p>.<hash> (v) ► /ccpod/plugins/     ──►  plugins/  ← symlink
~/.ccpod/state/<p>/ (bind rw)► /ccpod/state/       ──►  projects/ ← symlink
                                                          todos/    ← symlink
                                                          statsig/  ← symlink
$PWD                 ──rw──►   /workspace/
```

`docker/entrypoint.sh` (full source: [`docker/entrypoint.sh`](https://github.com/yorch/ccpod/blob/main/docker/entrypoint.sh)) runs as root for setup, then drops to the `node` user with `gosu`. In order:

0. **Private directory.** `/ccpod/private` is made root-only (mode `0700`) before anything runs as `node`. The saved logins are mounted below it. On Linux they belong to the uid that `node` gets, so their own mode would not keep it out.
   **Root `PATH` and `gosu`.** Root-side commands run with a fixed, root-owned `PATH`; `gosu` is resolved once under it. The image/profile `PATH` (`USER_PATH`) is only given to the `node` user, so nothing `node` can write is ever executed as root.
1. **Host uid remap (Linux).** If `CCPOD_HOST_UID`/`CCPOD_HOST_GID` are set (ccpod sets them on native Linux), `node` is remapped to the host user's ids so bind-mounted dirs keep your ownership.
2. **Seed config.** `/ccpod/config` (read-only) is copied into `~/.claude`.
3. **Restore auth files** (`.credentials.json`, `.claude.json`) from `/ccpod/private/credentials`, as far as this project may see them (see below) — skipped in proxy mode, where `~/.claude.json` is instead marked as onboarded with the sentinel key approved, because nothing is kept between runs. With `auth.viaProxy` (`CCPOD_PROXY_SAVE=1`) the files are restored and saved, but without the Claude login, `primaryApiKey` and `customApiKeyResponses`. With `auth.type: oauth-token` (`CCPOD_TOKEN_AUTH=1`) onboarding is skipped too, and the `claudeAiOauth` section (an old login) is neither restored nor saved. Symlinked or non-regular sources are refused, and symlinked destinations are replaced rather than followed. ccpod never copies these two files into `/ccpod/config` from a profile or project config dir (including `config.path: ~/.claude`); a warning is printed instead.
4. **Plugins and state.** `~/.claude/plugins` and `projects/`, `todos/`, `statsig/`, `file-history/`, `plans/`, `tasks/`, `history.jsonl` become symlinks into `/ccpod/plugins` and `/ccpod/state`. Claude appends to `history.jsonl` through the link and skips its own pruning of old prompts for a link; if a session replaced the link by a file, new lines in it are added to the state at exit.
5. **Ownership.** `chown -R node:node` on the Claude dir, `$HOME`, `/ccpod/plugins` and `/ccpod/state`. The mounted logins are not chowned.
   **Held back settings** (restricted network only, and only if step 6 or 7 has something to do). Both run before the firewall, and Claude applies the `env` of its config to everything it starts, so `PATH` or `GIT_SSH_COMMAND` in a synced `settings.json` would run code with an open network. Until the firewall is up, `settings.json` has only `enabledPlugins`, `.claude.json` only the login, preferences and installation keys (`SETTINGS_KEYS`, `STATE_KEYS`), and other top-level dotfiles and `*.json` files of the config are absent (Claude reads `.config.json` in place of `.claude.json`). Skills and installed plugins stay, but can bring hooks and MCP servers, so the commands run with `CLAUDE_CODE_SAFE_MODE=1`, which keeps a `claude -p` in `init` from loading them, or the project's. Between steps 8 and 9 the rest is added to what the commands and installs made of the files. If that fails, for example because a command left invalid JSON, the container does not start.
6. **Init commands.** If `/ccpod/config/post-init.sh` exists (generated only from trust-gated `init:` commands) it runs as `node` in `/workspace`, with its output on stderr. A failing command stops the start with a message and its exit code.
7. **Delta plugin install** from `CCPOD_PLUGINS_TO_INSTALL`, skipping plugins listed in `installed_plugins.json`. Failures are printed and do not stop the start.
8. **Network restriction** (`CCPOD_NETWORK_POLICY=restricted`, needs `NET_ADMIN`, applied after steps 6–7; `no-new-privileges` is on under this policy even with `security.privileges: docker`, so setuid binaries cannot undo the firewall boundary). Fails closed: loopback/established/default-deny rules for IPv4 and (when the kernel has IPv6) `ip6tables`; DNS only to the `/etc/resolv.conf` nameservers; declared hosts resolved to IPv4 and IPv6 addresses, with a warning for those that do not resolve; in proxy mode, only the auth proxy's single port on the host gateway (parsed from `ANTHROPIC_BASE_URL`). With `CCPOD_NETWORK_FILTER=hostname`, the hosts that the egress proxy refused are printed to stderr when the command ends.
   With `CCPOD_NETWORK_FILTER=hostname`, the hosts come in `CCPOD_ALLOWED_HOSTNAMES` (`CCPOD_ALLOWED_HOSTS` has only the allowed sidecars, which are added to `/etc/hosts`). The script starts `/usr/local/lib/ccpod/egress-proxy.mjs` with Node.js and a clean environment under a uid of its own, on the port in `HTTP_PROXY`. Only that uid and root get DNS and only that uid gets outbound TCP (iptables `owner` match). Docker's embedded resolver, `127.0.0.11`, is blocked by address for `node`, because it is on loopback and its port is rewritten in the `nat` table. The script waits until the proxy listens, and aborts if it does not. The image label `ccpod.network-filters` tells the CLI that an image supports this; without it `ccpod run` and `ccpod shell` stop.
9. **Launch.** Shell mode (`CCPOD_SHELL_MODE=1`) with a TTY runs the command in the foreground so bash gets TTY job control, then saves the auth files like normal mode. Normal mode runs the command as a background job in its own process group, with SIGINT reset to its default (`sh` makes background jobs ignore it). A stop request (SIGTERM) is forwarded to the command, a Ctrl-C (SIGINT) to its whole group. It then saves the auth files before exiting with the command's status. The entrypoint waits for Claude to exit before copying credentials back and keeps stdin attached. The session's files are read as `node`, so a link in their place cannot make root read the saved ones. Changes are merged into the saved files key by key under a file lock, so sessions that overlap keep each other's changes.

**Privileges.** With `security.privileges: minimal` (the default) the container gets `--cap-drop ALL`, `--security-opt no-new-privileges` and these capabilities (`src/container/privileges.ts`). Only root's part of the entrypoint uses them; `node` has none, and its bounding set holds nothing more:

| Capability | Needed for |
|---|---|
| `CHOWN` | Giving the home directory, plugins, state, SSH relay socket and saved logins their owner |
| `DAC_OVERRIDE` | Reading and writing the host user's `0700` directories and `0600` files (logins, state, `known_hosts`) |
| `SETUID`, `SETGID` | `gosu`, and the egress proxy's own uid |
| `KILL` | Passing a stop request or Ctrl-C on to the session, which has another uid |
| `NET_BIND_SERVICE` | Not used by the entrypoint. The kernel does not start a program that has a file capability outside the bounding set, and this is the common one (`setcap` on `node`, `caddy`) |
| `NET_ADMIN`, `NET_RAW` | `network.policy: restricted` only: iptables, the second for `iptables-legacy` |

Entrypoints back to ccpod 0.8 work with this set too. `docker exec` sessions inherit it.

**Credential persistence:** two auth files survive container removal via the bind-mounted credentials dir:

| File | Location inside container | Contains |
|---|---|---|
| `.credentials.json` | `$CLAUDE_CONFIG_DIR/.credentials.json` | OAuth access/refresh tokens |
| `.claude.json` | `$HOME/.claude.json` (ignores `CLAUDE_CONFIG_DIR`) | Account metadata, folder-trust decisions, migration flags |

They are saved only when the session changed them, with the owner of the credentials directory and mode `0600`. `.credentials.json` is merged with the host's current copy, and a Claude login with an earlier `expiresAt` than the host's is not written, so a container that has been open for long cannot undo a newer login. 

The projects of a profile share the login, not the rest:

| In `~/.ccpod/credentials/<profile>/` | Holds | Written by |
|---|---|---|
| `.credentials.json` | The Claude login (`claudeAiOauth`, `organizationUuid`) | Every project |
| `.claude.json` | Account (`oauthAccount`, `primaryApiKey`, `userID`), onboarding, approved API keys (`customApiKeyResponses`), `theme`, `editorMode`, `preferredNotifChannel`, `verbose`, `autoCompactEnabled` | Every project |
| `.claude.json`, `ccpodProjects.<projectHash>` | Folder trust, allowed tools and local MCP servers. Every project is `/workspace` in its container, so ccpod keeps Claude's `projects` section apart. | That project |
| `.claude.<projectHash>.json` | Every other change to `.claude.json`, such as user-scope MCP servers or `env` | That project |
| `.credentials.<projectHash>.json` | Every other change to `.credentials.json`, such as MCP server logins | That project |

Other keys in the two common files, from ccpod before 0.11 or added by you, are a baseline: every project sees them and no session changes them. The project files hold the differences from it, one server or login at a time, with `null` for what the project removed. They are plain JSON; older ccpod versions ignore them. A saved file that is not valid JSON is ignored with a warning, and kept as `<name>.invalid` when a new one is written.

An image says with `private` in its label `ccpod.credentials` that its entrypoint does this. Without the label ccpod warns and mounts the directory at `/ccpod/credentials`, where older entrypoints look for it; code in the container can then read and change all of it. The current entrypoint accepts that path too, for older ccpod versions. An image without `jq` cannot separate the projects, and says so at start.

**API key behind the proxy** (`auth.viaProxy`): the proxy described below, with your API key instead of a login. The credentials directory is mounted if the image label contains `proxy-save`, with `/dev/null` over the key file. See [Auth Proxy Design](../auth-proxy-design/#api-keys-authviaproxy).

**Proxy auth mode** (`auth.type: proxy`): when a profile uses proxy auth, the credential bind mount and copy-in/copy-out are skipped entirely. Instead, `ccpod run` starts a local HTTP proxy (`src/auth/proxy.ts`) before the container. The container receives `ANTHROPIC_BASE_URL` (pointing at the proxy via `host.docker.internal`) and a format-valid sentinel `ANTHROPIC_API_KEY` (`sk-ant-api03-ccpod-proxy-...`). Claude runs in API-key mode — no `.credentials.json`, no refresh token, no OAuth refresh flow inside the container. The proxy strips the sentinel `x-api-key` header, adds `Authorization: Bearer <real-oauth-access-token>`, and forwards to `api.anthropic.com`. The proxy holds the only OAuth session (read from the host Keychain or `~/.claude/.credentials.json`), refreshes the access token with a single-flight lock (proactively before expiry and on-demand on 401), and writes refreshed tokens back to the host store. This eliminates the refresh-token rotation race that occurs when multiple containers or a container + native `claude` share the same OAuth login.

## Config merging pipeline

```
load_profile_config(name)
  → detect source (local | git)
  → git: sync_if_needed(strategy) → read files
  → local: read files directly
  → parse profile.yml (Zod validation; a leading `~` in config.path is expanded to $HOME, a relative path is anchored to the profile directory)

load_project_config($PWD)
  → find .ccpod.yml walking up from $PWD
  → parse (Zod validation)
  → determine merge strategy (default: deep)

merge(profile_assets, project_overrides, strategy):
  CLAUDE.md      → profile only, or nothing with claudeMd: override and a project file
                   // Claude Code reads the project's from /workspace
  .claude/       → profile only  // Claude Code reads the project's from /workspace

write_merged_config(result) → ${TMPDIR}/ccpod-u<uid>/ccpod-<sha256(content)>/
  // deterministic path: same content = same dir = skip re-write
```

### Git profile checkout ownership

`syncGitConfig` verifies every existing cached config directory before reuse, even when the sync policy is `daily` or `pin`: the path cannot be a symlink, must resolve to the Git worktree root, must have the configured `origin` (a trailing `/` and scheme/host casing are treated as spelling; a `.git` suffix, scp-style, and `ssh://` forms are not, since they can name different repositories), and must have no tracked modifications. Untracked files are ignored when reusing a checkout, but a reset is refused when an untracked file, directory, or ignored path would collide with the incoming revision. It verifies again after fetch and immediately before `reset --hard FETCH_HEAD`. Unsafe checkouts fail closed without reset or use. A failed remote fetch may use the previously verified clean checkout; partial initial clones are made in a temporary directory and renamed into place.

### Shared profile fields (`ccpod-shared.yml`)

`src/config/shared.ts:applySharedConfig` reads the file from the root of the config source (through `readProjectFileIfExists`, so a symlink cannot leave it) and returns the profile with the shared fields added, plus a report of what was added and ignored. `run`, `shell` and `exec` call it right after `syncGitConfig` and before `mergeConfigs`; `config show`, `config validate`, `doctor` and `profile update` use the same function on what was last synced. Everything after it, `isolation` and the project merge included, treats the shared fields as the profile's own. Other commands use only fields that cannot be shared, or Docker labels, and read `profile.yml` alone.

Who can push to the repo is trusted to run code in the container (hooks in `settings.json` do) but not with the host, host variables or the network policy:

- Only `plugins`, `services`, `init`, `claudeArgs` and `permissions` exist in the schema. It is an allow-list: a new profile field is not shared until someone adds it.
- `services` go through the sanitizer for project services, without an opt-out. Named volumes get the prefix `ccpod-shared-<profile>.`, because a plain name could be the data of any other container on the machine; `ccpod prune` does not remove them. A service in `profile.yml` replaces a shared one of that name as a whole.
- Under `network.policy: restricted`, a shared service is dropped unless `network.allow` lists it. The same goes for project services. Blocking the way to it is not enough: the firewall answers inbound connections, so an unfiltered sidecar could connect to a hook in the Claude container and carry data out. For the same reason `startSidecars` first removes the project's sidecars of this profile that are up but not allowed (any more), also when nothing else is to be started and before a reattach. It holds the sidecar lock then, and a Docker error stops the start. The `ccpod.spec` label says who declared a sidecar (`own`: profile.yml, `repo`: a project or shared file). A `repo` one, or one without that note from ccpod before 0.12, that runs in place of the profile's own service with another configuration is replaced. The profile's own is kept when its configuration changes, as with a full network. Other sessions of the project lose these sidecars too.
- A name that differs from another service's only in upper and lower case is an error, also in `profile.yml` and `.ccpod.yml`: Docker's DNS ignores case.
- Under the same policy, `init` and `plugins` need `config.allowSharedSetup`. Both run before the filter. The entrypoint keeps the synced `settings.json` out of force until the filter is up, but shared `init` commands are code themselves, and a shared plugin decides what gets downloaded with an open network.
- `claudeArgs` pass the allow-list for projects. `settings.json` can do most of what the other flags do, but not all: `--setting-sources` would undo `isolation`.
- `permissions: permissive` is accepted, because `settings.json` can set `defaultMode: bypassPermissions` itself.

The file is not copied into the container.

### Env forwarding (`resolveEnvForwarding`)

`src/auth/resolver.ts:resolveEnvForwarding` collapses `profile.env`, `projectConfig.env`, and CLI `--env` overrides into a single `Record<string, string>`. The runtime transports that map through a private temporary env-file and removes it after the Docker command exits; values carrying line breaks use a bare `-e KEY` with the value in the Docker client's own environment instead, because the env-file format is line-based. Each entry has one of three forms:

- `KEY` — forward `process.env.KEY` (entry skipped if unset on host)
- `KEY=value` — literal value
- `KEY=...${VAR}...` / `KEY=...${VAR:-default}...` — interpolate host vars into the value

Interpolation is governed by `INTERPOLATION_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g`. Missing host vars without `:-default` resolve to empty string and warn once per unique name. Interpolation runs on `env` values only — other config string fields are taken verbatim by design (limits attack surface from project-controlled `.ccpod.yml`).

**Project entries cannot interpolate.** Because a repo's `.ccpod.yml` is untrusted input, `${VAR}` in a project-sourced entry throws an error rather than reading from `process.env`. Profile- and CLI-sourced entries retain full interpolation. `KEY=literal` works everywhere. Bare `KEY` forwarding works in profile and CLI entries; in project entries it is ignored with a warning unless the profile lists the name in `allowProjectEnvForward` (forwarding a host value by name is the same exfiltration path as `${VAR}`).

**Project entries cannot set redirect/injection/TLS keys.** Project-sourced entries whose key (matched case-insensitively) is on `PROJECT_ENV_DENYLIST` are ignored with a warning. The list groups into: Anthropic credential/endpoint (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL` / `ANTHROPIC_BEDROCK_BASE_URL` / `ANTHROPIC_VERTEX_BASE_URL`), proxy (`HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NO_PROXY`), code injection (`NODE_OPTIONS` / `BUN_OPTIONS`), binary/library hijack (`PATH`, `HOME`, `SHELL`, `BASH_ENV`, `ENV`, `IFS`, `CLAUDE_CONFIG_DIR`, and every `LD_*` / `DYLD_*` key), and TLS trust (`NODE_EXTRA_CA_CERTS`, `NODE_TLS_REJECT_UNAUTHORIZED`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`). Otherwise a repo could redirect API traffic to exfiltrate the profile's resolved credential, inject code into the credential-bearing Node process, or disable TLS verification. Variables that configure Claude or the programs it starts are blocked by family (`CLAUDE_*`, `ANTHROPIC_*`, `GIT_*`, `BUN_*` and `XDG_*`, plus Bedrock endpoints and credential files, telemetry exporters, `NPM_CONFIG_*`, `PIP_*`, `UV_*`, `PYTHONPATH`, `PROMPT_COMMAND`, `EDITOR` and similar), because Claude gains new ones: `CLAUDE_CODE_PLUGIN_DIRS`, for example, loads a plugin from the repo. Exempt are model names, `CLAUDE_CODE_EFFORT_LEVEL`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS` and the git author/committer identity, and, in these families only, bare names the profile lists in `allowProjectEnvForward`. Profile and CLI entries are trusted and may set them.

**Project entries cannot set `CCPOD_*` or `DOCKER_*` keys.** Project-sourced entries whose key starts (case-insensitively) with `CCPOD_` or `DOCKER_` are ignored with a warning. `CCPOD_*` could override ccpod's own control vars (e.g. `CCPOD_NETWORK_POLICY=full` to bypass the profile's restricted network), and `DOCKER_*` (e.g. `DOCKER_HOST=tcp://attacker:2375`) could redirect the docker CLI itself to an attacker-controlled daemon. `builder.ts` additionally strips `CCPOD_*` and `DOCKER_*` from `secretEnv` as defense-in-depth, so even a profile-sourced value cannot reach the container as a `-e` flag that would override ccpod's constructed control vars.

Source precedence: profile → project → CLI override (later wins).

### Project config trust boundary

A repo's `.ccpod.yml` ships with the codebase being run inside the sandbox, so it is treated as untrusted by default. The config walk (`findProjectConfig` in `src/config/loader.ts`) searches upward from the current directory but stops at the user's home directory — a `.ccpod.yml` found above `$HOME` (e.g. at `/` on macOS) is not loaded, preventing a stray parent config from overriding profile settings for every child project. `mergeConfigs` enforces:

- `services` from project are ignored entirely unless the profile sets `allowProjectServices: true`. A cloned repo could otherwise start arbitrary container images on the same bridge network as the credential-bearing main container. When opted in, the volume and port sanitization below still applies (unless `allowProjectHostMounts` is also set).
- `services[].volumes` from project must be named volumes (`<name>:<path>[:opts]`). Host-path mounts (`/foo`, `./foo`, `~/foo`) are rejected. Volume names starting with `ccpod-` (case-insensitive) are rejected too, since that prefix is reserved for ccpod's own volumes such as plugin installs.
- `services[].ports` from project may bind only to the explicit loopback hosts `127.0.0.1` or `[::1]`; `localhost` is rejected. A two-part `host:container` entry is auto-rewritten to `127.0.0.1:host:container`. Ports (in both forms) must be numeric 1–65535 or an ascending `N-M` range, with an optional `/tcp`, `/udp` or `/sctp` suffix on the container side. A bare port (no host) and entries with more than three colon-separated parts are rejected. Bracketed IPv6 is parsed explicitly so `[::1]:host:container` loopback is accepted and every `::`-expanding wildcard (`[::]`, `[0::]`, `[::0:0]`, `[0:0:0:0:0:0:0:0]`, …) is rejected with an "all IPv6 interfaces" error.
- Service names (profile and project) must match `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`, enforced by the config schema.
- top-level `ports.list` (main container) and auto-detected `.mcp.json` ports from project are published on `127.0.0.1` only. `parsePorts` tags project-sourced mappings with `hostIp: '127.0.0.1'`, which the runner renders as `-p 127.0.0.1:<host>:<container>`; profile-sourced ports carry no `hostIp` and keep Docker's default `0.0.0.0` bind.
- `env` from project may not use `${VAR}` interpolation (see above) or set a `PROJECT_ENV_DENYLIST` key (see above). `CCPOD_*` and `DOCKER_*` prefix keys are also blocked (see above).
- `network:` (`policy` / `allow` / `filter`) is profile-owned. Project `network` keys are ignored with a warning regardless of `merge` strategy, so a repo cannot downgrade a `restricted` profile to `full` or extend its allow-list.
- `security:` and `resources:` are profile-owned in the same way.
- `init:` from project is dropped (with a one-line `console.warn`).
- The project's `.claude/` is never copied into `/ccpod/config`. Claude Code applies user-level settings (`env`, hooks) before it asks whether to trust the folder, so promoting them would let a repo redirect API traffic without a prompt. Claude Code reads the project's `.claude/` itself from `/workspace`, after its own folder-trust prompt. `claude -p` never asks, so headless runs apply project settings at once unless the profile sets `isolation: true`, which adds `--setting-sources user`.
- Project `CLAUDE.md` is read only when it is a regular file, or a symlink whose realpath is a regular file inside the project directory. Escaping symlinks, broken symlinks and non-regular files are ignored with a warning. The same check applies to `CLAUDE.md` and `settings.json` of a git-sourced profile, against its checkout. `.mcp.json` and `.ccpod.yml` symlinks are still rejected. `post-init.sh` is never copied from any config directory — it is generated only from trust-gated `init` commands.
- `profile:` in `.ccpod.yml` needs one-time interactive approval per (project, profile), remembered in `~/.ccpod/trusted-projects.json` (0600). Non-interactive runs fail unless already approved; `--profile` skips the prompt.
- A profile's relative `image.dockerfile` resolves against the profile directory, never the project.

To opt out, the profile may set `allowProjectHostMounts: true` (for sidecar volumes/ports), `allowProjectClaudeArgs: true` (for any `claude` flag; without it only `--model`, `--effort`, `--fallback-model` and `--verbose`), `allowProjectInit: true` (for init commands), `allowProjectServices: true` (for project-declared sidecar services), or list host variable names in `allowProjectEnvForward: [NAME, ...]` (bare `NAME` forwarding from project env). The booleans default to `false`; the list defaults to empty. There is no opt-out for the network or main-container port controls — they are always profile-owned.

### Git worktrees, submodules and identity

`src/container/git-mount.ts` handles a project whose `.git` is a file. The file is untrusted, so its target is mounted only when the target points back:

- Linked worktree: the resolved git directory is `<common>/worktrees/<name>`, its `gitdir` file names exactly this project's `.git`, its `commondir` resolves to `<common>`, and `<common>` is named `.git`, `.bare` or `*.git`.
- Submodule: the resolved git directory is under a `.git/modules/`, and its `core.worktree` resolves to the project.
- Both: compared by real path, link files are regular files, everything belongs to the current user (the project's owner when running as root), the directory looks like a repository and does not contain the home directory.

A check followed by a mount can race: a process that can rename the repository directory between the two (another running session with a parent directory mounted) could swap it. The same holds for the project directory itself.

The repository is mounted below `/ccpod/git`, at its host position relative to the project. ccpod mounts its own copies of `.git` and `<gitdir>/gitdir` over the originals, holding container paths, so git sees a consistent worktree and the host's files are never rewritten. `<common>/worktrees` is mounted read-only with this worktree's directory writable on top. The entrypoint (`CCPOD_GIT_DIR`, `CCPOD_GIT_PROJECT`) adds symlinks so that relative paths between repository, project and submodules resolve.

The identity (`src/container/git-config.ts`) travels as `CCPOD_GIT_USER_NAME` and `CCPOD_GIT_USER_EMAIL`; the entrypoint writes it to `/etc/gitconfig` unless the image sets one. There it also sets `gc.worktreePruneExpire=never`: the host's other worktrees look deleted from inside, and `git gc` would drop them. An explicit `git worktree prune` in an ordinary checkout still does.

### Updater integrity

`ccpod update` requires each release to publish a `SHASUMS256.txt` asset alongside the binaries. The updater fetches `SHASUMS256.txt` and the platform asset in parallel, then streams the response body through `createHash('sha256')` into a write pipeline (`node:stream/promises#pipeline`). The hash is computed as bytes arrive, so the 50–80 MB binary is never buffered twice in memory; it is compared to the entry for the platform asset before the temp file is moved into place. A missing `SHASUMS256.txt`, a missing entry, or a mismatch all refuse the install with a clear error and leave nothing on disk.

The updater stages under the destination directory's parent, streams and hashes the download, applies executable permissions, and atomically renames the verified file into place; any failure removes the staging directory without replacing the existing binary. The `install.sh` bootstrap performs the same verification: after downloading the binary it fetches `SHASUMS256.txt`, computes the digest with `sha256sum` (or `shasum -a 256`), and aborts on mismatch. It only warns-and-proceeds when the release definitively has no checksum asset (HTTP 404 — a release predating it). A mismatch, any other download error, a missing entry, or a missing sha256 tool aborts the install; set `CCPOD_INSTALL_SKIP_VERIFY=1` to override the latter group explicitly.

### Release pipeline

Releases are Changeset-driven and PR-gated. Merging PRs with `.changeset/*.md` files to `main` makes `release.yml` open or update a `chore: version packages` PR (version bump, `CHANGELOG.md`, lockfile). Merging that PR is the approval: the workflow re-runs `bun run verify`, cross-compiles the four platform binaries, writes `SHASUMS256.txt`, signs a build-provenance attestation for each binary (`gh attestation verify <binary> --repo yorch/ccpod`), creates the `vX.Y.Z` tag and GitHub release on the exact commit, then calls `docker.yml` to push the versioned GHCR image (a `GITHUB_TOKEN`-created tag would not trigger a tag-push workflow). The publish step only runs for commits from a merged `changeset-release/*` PR and refuses to replace the assets of an existing release. Nobody bumps `package.json` or pushes tags by hand.

### Garbage collection (`ccpod prune`)

Over time, stopped containers, orphaned networks, and the volumes, state and logins of deleted projects accumulate. `ccpod prune` cleans them up:

- **Stopped containers** — any ccpod-labeled container that is not `running`, `paused`, or `restarting` is removed. Use `--profile` to restrict to one profile.
- **Orphaned networks** — `ccpod-net-*` networks with no attached endpoints are removed.
- **Unreferenced plugin volumes** — plugins volumes that no container references are removed if their profile no longer exists on disk, or if the project path in their `ccpod.workdir` label no longer exists (its parent must be readable and not empty, as for state dirs). A per-project volume without that label is kept, and so is a shared volume of a profile that has moved to `per-project`: it may hold plugins installed by hand, so prune only names it. `--profile` narrows the list and changes none of these rules. Volume removal prompts for confirmation unless `--force` is given.
- **Orphaned per-project state dirs** — `~/.ccpod/state/<profile>/<projectHash>/` directories whose `.ccpod-project` marker names a project path that no longer exists are removed (container existence is not evidence; dirs without a marker are never auto-deleted). A path whose parent is missing or empty may be on a drive that is not mounted: prune keeps what belongs to it, everywhere, and names it (`projectStatus` in `src/profile/manager.ts`). Only applies to `stateIsolation: per-project` profiles. State dir removal prompts for confirmation unless `--force` is given.
- **Saved logins of deleted projects** — `.claude.<projectHash>.json` and `.credentials.<projectHash>.json` (and their `.invalid` copies) in `~/.ccpod/credentials/<profile>/`, and the project's `ccpodProjects` entry in the common `.claude.json` there. `ccpod run`, `shell` and `exec` record the project's path in `~/.ccpod/projects/<profile>/<projectHash>`, not in the credentials directory, which containers of older images can write to; a record whose content does not hash to its name is not believed. The rules are those of state dirs: the project must be gone, no container may belong to it, and what has no record is only counted. Sessions rewrite `.claude.json` when they end, under a `flock` that the host cannot take everywhere (macOS), so the entry is removed only while the profile has no container at all. Otherwise it stays, with the record, for a later prune. Symlinks are neither followed nor removed.

`--dry-run` lists what would be removed without executing any `docker rm`/`network rm`/`volume rm`/`rm`. The `--profile` flag is validated with `PROFILE_NAME_REGEX` before any Docker command is constructed.

### State isolation (`stateIsolation`)

By default, persistent state is shared across all projects using the same profile (`stateIsolation: per-profile`). The state directory is `~/.ccpod/state/<profile>/`, containing Claude's `projects/`, `todos/`, `tasks/`, `plans/`, `file-history/` and `statsig/` directories. Profiles created by `ccpod init` set `per-project`.

When `stateIsolation: per-project` is set, each project gets its own state directory at `~/.ccpod/state/<profile>/<projectHash>/`, where `<projectHash>` is the first 16 hex chars of SHA-256 over the canonical project path (same hash used for container names and network names). This prevents cross-project state leakage — conversation history, todos, and project metadata from one project are not visible to another project using the same profile.

`ccpod state clear` clears the current project's state by default; `--all` clears all state for the profile. `ccpod prune` cleans orphaned per-project state dirs — those whose recorded project path (`.ccpod-project` marker) no longer exists; dirs without a marker are kept.

### Plugin isolation (`pluginIsolation`)

Container code can write to the plugins volume, and Claude runs what is in it (plugin hooks) with the session's login. So each project has its own volume by default, `ccpod-plugins-<profile>.<projectHash>`; `per-profile` shares `ccpod-plugins-<profile>`. The separator is a dot because a profile name cannot contain one: no profile's shared volume can be mistaken for a project of another profile, and `ccpod prune` of an older ccpod does not recognize (and remove) the new volumes. ccpod creates the volume before the container, because `docker run` would create it without labels; parallel sessions may do so at the same time. All sessions and one-off containers of a project use the same volume. A project volume is never filled from the shared one, which may have been altered; ccpod says once per profile that plugins installed by hand need to be installed again.

### Profile name validation

Every CLI command that accepts `--profile` validates the name with `validateProfileArg()` (`src/cli/validate.ts`) before passing it to `profileExists`, `getProfileDir`, `getStateDir`, or any Docker filter. This prevents path traversal (`../etc`) and shell metacharacter injection through the profile name. The shared setup helper `setupContainer` also validates, covering `ccpod run` and `ccpod shell`. The validation uses the same `PROFILE_NAME_REGEX` (`/^[a-zA-Z0-9_-]{1,64}$/`) as the Zod schema in `schema.ts`.

### Setup error handling

`setupContainer` (`src/cli/commands/_setup.ts`) throws `Error` on failure (missing profile, missing auth, missing OAuth credentials) instead of calling `process.exit`. The calling commands (`run`, `shell`) catch the error, print it, and exit. This makes the setup pipeline testable with `await expect(...).rejects.toThrow(...)`. The global `unhandledRejection`/`uncaughtException` handler in `cli/index.ts` remains as a last-resort backstop.

## Startup sequence

```
ccpod run [-- claude-args]
│
├─ 1. Detect container runtime (first matching socket wins)
│     $DOCKER_HOST, then $DOCKER_SOCKET_PATH, if usable
│     try: OrbStack (~/.orbstack/run/docker.sock)
│          Docker   (/var/run/docker.sock, ~/.docker/run/docker.sock)
│          Colima   (~/.colima/default/docker.sock, ~/.colima/docker.sock)
│          Podman   ($XDG_RUNTIME_DIR/podman/podman.sock)
│     error if none available
│
├─ 2. Resolve profile name
│     --profile flag > .ccpod.yml profile: field > "default"
│     if profile missing → trigger ccpod init, exit
│
├─ 3. Load + merge config
│     load profile → sync config source if needed → add ccpod-shared.yml
│     load .ccpod.yml (optional) → merge layers
│     apply --no-state (forces state: ephemeral for this run)
│     → ResolvedConfig
│
├─ 4. Ensure image
│     if dockerfile: {{profile_dir}} placeholder expanded to ~/.ccpod/profiles/<profile>/
│                   tag = ccpod-local-<profile>-<hash(dockerfile + its scripts + ccpod version)>
│                   context = dirname(resolved dockerfile); relative paths anchor at the profile dir
│                   build if tag absent (or --rebuild)
│     else: check locally; pull if absent
│
├─ 5. Ensure volumes
│     credentials dir: mkdir -p ~/.ccpod/credentials/<profile>/
│     plugins volume:  docker volume create ccpod-plugins-<profile>.<hash> (right before the container)
│     state dir:       mkdir -p ~/.ccpod/state/<profile>/    (if persistent)
│                      OR: --tmpfs /ccpod/state              (if ephemeral)
│
├─ 6. Plugin install prep
│     set CCPOD_PLUGINS_TO_INSTALL=<comma-list>
│     entrypoint does delta-install (skips dirs that already exist)
│
├─ 7. Parse .mcp.json (if present and ports.autoDetectMcp: true)
│     lstatSync rejects symlinks (untrusted project could point at host files)
│     extract HTTP/SSE entries → additional port mappings
│
├─ 8. Start sidecars (if services: declared)
│     validate dependency graph before Docker changes; stable topological order
│     create network: ccpod-net-<profile>-<projectHash>
│     docker run -d --network <network> per service
│     optional healthcheck readiness with bounded inspections and timeout
│     rollback only IDs created by this invocation on failure
│     labels: ccpod.profile, ccpod.project, ccpod.type=<service-name>
│
├─ 9. Build ContainerSpec
│     image, workdir, env, mounts, network, ports, tty, labels
│
├─ 10. Start Claude container
│      entrypoint assembles ~/.claude/
│      plugin delta-install runs
│      exec claude [args]
│
└─ 11. Attach
        interactive → raw TTY stdin/stdout/stderr
        headless    → pipe stdout/stderr, capture exit code
```

## Testing

Config merging (`merger.ts`, `schema.ts`) are pure functions — fully unit-testable without Docker.

Container logic (`builder.ts`) is tested with a mock `docker` subprocess via `mock.module()`.

Integration tests require a real Docker socket and a minimal test image.

```
tests/
├── unit/                              # 24 unit-test files; run without Docker
│   ├── auth/resolver.test.ts
│   ├── cli/config/{get,set}.test.ts
│   ├── config/{loader,merger,permissions,schema,writer}.test.ts
│   ├── container/{builder,runner}.test.ts
│   ├── global/config.test.ts
│   ├── image/{hash,manager}.test.ts
│   ├── init/wizard.test.ts
│   ├── mcp/parser.test.ts
│   ├── profile/{exporter,git-sync,installer,installer.git,lock,manager}.test.ts
│   ├── runtime/detector.test.ts
│   └── update/{checker,updater}.test.ts
├── integration/
│   └── container/docker.test.ts       # requires a real Docker socket
```

## Runtime socket paths

`src/runtime/detector.ts` first honors `DOCKER_HOST`. A remote `tcp://` or `ssh://` value is used as-is. A `unix://` value is used only if that socket exists; otherwise detection continues. An existing `DOCKER_SOCKET_PATH` comes next. Without either, it tries these sockets in order until one exists. OrbStack is preferred over Docker because OrbStack also installs the standard `/var/run/docker.sock` symlink, so this order ensures the native OrbStack socket is chosen when both exist:

```typescript
const candidates = [
  { name: 'orbstack', sockets: [`${home}/.orbstack/run/docker.sock`] },
  {
    name: 'docker',
    sockets: [
      '/var/run/docker.sock', // left out when DOCKER_SOCKET_PATH is set
      `${home}/.docker/run/docker.sock`,
      `${XDG_RUNTIME_DIR}/docker.sock`, // rootless Docker, when XDG_RUNTIME_DIR is set
    ],
  },
  {
    name: 'colima',
    sockets: [`${home}/.colima/default/docker.sock`, `${home}/.colima/docker.sock`],
  },
  {
    name: 'podman',
    sockets: [
      `${XDG_RUNTIME_DIR}/podman/podman.sock`, // when XDG_RUNTIME_DIR is set
      `${home}/.local/share/containers/podman/machine/podman.sock`,
    ],
  },
];
```

Set `DOCKER_HOST` to choose a daemon explicitly. Set `DOCKER_SOCKET_PATH` to choose only the socket (useful for non-standard Docker installs and tests).

Once a runtime is detected, `src/runtime/docker.ts` selects the CLI binary: `podman` when the runtime name is `podman`, `docker` for everything else. No `podman-docker` shim required.

## Base image tags

The `ghcr.io/yorch/ccpod` image is published by `.github/workflows/docker.yml`:

| Git event | Tags pushed |
|---|---|
| Push to `main` | `:main`, `:latest` |
| Release `v1.2.3` (via `release.yml` → `docker.yml`) | `:1.2.3`, `:1.2`, `:latest` |

Pin to a specific release in your profile with `image.use: ghcr.io/yorch/ccpod:1.2.3`.

## See also

- [Architecture overview](../architecture/)
- [Storage Layout](../storage/)
