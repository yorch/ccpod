# Project Guidelines

This file provides guidance to AI agents when working with code in this repository.

> `CLAUDE.md` is a symlink to `AGENTS.md` — any changes here should be reflected in `CLAUDE.md` and vice versa.

## Package manager

This project uses **bun** exclusively. Never use `npm`, `pnpm`, or `yarn`. Always run `bun install`, `bun run <script>`, `bun test`, etc. The website (`website/`) also uses bun — same rule applies there.

## Commands

```sh
bun run dev              # run CLI without building
bun run build            # compile to dist/ccpod binary
bun run typecheck        # tsc --noEmit
bun run check            # biome format + lint (writes fixes)
bun test --isolate       # all tests (same as `bun run test`)
bun test tests/unit/config/merger.test.ts --isolate  # single test file
```

### Website commands

```sh
cd website
bun run dev              # start Astro dev server
bun run build            # build to website/dist/
bun run preview          # preview built site
bun scripts/build-og.mjs # re-render public/og.png (social card) from scripts/og.svg
```

SEO notes: the homepage overrides `<title>` via frontmatter `head` (Starlight would otherwise emit `ccpod | ccpod`); site-wide `og:type`, `og:image`, `twitter:image` and the `SoftwareApplication` JSON-LD live in `website/astro.config.mjs`. "Last updated" dates come from git history (`lastUpdated: true`), so the deploy workflow checks out with `fetch-depth: 0`, and `Footer.astro` must keep rendering Starlight's default footer (it carries the date, edit link, and prev/next). Task-oriented guides live in `website/src/content/docs/guides/`.

## Architecture

`ccpod` is a CLI that runs Claude Code in Docker. Entry point: `src/cli/index.ts` (citty router).

### Config pipeline (the core flow)

`ccpod run` executes this pipeline in order:

1. **Load** — `src/config/loader.ts` reads `~/.ccpod/profiles/<name>/profile.yml` (profile) and walks up from `cwd` to find `.ccpod.yml` (project). Both validated via Zod schemas in `src/config/schema.ts`.
2. **Sync** — `src/profile/git-sync.ts` pulls the profile's config repo if `source: git`.
3. **Merge** — `src/config/merger.ts` combines profile + project using `merge: deep|override` strategy. CLAUDE.md is planned separately by `planClaudeMd()` (`src/config/claude-md.ts`): only the profile's content goes to user level, because Claude reads `/workspace/CLAUDE.md` itself. Never copy project content to user level when Claude can read it: user-level `@imports` load without Claude's external-import approval. The project's `.claude/` is not merged (see Security invariants).
4. **Auth** — `src/auth/resolver.ts` resolves API key or OAuth credentials into env vars. Same module's `resolveEnvForwarding` collapses profile/project/CLI `env` lists, supporting bare `KEY` (forward host var), `KEY=value` (literal), and `KEY=${HOST_VAR}` / `KEY=${HOST_VAR:-default}` (interpolation, scoped to env values only).
5. **Config write** — `src/config/writer.ts` writes merged config to a temp dir mounted as `/ccpod/config` in the container.
6. **Container spec** — `src/container/builder.ts` builds the `ContainerSpec` (binds, env, ports, labels, tmpfs). Exports `computeProjectHash(dir)`.
7. **Sidecars** — `src/container/sidecars.ts` creates the Docker network `ccpod-net-<profile>-<hash>` and starts declared `services:` containers before the main container.
8. **Run** — `src/container/runner.ts` creates/reattaches/starts the container via `docker` CLI (`Bun.spawn`). TTY mode = interactive; headless mode (`--file`) streams logs.

### Key modules

| Path | Purpose |
|------|---------|
| `src/constants.ts` | Container mount paths, docker name prefixes, GitHub/image names — use these in `src/`, literals in tests |
| `src/types/index.ts` | Shared types: `ProfileConfig`, `ProjectConfig` (derived from the Zod schemas), `ResolvedConfig` (`ContainerSpec` lives in `src/container/builder.ts`) |
| `src/runtime/detector.ts` | Auto-detects OrbStack / Docker / Colima / Podman socket |
| `src/runtime/docker.ts` | `dockerExec` (capture stdout/stderr, optional kill-and-reap timeout) and `dockerSpawn` (inherit stdio) |
| `src/runtime/env-file.ts` | Private env-file validation/transport for captured Docker `run` and `create` calls |
| `src/profile/manager.ts` | `~/.ccpod/` directory layout, profile CRUD |
| `src/profile/git-sync.ts` | Verifies cached config checkout path/origin/cleanliness before reuse and immediately before hard reset; unsafe state fails closed |
| `src/global/config.ts` | Read/write `~/.ccpod/config.yml` (global settings like `autoCheckUpdates`) |
| `src/plugins/volume.ts` / `src/plugins/profile-volumes.ts` | Plugins volume name and creation; `listPluginsVolumes` (typed list with each volume's project; throws when Docker fails), used by `plugins`, `profile delete` and `prune` |
| `src/plugins/update.ts` | `ccpod plugins update` — `claude plugin update` in a throwaway container with the profile's env/SSH but no project or login |
| `src/util/fetch.ts` | `fetchWithTimeout` — use for downloads instead of bare `fetch` |
| `src/mcp/parser.ts` | Reads `.mcp.json` to auto-expose MCP HTTP ports |
| `src/image/manager.ts` | Pull or `docker build` the container image |
| `src/util/process-lock.ts` | `withProcessLock` — SQLite-backed lock between ccpod processes (OAuth refresh, sidecar start, port choice); released by the OS when a process dies |
| `src/container/sidecars.ts` | Shared network and dependency-ordered sidecar lifecycle; optional healthcheck readiness bounds create/start/inspect and rolls back only captured IDs |
| `src/update/checker.ts` | Checks GitHub releases for newer version |
| `src/update/updater.ts` | Streams and verifies the binary, stages beside the destination, then atomically replaces it |
| `src/profile/installer.ts` | `detectSource` + `fetchProfileYaml` — source detection and YAML fetching for profile install |
| `src/profile/exporter.ts` | `exportProfile` — reads profile.yml and returns base64-encoded string for sharing |
| `src/config/project-files.ts` | `readProjectFileIfExists` / `isInsideDir` — symlink-safe read of project `CLAUDE.md` / `settings.json` |
| `src/cli/validate.ts` | `validateProfileArg` — shared `--profile` name validation for all CLI commands |
| `src/cli/profile-arg.ts` | `resolveProfileName` — `--profile` → project `.ccpod.yml` → `default`, validated and existence-checked (use this in new profile-scoped commands) |
| `src/auth/detector.ts` / `src/auth/credential-copy.ts` | Setup-wizard helpers: auth sources found on the host, and symlink-safe credential copying into a new profile |
| `src/cli/errors.ts` / `src/cli/args.ts` | `exitWithError` / `formatCliError` (uniform `error:` output, Zod issues listed) and `toArray` / `rejectExtraPositionals` (citty silently drops undeclared positionals) |
| `src/cli/auth-proxy.ts` | `withAuthProxy` — starts/stops the auth proxy around a callback and hands back the base URL + sentinel key for `buildContainerSpec` |
| `src/cli/dispatch.ts` / `src/util/suggest.ts` | Command dispatch: rejects unknown flags (citty ignores them) with a "did you mean" |
| `src/cli/signals.ts` | `installSignalForwarding` — SIGINT/SIGTERM/SIGHUP to an `AbortSignal` (reason = signal name); a second signal exits at once and gives up this process's containers |
| `src/config/parse.ts` | Parses YAML against a schema and warns about unknown keys |
| `src/runtime/docker-errors.ts` | `isNoSuchContainer` / `isGoneOrGoing` — tell "it does not exist" from "Docker could not answer" |
| `src/profile/git.ts` | `createGit` — the only place simple-git is configured |
| `src/cli/session.ts` | `runSession` — shared by `ccpod shell` and `ccpod exec` (exec into the running session, else a one-off `-shell-<id>` container) |
| `src/cli/project-trust.ts` | One-time, remembered approval of a project-selected profile (`~/.ccpod/trusted-projects.json`) |
| `src/container/git-mount.ts` / `src/container/git-config.ts` | Proves where the `.git` file of a worktree/submodule points and builds its mounts; reads the host's global git identity |
| `src/container/list.ts` | `listCcpodContainers` — the single typed `docker ps` query for ccpod containers; throws when Docker fails (callers delete things based on it); supports optional lifecycle/health inspection |
| `src/cli/commands/prune.ts` | `ccpod prune` — remove stopped containers, orphaned networks, plugins volumes of deleted profiles/projects, orphaned per-project state dirs (project path recorded in a `.ccpod-project` marker no longer exists), saved logins of deleted projects |
| `src/profile/project-logins.ts` | Records each project's path (`recordProject`, called by `setupContainer`); lists and removes what a deleted project saved in the credentials directory |
| `src/cli/commands/logs.ts` | `ccpod logs` — project/profile/service-filtered logs with bounded tail and optional follow; warns that application secrets may appear |
| `src/cli/command-intent.ts` | Detects explicit command intent so startup update checks do not interfere with subcommands such as `ccpod update` |
| `src/config/explain.ts` | Safe config provenance/ignored-input explanation shared by `config show --explain` |
| `src/cli/commands/doctor.ts` | `ccpod doctor` — passive-by-default `collectChecks`; bounded read-only Docker probe via `--probe` |
| `src/auth/proxy.ts` | `AuthProxy` — HTTP proxy that translates sentinel API key into OAuth bearer token (proxy auth mode); `src/auth/refresh-lock.ts` coordinates OAuth token rotation across ccpod processes with a private SQLite transaction lock |
| `src/auth/keychain.ts` | Read/write host OAuth credentials (macOS Keychain or file); file rotations stage privately and atomically replace, Keychain operations retain exact selected-item identity |

### Storage layout

```
~/.ccpod/
  config.yml             # global ccpod settings (autoCheckUpdates, etc.)
  profiles/<name>/
    profile.yml          # profile config
    config/              # Claude config dir (if source: git, cloned here)
  credentials/<name>/    # auth tokens/keys
  projects/<name>/<hash> # file holding the project's path (used by prune)
  state/<name>/          # persistent state (when state: persistent, stateIsolation: per-profile)
  state/<name>/<hash>/   # per-project state (when state: persistent, stateIsolation: per-project)
Docker volumes:
  ccpod-plugins-<profile>.<hash>   # plugin installs of one project (pluginIsolation: per-project, default)
  ccpod-plugins-<profile>          # shared by all projects (pluginIsolation: per-profile)
```

### Container mounts

- `/workspace` — project dir (rw)
- `/ccpod/config` — merged Claude config dir (ro)
- `/ccpod/private/credentials` — auth credentials (rw), below a root-only directory; `/ccpod/credentials` for images without the label `ccpod.credentials`
- `/ccpod/plugins` — named volume for plugins
- `/ccpod/git/...` — repository of a linked worktree or submodule (rw; its other worktrees ro)
- `/ccpod/state` — host bind `~/.ccpod/state/<profile>/` (persistent) or tmpfs (ephemeral)

### Security invariants

- **Profile names** are validated by Zod regex `/^[a-zA-Z0-9_-]{1,64}$/` — enforced at parse time in `schema.ts` and at the CLI entry point via `validateProfileArg()` (`src/cli/validate.ts`). Every command that accepts `--profile` calls `validateProfileArg` before passing the name to `profileExists`, `getProfileDir`, `getStateDir`, etc., preventing path traversal (`../etc`) and shell metacharacter injection through the profile name. The shared setup helper `setupContainer` also validates, covering `run` and `shell`.
- **Compiled binary** — `bun build --compile` embeds `--no-compile-autoload-bunfig --no-compile-autoload-dotenv`. Without them the binary loads `bunfig.toml` (whose `preload` runs code) and `.env` from the current directory, i.e. from the repo being run, on the host. Always build through the `compile` script; `tests/integration/cli/binary-autoload.test.ts` guards it.
- **Project root** — `findProjectRoot` (`src/config/loader.ts`) is the directory of the `.ccpod.yml` that applies, else cwd. It is never `$HOME`, and never above a git repository nested below that file (sibling clones must stay unmounted). Every project-scoped command must use it, so the project hash agrees between them.
- **`--file` arg** in `run.ts` is normalized and rejected if it starts with `..` or is absolute.
- **Config temp dirs** live under a private per-uid parent `${tmpdir}/ccpod-u<uid>` (created `0o700`, verified owned by us and not a symlink; content-addressed dirs unused for 14 days are swept), so another user on a shared host cannot pre-seed or race the deterministic per-content path. Dirs are `0o700`, files `0o600`, and the merged config is assembled in a `mkdtemp` dir then atomically `rename`d into place (a reader never sees a half-populated mount). On reuse, the writer `lstat`s `outDir` and refuses it if it is a symlink, not a directory, or owned by a different uid.
- **Per-profile directories** — `profilesDir()`, `credentialsBase()`, and `getStateDir()` all `mkdir` with `mode: 0o700`, so another local user cannot read a profile's config, credentials, or Claude conversation state. The `~/.ccpod` base dir itself is also created `0o700` by `ensureCcpodDirs()` and `saveGlobalConfig()`, with `chmodSync` to tighten pre-existing dirs that may have been created with looser perms by prior versions.
- **`.mcp.json`** is parsed through a Zod schema (`src/mcp/parser.ts`): the server map is capped at 64 entries, auto-exposed HTTP/SSE ports must be in `1–65535`, and both JSON-parse and schema-validation failures are surfaced via `console.warn` rather than silently swallowed. Symlinked `.mcp.json` files are rejected via `lstatSync` — an untrusted project could otherwise point `.mcp.json` at an arbitrary host file (e.g. `/etc/shadow`) to probe readability. The same symlink rejection applies to `.ccpod.yml` in `findProjectConfig` (protecting all callers, including `config validate`).
- **Resolved credentials + forwarded env** for Docker `run`/`create` travel through a private temporary env-file (private `0700` directory and `0600` file), passed by path only. Values are absent from Docker argv and the Docker client's environment; NUL is rejected, and values containing CR/LF (which a line-based env-file cannot represent) fall back to bare `-e KEY` with the value in the Docker CLI's own environment — still absent from argv. `assertSafeInlineEnv` (`src/runtime/env-file.ts`, called by `dockerExec`/`dockerSpawn`, so sidecar env is covered) refuses such values, naming the key, when the key is CLI-sensitive (`HOME`, `PATH`, `XDG_*`, `SSH_*`, `GIT_*`, `SSL_*`, `*_PROXY`, `LD_*`, `DOCKER_*`, …) or would replace a different value already in the client env. The file is removed after the captured Docker child completes, including on command timeout. A long-lived interactive `docker run` keeps its file for the session, so the directory name embeds the owning PID and `sweepStalePrivateDirectories()` reclaims dead-owner directories on the next start (SIGKILL/OOM cannot run cleanup). ccpod's own `CCPOD_*` control vars remain explicit flags.
- **Restricted network** (`docker/entrypoint.sh`) fails **closed**: if `iptables` is missing or any load-bearing rule (loopback, established, default-deny) cannot be installed, the container aborts rather than run with unrestricted egress. IPv6 is locked down via `ip6tables` (fail-closed when the kernel has IPv6 but `ip6tables` is absent), and DNS is scoped to `/etc/resolv.conf` nameservers instead of an open `:53`.
- **Hostname filter** (`network.filter: hostname`, schema default is `address`, but the wizard writes `hostname` into new profiles; only with `policy: restricted`) — the entrypoint starts `docker/egress-proxy.mjs` (plain JS, the image's root-owned Node.js, `env -i`) under a uid that neither root nor the remapped `node` has, and the firewall gives only that uid DNS and outbound TCP. `node` gets loopback minus Docker's resolver `127.0.0.11`, answers on inbound connections, allowed sidecars (via `/etc/hosts`) and the auth proxy port. The proxy matches CONNECT/URL hosts against `CCPOD_ALLOWED_HOSTNAMES`, requires a matching SNI and no ECH, resolves names itself and refuses non-public results unless listed. Any failure to start is fatal; a dead proxy leaves the network blocked. Images advertise support with the label `ccpod.network-filters` (`assertHostnameFilterSupport`); as a second line, `CCPOD_ALLOWED_HOSTS` holds only sidecars in this mode, so an entrypoint that ignores the filter blocks the rest. `isHostnameAllowEntry` in `schema.ts` mirrors the proxy's `parseAllowEntry`; a unit test compares them.
- **`image.dockerfile`** relative paths resolve against the profile directory (`resolveProfileDockerfile` in `src/profile/manager.ts`), never the project checkout — otherwise a cloned repo's Dockerfile would be built and run with the profile's credentials. `{{profile_dir}}` and absolute paths still work; `ccpod image build --dockerfile` stays relative to cwd (user-typed).
- **docker binary resolution** — `runtime/docker.ts` resolves `docker`/`podman` to an absolute path from ccpod's own `PATH` before merging `extraEnv` into the child environment, so a `PATH` in forwarded env cannot redirect which binary is executed.
- **Entrypoint root PATH** — `docker/entrypoint.sh` runs root-side commands (`cp`, `chown`, `iptables`, `gosu`) with a fixed root-owned `PATH`; only the `node` user gets the image/profile `PATH` (`USER_PATH`). The credentials mount is not `chown`ed, so the host's 0700 credentials dir never changes owner on Linux — but the entrypoint remaps `node` to that owner, so only the root-only parent `/ccpod/private` keeps `node` (i.e. code in the container) out. Never let a process of `node` inherit a descriptor of that dir (the lock), and never let root read a path below `$HOME` that `node` controls: `take_session` reads the session's files as `node`, before the lock. With the old mount path (image without the label `ccpod.credentials`, see `supportsPrivateCredentials`, or an older ccpod) `node` can read and write the dir. The entrypoint therefore still refuses symlinked sources on restore and copies with `--remove-destination`, the wizard `lstat`s sources and replaces symlinked destinations, and `auth.keyFile` rejects any symlink (below). On exit (shell mode too) the entrypoint waits for the command to actually exit, then copies credentials back only if they changed, merged with the host's current copy (a Claude login never replaces one with a later `expiresAt`), as the owner of the credentials dir. Every project is `/workspace`, so the host's `.claude.json` keeps each project's `projects` section (folder trust, MCP servers) under `ccpodProjects.<hash>`, and only the current project's enters the container. Never drop the others' entries: they hold servers the user added. Of the other keys, only the allow-list `shared` in the entrypoint (login, account, onboarding, theme and the like) is common to the projects of a profile; never turn it into a deny-list, `env` and `mcpServers` are top-level keys too. Everything else a session changes is saved as a difference in `.claude.<hash>.json` / `.credentials.<hash>.json`; what the common files already hold is a baseline that no session changes. Under `network: restricted` the container also gets `--security-opt no-new-privileges`.
- **Image tag** — `computeLocalImageTag` (`src/image/hash.ts`) hashes the Dockerfile, any `entrypoint.sh`/`egress-proxy.mjs` beside it or in the build context, and the ccpod `VERSION`, so edits and upgrades rebuild (old `ccpod-local-*` tags are not auto-pruned). `image.dockerfile` takes precedence over `image.use` at run time.
- **CLI behavior** — `ccpod down` exits non-zero on stop/remove failures (a "no such container" is treated as already gone); `ccpod config validate` runs the same `mergeConfigs` + service-dependency validation as `run`; `ccpod profile update` exits non-zero when the git sync fails (`strict` sync); `ccpod shell`/`exec` reject stray positionals; `setupContainer` throws (no wizard) when there is no default profile and stdin is not a TTY or auth is required up front (headless); the "update available" notice goes to stderr and only on a TTY; `profile install` rejects sources starting with `-` and prints a risk summary (non-default image, Dockerfile, `claudeArgs`, plugins, ports, `config.path`, permissive preset, restricted allow-list, `auth.keyFile`, literal env, plus init/services/ssh/network/trust flags) before writing; `ccpod run --file` resolves symlinks and requires the target to stay inside the project and be a regular file.
- **Host paths in mounts** go through `hostBind` (`src/container/mounts.ts`): `-v` normally, a CSV-quoted `--mount` when the path contains `:` (which would corrupt the `-v` spec). `-v` creates a missing host path as root, `--mount` fails.
- **SSH** (`src/container/ssh.ts`): with `agentForward`, the agent socket and `~/.ssh/known_hosts` (read-only, at `/etc/ssh/ssh_known_hosts2`; it reveals host names, so only then). On macOS and Docker Desktop the source is the VM's `/run/host-services/ssh-auth.sock`, not the host's `SSH_AUTH_SOCK`. A socket owned by another uid than `node` is relayed by a root process in the entrypoint (`/run/ccpod-ssh-agent.sock`, also used by `docker exec` sessions), started with `env -i` so profile/image `NODE_OPTIONS` cannot load code into it.
- **Git worktrees and submodules** (`src/container/git-mount.ts`): a `.git` *file* is untrusted input. Its target is mounted only when the target names this exact project back (`<gitdir>/gitdir` + `commondir`, or a submodule's `core.worktree`), compared by realpath, owned by the user, repository-shaped, and not containing the home directory; anything else warns and mounts nothing. Off by default under `isolation: true` (`git.worktree`). Private copies of `.git` and `gitdir` (`~/.ccpod/git-links/`) are mounted over the originals and `<common>/worktrees` is read-only, so the container cannot rewrite or prune the host's worktree links. The identity (`git.identity`) comes from `git config --global` only. The entrypoint's root-side `git` runs with an empty environment and cwd `/`, because project env may set `GIT_*`.
- **Runtime detection** (`runtime/detector.ts`) honors a set `DOCKER_HOST` (remote `tcp://`/`ssh://`, or an existing `unix://` socket) before auto-detecting OrbStack / Docker (incl. rootless `$XDG_RUNTIME_DIR/docker.sock`) / Colima / Podman.
- **Restricted allow-list** — `ANTHROPIC_HOSTS` in `builder.ts` (per auth type; none in proxy mode) is always added; `api-key` needs `platform.claude.com` too, or Claude's first start fails its connectivity check. `withServiceAccess` (`src/config/merger.ts`) adds the names of the profile's own services. Project-declared ones, also when they replace a profile service, are never added (a sidecar has open egress; ccpod warns), and their names may not contain a dot (it would match an allowed internet host).
- **Defaults of new profiles** — `ccpod init` / `profile create` suggest `policy: restricted`, `filter: hostname` with the list in `src/init/allowed-hosts.ts` (exact names only, no host with anonymous storage), and leave the SSH agent off. Schema defaults stay `full` / agent on, so existing and installed profiles do not change. With this filter an old official image is updated automatically (`ensureHostnameFilterSupport`). The entrypoint names refused hosts when the session ends.
- **Host uid on Linux** — the builder passes `CCPOD_HOST_UID/GID` and the entrypoint remaps `node` to them, so bind mounts (project, `~/.ccpod/state`) stay owned by the host user. When ccpod runs as root it uses the project owner's uid instead, and warns if that is root too.
- **Profile identity** — the profile *directory name* is authoritative; `loadProfileConfig` overrides a differing `name:` (with a warning) so a copied profile can't share another's credentials, state or container.
- **`DOCKER_SOCKET_PATH`** env var selects the Docker socket ahead of auto-detection (after `DOCKER_HOST`); if it does not exist it still replaces the `/var/run/docker.sock` candidate (used in tests).
- **Profile `config.repo`** must use `https://`, `http://`, `ssh://`, `git://`, or scp-style (`user@host:path`). **`config.ref`** rejects values starting with `-`, containing `..`, or carrying shell metacharacters — closes git option-injection (`--upload-pack=...`) RCE.
- **`auth.keyFile`** must point inside `~/.ccpod/` (typically `~/.ccpod/credentials/<profile>/...`). At read time the resolver `realpathSync`-es the path and rejects it if the target escapes `~/.ccpod/`, if any component below `~/.ccpod/` is a symlink, or if it is not a regular file (the credentials dir is container-writable, so a planted symlink to another profile's credentials must not be injected as the API key). Schema validation alone is only a string-prefix check. Use `keyEnv` to load keys stored elsewhere.
- **Sessions** — container names: `ccpod-<profile>-<hash>` (default session), `…-s-<name>` (`run --session`, label `ccpod.session`), `…-s-run-<id>` (headless without `--session`, `--rm`), `…-shell-<id>` (`shell`/`exec` without a running session, `--rm`). Choosing free ports and creating the container happen under a per-project lock; a port another main container of the project publishes is left out. Sidecars start under a per-network lock (both locks are `optional`: ccpod warns and goes on where locking is impossible) and are only removed by a plain `ccpod down`. On Ctrl-C a headless run sends SIGINT, waits 5 s, then `docker stop`; the entrypoint runs the command in its own process group with SIGINT reset (a background job of `sh` would ignore it) and forwards one SIGINT to that group. Containers that can hold a login are never `rm -f`-ed on a forced exit, because the entrypoint saves it at the end.
- **Token auth mode** (`auth.type: oauth-token`) passes a `claude setup-token` token as `CLAUDE_CODE_OAUTH_TOKEN` through `secretEnv`. `auth.tokenFile` has the containment rules of `auth.keyFile`. Errors never contain the value. Claude ranks `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, the `CLAUDE_CODE_USE_*` switches and `apiKeyHelper` above the token, so `dropOutrankingAuthEnv` removes the env ones with a warning. The entrypoint (`CCPOD_TOKEN_AUTH=1`) neither restores nor saves the `claudeAiOauth` section of `.credentials.json`.
- **Proxy auth mode** (`auth.type: proxy`) avoids copying OAuth tokens into containers. Each `ccpod run` / `ccpod shell` invocation starts a local HTTP proxy (`src/auth/proxy.ts`); the container sees API-key mode with a format-valid sentinel key and `ANTHROPIC_BASE_URL`. The proxy validates the sentinel, strips `x-api-key`, adds the bearer token, and forwards to Anthropic. A private SQLite transaction lock keyed to the selected credential store coordinates refresh-token rotation across ccpod processes; each process has its own proxy/cache and there is no long-running daemon. No `.credentials.json` or credential mount enters the container. On file-backed hosts, rotated credentials are staged in a private sibling directory and atomically renamed over the existing file so partial writes cannot truncate the current token generation; macOS writes target the exact selected Keychain item identity. Native `claude` does not participate in ccpod's lock and can still race; the proxy rereads and reconciles credential state, but a brief 401 window and external-update TOCTOU remain possible. On macOS the proxy binds to `127.0.0.1` (Docker Desktop routes `host.docker.internal` to host loopback); on Linux it binds to the default bridge gateway IP (`docker network inspect bridge`, because `host-gateway` resolves there, not to loopback), falling back to `0.0.0.0` only if that cannot be determined or the address is not on this host (`EADDRNOTAVAIL`). The sentinel key is checked in constant time. Under `network: restricted`, the entrypoint allows only the proxy's single port on the host gateway (derived from `ANTHROPIC_BASE_URL`), not the whole host. **Lifecycle:** the proxy lives exactly as long as the `ccpod run` / `ccpod shell` process that started it, and each container's `ANTHROPIC_BASE_URL`/key are fixed at creation — so `ccpod run` refuses to reattach to a running proxy-mode container (run `ccpod down` first), and detaching leaves a container that can no longer reach the API (ccpod warns). `ccpod shell` into an already-running container needs no proxy.
- **`profile install`** prompts for confirmation on `git` and `url` sources before fetching; pass `--yes` to bypass. `detectSource` (`src/profile/installer.ts`) classifies scp-style `user@host:path` URLs as `git` (matching `gitRepoSchema` in `schema.ts`), so they are not misinterpreted as base64 data.
- **Project config walk** (`findProjectConfig` in `src/config/loader.ts`) stops at the user's home directory — a `.ccpod.yml` found above `$HOME` (e.g. at `/` on macOS) is not loaded, preventing a stray parent config from overriding profile settings for every child project.
- **Updater (`ccpod update`)** refuses to run unless ccpod is a compiled binary (`isCompiledBinary`, so `bun run dev` can't overwrite bun), uses fetch timeouts, and verifies the downloaded binary's SHA-256 against `SHASUMS256.txt` from the release; releases without that asset are refused. It stages beside the destination and atomically renames the verified binary into place. The `install.sh` bootstrap performs the same verification (aborting on mismatch; warning and proceeding only when the release predates the checksum asset).
- **Project `.ccpod.yml` trust boundary** — a repo's project config is untrusted by default:
  - `services`: project-declared sidecar services are ignored unless the profile sets `allowProjectServices: true`. A cloned repo could otherwise start arbitrary container images on the same bridge network as the credential-bearing main container. When opted in, `services[].volumes` and `services[].ports` are still sanitized (see below) unless `allowProjectHostMounts` is also set.
  - A project service with the name of a profile service replaces it whole (with a warning naming what is lost). Never merge their fields: one env var (`BASH_ENV`) or volume is enough to run project code with the secrets and host mounts the profile gave that service.
  - `services[].volumes`: host-path mounts rejected (and `ccpod-*` named volumes such as the plugins volumes); only other named volumes allowed unless the profile sets `allowProjectHostMounts: true`.
  - `services[].ports`: only `127.0.0.1`/`[::1]` explicit binds accepted (`localhost`, `0.0.0.0:` and other hosts rejected), ports must be numeric 1–65535 (or ascending `N-M` ranges, optional `/tcp|udp|sctp`), specs with >3 parts rejected; service names must match `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$` and `image` may not start with `-`; two-part `host:container` is auto-localized to `127.0.0.1:`. Bracketed IPv6 is recognised — `[::1]:host:container` loopback is accepted, every `::`-expanding wildcard (`[::]`, `[0::]`, `[::0:0]`, `[0:0:0:0:0:0:0:0]`, …) is rejected.
  - top-level `ports.list` (main container) and auto-detected `.mcp.json` ports from project are published on `127.0.0.1` only, not `0.0.0.0` — `parsePorts` tags project-sourced mappings with `hostIp: '127.0.0.1'` (profile-sourced ports keep Docker's default bind). Prevents a cloned repo from exposing the credential-mounted container to the LAN.
  - `env` entries from project may not use `${VAR}` interpolation (would exfiltrate host secrets), and may not set keys on `PROJECT_ENV_DENYLIST` (`src/auth/resolver.ts`) — the Anthropic credential/endpoint vars (`ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` / `CLAUDE_CODE_OAUTH_TOKEN` / any `ANTHROPIC_*BASE_URL` / `ANTHROPIC_UNIX_SOCKET`), proxy vars (`HTTP(S)_PROXY` / `ALL_PROXY` / `NO_PROXY`), `NODE_OPTIONS` / `BUN_OPTIONS` (code injection), binary/library hijack vars (`PATH`, `HOME`, `SHELL`, `BASH_ENV`, `ENV`, `IFS`, `CLAUDE_CONFIG_DIR`, plus every `LD_*` / `DYLD_*`), the families in `PROJECT_ENV_TOOL_CONFIG` (`CLAUDE_*`, `ANTHROPIC_*`, `GIT_*`, `BUN_*`, `XDG_*`, ...: Claude gains variables, and `CLAUDE_CODE_PLUGIN_DIRS` loads a repo plugin that can read the credential; package managers, shells and interpreters are covered because `ccpod shell` and the profile's `init` run without a trust prompt; exempt are harmless names and, in these families only, forwards the profile approved), and TLS-trust vars (`NODE_EXTRA_CA_CERTS` / `NODE_TLS_REJECT_UNAUTHORIZED` / `SSL_CERT_FILE` / `SSL_CERT_DIR` / `CURL_CA_BUNDLE` / `REQUESTS_CA_BUNDLE`). These could redirect API traffic to exfiltrate the resolved credential, inject code into the credential-bearing process, or weaken TLS. Matched case-insensitively; ignored with a warning. Profile and `--env` entries are trusted and may set them. Bare-name entries (`GITHUB_TOKEN`, forwarding the host value) from project are ignored with a warning unless the profile lists the name in `allowProjectEnvForward` — otherwise it is the same exfiltration path as `${VAR}`. Project env entries with `CCPOD_*` or `DOCKER_*` prefixes are also blocked — `CCPOD_*` could override ccpod's own control vars (e.g. `CCPOD_NETWORK_POLICY`), and `DOCKER_*` (e.g. `DOCKER_HOST`) could redirect the docker CLI itself to an attacker-controlled daemon. `builder.ts` additionally strips `CCPOD_*` and `DOCKER_*` from `secretEnv` as defense-in-depth.
  - `network:` (`policy`, `allow` and `filter`) is profile-owned — project `network` keys are ignored with a warning regardless of `merge` strategy, so a repo cannot downgrade a `restricted` profile to `full` or widen the allow-list.
  - `claudeArgs:` pass an allow-list (`src/config/claude-args.ts`: `--model`, `--effort`, `--fallback-model`, `--verbose`) unless the profile sets `allowProjectClaudeArgs: true`; `--settings` could otherwise set `ANTHROPIC_BASE_URL` and get around `PROJECT_ENV_DENYLIST`. Without the opt-in, `merge: override` keeps the profile's args. Never turn this into a deny-list: claude gains flags.
  - `init:` commands are ignored unless the profile sets `allowProjectInit: true`; without it, `merge: override` keeps the profile's commands.
  - **Project assets**: the project's `.claude/` (settings, hooks, skills) is never merged into or copied to `/ccpod/config`. Claude applies user-level `env` and hooks before its folder-trust prompt, so promoting them would let a cloned repo redirect API traffic unprompted; Claude reads `/workspace/.claude` itself instead. `claude -p` has no trust prompt, so headless runs do apply project settings; `isolation: true` adds `--setting-sources user` to prevent it. `CLAUDE.md` may be a symlink only if it resolves to a regular file inside the project realpath (`readProjectFileIfExists` in `src/config/project-files.ts`) — escapes (e.g. to `~/.ssh`) are ignored with a warning; the same check covers `CLAUDE.md`/`settings.json` of a git-sourced profile. `.credentials.json` and `.claude.json` are never copied into `/ccpod/config` from the profile dir (`copyAssets`). `post-init.sh` is a reserved name that is never copied from a profile config dir — it is only generated from trust-gated `init` commands.
  - **Project-selected profile** — `.ccpod.yml` `profile:` lets a repo choose among your local profiles, so the first time a project selects a given (non-`default`) profile ccpod asks for confirmation and remembers the approval in `~/.ccpod/trusted-projects.json` (0600, keyed by project realpath). Non-interactive runs fail unless already approved. An explicit `--profile` never prompts. Implemented in `src/cli/project-trust.ts`.
- **`setupContainer`** (`src/cli/commands/_setup.ts`) throws on error instead of calling `process.exit` — the calling commands (`run`, `shell`) catch and exit. This makes the setup pipeline testable with `await expect(...).rejects.toThrow(...)`. The global `unhandledRejection`/`uncaughtException` handler in `cli/index.ts` remains as a last-resort backstop.
- **`ccpod prune`** exits non-zero when a removal fails. It removes stopped ccpod containers, orphaned `ccpod-net-*` networks (no attached endpoints; skipped under `--profile`), unreferenced plugins volumes (no container references, and the profile, or the project path in the `ccpod.workdir` label, no longer exists; the shared volume of an existing profile that is now `per-project` is only named, never removed), and orphaned per-project state dirs. A state dir is orphaned only when its `.ccpod-project` marker names a project path that no longer exists — container existence is not evidence (containers are not `--rm` and get removed by `down`/prune), and dirs without a marker are never auto-deleted. The per-project login files follow the same rules, by the record in `~/.ccpod/projects/<profile>/<hash>` (never keep it in the credentials dir: with older images containers write there; its content must hash to its name). The project's `ccpodProjects` entry in the common `.claude.json` is removed only while the profile has no container, because sessions rewrite that file under a `flock` the host cannot take on macOS; until then the record stays. Supports `--dry-run`, `--profile`, and `--force`/`--yes`. Volume, state dir and login removal prompts for confirmation unless `--force` is given.
- **`pluginIsolation`** (profile config, default `per-project` for every profile): container code can write to the plugins volume, and plugin hooks run with the next session's login, so projects share one only by opt-out (`per-profile`; flagged by `profile install`). Never fill a project's volume from the shared one. The name separator is `.`, which no profile name can contain: `-` would make profile `a-<hash>` look like a project of `a`. The runner creates the volume (`ensureVolume`) before the container, because `docker run` would create it without the labels `prune` needs.
- **`ccpod state isolate`** (`src/profile/state-isolation.ts`) switches a shared profile to per-project. It copies, never moves or deletes: all projects ran as `/workspace`, so nobody can tell whose history it is. The copy is staged and renamed before `profile.yml` changes, so every interruption can be rerun. Symlinks (container-writable dir) are skipped.
- **`stateIsolation`** (profile config, default `per-profile`; `ccpod init` writes `per-project` into new profiles) controls whether persistent state is shared across projects using the same profile (`per-profile`: `~/.ccpod/state/<profile>/`) or isolated per project (`per-project`: `~/.ccpod/state/<profile>/<projectHash>/`). When `per-project`, each project gets its own conversation history, todos, and statsig state — preventing cross-project state leakage when using the same profile for trusted and untrusted repos. `ccpod state clear` clears the current project's state by default; `--all` clears all state for the profile. `ccpod prune` cleans orphaned per-project state dirs. With shared state a container can write to `~/.ccpod/state/<profile>/`, the parent of the per-project dirs, so `getStateDir` refuses a per-project dir that is a symlink (it would be mounted read-write), and `state isolate` stages its copy outside.

### Testing

`tests/integration/entrypoint.sh <image>` checks `docker/entrypoint.sh` against a built image (credential write-back, separation of projects, private credentials, project trust, init, stdin, restricted network, hostname filter); CI runs it on PRs that touch `docker/`. Extend it when you change the entrypoint. `.bun-version` pins Bun for CI.

Always run tests with `--isolate` (each test file gets a fresh global/module registry; needs a recent Bun, 1.4+). Several files use `mock.module()` for Docker/filesystem isolation, and without isolation those mocks leak into other files, so results depend on file order — `bun test tests/unit --isolate --randomize` (or without `--isolate` to see what would leak) is a good check that a new test doesn't rely on leftovers. When mocking a module, spread its real exports (`...(await import(path))`) and override only what you need, so other importers keep working.

`AuthProxy` is tested end to end against local fake API/OAuth servers (`tests/unit/auth/proxy.upstream.test.ts`) via its `apiUpstream` / `tokenEndpoint` / `readCredentials` / `writeCredentials` options — never against the real network or the host Keychain.

The Docker image is only published from `main`, so PRs that touch `docker/` run `.github/workflows/docker-check.yml` (build for amd64, no push, smoke-test `claude`/`bun`/`uv`, entrypoint checks). `uv` (the `FROM` tag) and `bun` (`ARG BUN_VERSION`) are pinned in `docker/Dockerfile`; `claude` is deliberately unpinned because it auto-updates.

Tests live in `tests/unit/` and `tests/integration/`. Unit tests use `bun:test`; `mock.module()` is used for Docker subprocess isolation in container tests. CI runs `tests/integration/container` twice: against Docker, and against Podman through its Docker-compatible API (`DOCKER_HOST`).

## Workflow

- **Always work in a dedicated worktree** (e.g. `git worktree add -b <branch> /path/to/ccpod-<branch> origin/main`) unless the user explicitly says otherwise. Never commit directly to `main`.
- **Open a PR for every change** — no matter how small. Push the branch and use `gh pr create` with a clear title and description. Do not push directly to `main`.
- Clean up worktrees and local branches after the PR is merged.
- **Every PR that changes the `ccpod` package needs a Changeset** (`bun run changeset`, pick `ccpod`, choose patch/minor/major, write user-facing notes). CI rejects PRs without one (except the generated `changeset-release/*` version PR). Docs/website/CI-only PRs generally need a patch Changeset too, or `bun run changeset --empty` if nothing user-visible changed.

## Release

Releases are **Changeset-driven and PR-gated**. Never bump `package.json` by hand and never push a `v*` tag — GitHub Actions owns both.

1. Merging a PR with Changesets to `main` triggers `.github/workflows/release.yml`, which opens or updates the `chore: version packages` PR (bumps `package.json`, updates `CHANGELOG.md`, refreshes `bun.lock`, deletes the consumed Changesets).
2. Merging that version PR is the human approval of the version. The same workflow then re-runs `bun run verify`, cross-compiles the four binaries (`ccpod-{linux,darwin}-{x64,arm64}`), generates and validates `SHASUMS256.txt`, signs a build-provenance attestation per binary, and creates the `vX.Y.Z` release (tag created on the exact commit) with auto-generated notes.
3. After publishing, `release.yml` calls `docker.yml` (`workflow_call`) to push `ghcr.io/yorch/ccpod` tagged `X.Y.Z`, `X.Y`, and `latest`. This is explicit because tags created with `GITHUB_TOKEN` do not trigger `on: push: tags` workflows. `docker.yml` also still runs on every push to `main` (`latest`/`main` tags).

The workflow is idempotent: if the current version's release was tagged on an earlier commit it is a no-op (ordinary merge), unless the commit is a merged version PR, which fails (the version was already released elsewhere); if the tag is on the publishing commit, the release must contain exactly the four binaries plus `SHASUMS256.txt`, or it fails without replacing public assets. It only publishes commits associated with a merged `changeset-release/*` PR. The `cut-release` skill (`.claude/skills/cut-release/`) walks through the procedure. Repo settings required: `main` protected (PRs required) and Actions allowed to create pull requests. The version PR is created with `GITHUB_TOKEN`, so it does not trigger CI — do not make CI jobs required checks for it. If the image push is missed, run `gh workflow run docker.yml -f version=X.Y.Z`.

## Commit Checklist

Before every commit:

1. **Quality gates** — `bun run typecheck && bun test tests/unit/ --isolate && bun run check` must all pass
2. **Docs** — update `CLAUDE.md`, `website/src/content/docs/reference/internals.md`, or any affected docs to reflect the change
3. **Code review** — spawn a fresh subagent (the harness's built-in code reviewer, e.g. `code-reviewer` or `general-purpose`) to review the diff against the rest of the codebase; address any real bugs or meaningful risks before committing

Commit messages must follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <summary>

<body>
```

Types: `feat`, `fix`, `refactor`, `test`, `docs`, `chore`, `perf`, `ci`

Example: `feat(state): replace Docker volume with host bind mount`
