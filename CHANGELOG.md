# ccpod

## 0.12.0

### Minor Changes

- [#50](https://github.com/yorch/ccpod/pull/50) [`00ef2c2`](https://github.com/yorch/ccpod/commit/00ef2c2d2cd8b394bb20d50d871e5ba15f7ea5e8) Thanks [@yorch](https://github.com/yorch)! - **An API key can stay on the host.** With `viaProxy: true` next to `auth.type: api-key`, the container gets a random key that only works with a local proxy, and the proxy adds the real one to the requests, as `auth.type: proxy` does for a Claude login. Code in the container cannot read the key or take it along. It can still use it through the proxy while the session runs, so give the key a spend limit.
  
  - `ccpod init` and `ccpod profile create` ask where the key should be. Existing profiles do not change.
  - MCP servers and preferences are saved between sessions as usual. This needs the image of this release (`ccpod image pull`).
  - An `ANTHROPIC_BASE_URL` under `env:` in the profile, such as an LLM gateway, is used by the proxy.
  - `ccpod profile install` now points out a profile that sends prompts and the credential to another address than Anthropic's.

- [#50](https://github.com/yorch/ccpod/pull/50) [`00ef2c2`](https://github.com/yorch/ccpod/commit/00ef2c2d2cd8b394bb20d50d871e5ba15f7ea5e8) Thanks [@yorch](https://github.com/yorch)! - **Changes for existing profiles (security):** Claude's container now starts with only the few capabilities its setup needs, and programs in it can no longer become root.
  
  - **What you may notice:** `sudo`, `su` and other setuid programs do not work, for example `sudo apt-get install` in `init:` or in your own image. Neither do programs given file capabilities with `setcap` (except `cap_net_bind_service`). Install packages in the Dockerfile instead.
  - **To go back,** set the new `security: { privileges: docker }` in the profile. A project's `.ccpod.yml` cannot, and `ccpod profile install` points it out.
  
  **New:** `resources: { memory, cpus, pids }` in the profile limits what the container can use, for example `memory: 8g`. Memory and CPUs have no limit unless you set one. Processes and threads are now limited to 4096, also in existing profiles; `pids: unlimited` turns that off. Sidecars are not affected.

- [#50](https://github.com/yorch/ccpod/pull/50) [`00ef2c2`](https://github.com/yorch/ccpod/commit/00ef2c2d2cd8b394bb20d50d871e5ba15f7ea5e8) Thanks [@yorch](https://github.com/yorch)! - **Changes for existing profiles (security):** With `network.policy: restricted`, a sidecar that a project declares no longer starts unless `network.allow` in the profile lists its name. Until now it started, and only connections from the Claude container to it were blocked: the sidecar, which has unrestricted network access, could still connect to the Claude container and carry data out from there. This concerns only profiles with `allowProjectServices: true`.
  
  - Sidecars that are still running but not allowed are removed when the next session starts, also those that ccpod 0.11 started. Open sessions of the project lose them too. A sidecar of the profile itself is replaced once if ccpod 0.11 started it and you changed its configuration since; data that is not in a named volume is lost then.
  - Two services whose names differ only in upper and lower case are now an error, with any network policy: Docker's DNS ignores case, so one could answer for the other.

- [#50](https://github.com/yorch/ccpod/pull/50) [`00ef2c2`](https://github.com/yorch/ccpod/commit/00ef2c2d2cd8b394bb20d50d871e5ba15f7ea5e8) Thanks [@yorch](https://github.com/yorch)! - A team's config repo can now share more than Claude's own files. Put a `ccpod-shared.yml` next to `settings.json` in the repo (or in a local config directory) with any of `plugins`, `services`, `init`, `claudeArgs` and `permissions`, and everyone gets them with the next sync.
  
  - Your `profile.yml` wins, and `ccpod run` prints one line with what the file adds. `ccpod config show --explain`, `config validate`, `doctor` and `profile update` report it too.
  - Everything else, such as the image, network, SSH, auth and env, stays in `profile.yml`. Such keys in the file are ignored with a warning.
  - Shared sidecars cannot mount host paths, publish only on `127.0.0.1`, and use volumes of their own. Only `--model`, `--effort`, `--fallback-model` and `--verbose` can be shared as `claudeArgs`.
  - With `network.policy: restricted`, shared `init` and `plugins` are ignored unless you set `config.allowSharedSetup: true`, because they run before the filter starts. A shared sidecar starts only if its name is in `network.allow`.
  - Set `config.shared: false` to ignore the file. If your config repo already has a file of this name, ccpod now reads it.

### Patch Changes

- [#50](https://github.com/yorch/ccpod/pull/50) [`00ef2c2`](https://github.com/yorch/ccpod/commit/00ef2c2d2cd8b394bb20d50d871e5ba15f7ea5e8) Thanks [@yorch](https://github.com/yorch)! - A headless session that ends right after Ctrl-C now always returns the command's own exit code. Sometimes it was 130 instead.

- [#50](https://github.com/yorch/ccpod/pull/50) [`00ef2c2`](https://github.com/yorch/ccpod/commit/00ef2c2d2cd8b394bb20d50d871e5ba15f7ea5e8) Thanks [@yorch](https://github.com/yorch)! - With `network.policy: restricted`, a synced Claude config can no longer run code before the network filter starts. Plugin installs and `init` commands run before it, and Claude applied the `env` of `settings.json` to them, so whoever could push to a team's config repo could get around the filter. An earlier session could do the same through its saved settings. Most of Claude's settings and the saved MCP servers are now held back until the filter is up. Claude itself runs in its safe mode until then, without hooks, plugins and MCP servers. An `init` command cannot see or remove a saved MCP server any more. If a plugin install or `init` command needs a variable from `settings.json`, move it to `env:` in `profile.yml`. This needs the image of this release (`ccpod image pull`).

- [#50](https://github.com/yorch/ccpod/pull/50) [`00ef2c2`](https://github.com/yorch/ccpod/commit/00ef2c2d2cd8b394bb20d50d871e5ba15f7ea5e8) Thanks [@yorch](https://github.com/yorch)! - `ccpod prune` now also removes the MCP servers, MCP logins and settings that deleted projects left in `~/.ccpod/credentials/<profile>/`. The Claude login and other shared settings stay. ccpod records each project's path from this version on, so what a project saved before is kept until it has run once more. Prune says how many such projects there are, and where to read how to remove those of projects you have already deleted.
  
  Prune no longer takes a project for deleted when the directory above it is empty, as a mount point is while its drive is not mounted. It keeps the state, logins and plugins of such a project and names it.

- [#50](https://github.com/yorch/ccpod/pull/50) [`00ef2c2`](https://github.com/yorch/ccpod/commit/00ef2c2d2cd8b394bb20d50d871e5ba15f7ea5e8) Thanks [@yorch](https://github.com/yorch)! - - Error messages and warnings no longer pass escape sequences from a repo's `.ccpod.yml`, a shared config or Docker on to the terminal.
  - `ccpod config validate` finds the mistakes with `auth.viaProxy` that stop `ccpod run`.

## 0.11.0

### Minor Changes

- [#48](https://github.com/yorch/ccpod/pull/48) [`c63dcbb`](https://github.com/yorch/ccpod/commit/c63dcbbb6bf8eb358b93227d858e53834ea6f5fc) Thanks [@yorch](https://github.com/yorch)! - **Changes for existing profiles (security):** each project now has its own installed plugins. Before, all projects of a profile shared one volume, so code in one project could alter a plugin that the next project ran with its login.
  
  - **What you will notice:** the first `ccpod run` in each project installs the plugins listed under `plugins:` again. Plugins you installed by hand (`/plugin`) are not carried over, because they may have been altered: add them to `plugins:` in the profile, or install them again where you need them. Marketplaces you added yourself are not carried over either: add `claude plugin marketplace add <source>` to `init:` in the profile. ccpod reminds you once per profile.
  - **To keep sharing them,** set the new `pluginIsolation: per-profile` in the profile. Do so only if you trust all of its projects.
  - `ccpod plugins list` and `ccpod plugins update` act on the current project; the new `--all` covers every project of the profile. `ccpod plugins update --reset --all` also removes the old shared volume; stop its containers first (`ccpod down`, or `ccpod prune` for stopped ones).
  - `ccpod prune` also removes the plugins of projects whose directory no longer exists. It keeps the old shared volume and prints the command to remove it. `ccpod profile delete` removes all of the profile's plugins volumes.

- [#48](https://github.com/yorch/ccpod/pull/48) [`c63dcbb`](https://github.com/yorch/ccpod/commit/c63dcbbb6bf8eb358b93227d858e53834ea6f5fc) Thanks [@yorch](https://github.com/yorch)! - **Changes for existing profiles (security):** projects that share a profile no longer reach each other through the saved logins:
  
  - Code in the container can no longer read or change `~/.ccpod/credentials/<profile>`. This needs the image of this release; ccpod warns when yours is older (`ccpod image pull`, or `ccpod run --rebuild` for your own Dockerfile) and works with it as before.
  - MCP servers, MCP logins and other settings that a session saves now stay in that project. The Claude login, the account, onboarding and a few preferences remain shared. **`claude mcp add -s user` therefore no longer reaches the profile's other projects**; servers you added earlier still do, but you may have to sign in to them once per project. The docs (Persistent or Ephemeral Claude State) show how to give a server to all projects of a profile.
  - If you ran code you do not trust with a profile, check once what it may have left for the other projects: `jq '{mcpServers, env}' ~/.ccpod/credentials/<profile>/.claude.json`.

- [#48](https://github.com/yorch/ccpod/pull/48) [`c63dcbb`](https://github.com/yorch/ccpod/commit/c63dcbbb6bf8eb358b93227d858e53834ea6f5fc) Thanks [@yorch](https://github.com/yorch)! - **Profiles created by `ccpod init` and `ccpod profile create` are more restrictive.** Existing and installed profiles keep their settings.
  
  - **Network:** the wizard suggests a network filtered by host name, with a list of package registries, GitHub, GitLab and what Claude needs written to `profile.yml`. Other hosts are blocked, including web pages Claude tries to fetch. You can edit the list or choose full access instead.
  - **SSH:** the SSH agent is off unless you turn it on in full mode. The docs show how to use private repositories over HTTPS with a token.
  - When a session ends, ccpod names the hosts the filter refused (needs the image of this release: `ccpod image pull`).
  - An old copy of the official image is updated automatically when the profile filters by host name. Other start-up errors of the filter say how to fix them.
  - `ccpod init` without a terminal fails at once instead of hanging.
  
  **Changes for existing profiles with `network.policy: restricted`:**
  
  - The container can now reach the sidecars declared in the same profile without listing them in `network.allow`. If you kept one blocked on purpose, note that this no longer works. Sidecars declared by a project stay blocked unless listed; ccpod now warns and names what to add. Project service names with a dot are refused, because they could pass for an allowed internet host.
  - With `auth.type: api-key`, `platform.claude.com` is allowed. Without it, the first start of Claude Code failed.

## 0.10.0

### Minor Changes

- [#46](https://github.com/yorch/ccpod/pull/46) [`fb3e80a`](https://github.com/yorch/ccpod/commit/fb3e80af8e1127278f55272e6c7a858947038cf5) Thanks [@yorch](https://github.com/yorch)! - **Security:** a repo's `.ccpod.yml` can no longer steer Claude around the profile's protections. Before, it could turn off permission prompts, or make Claude send your API key or token to another server.
  
  - **`claudeArgs`**: only `--model`, `--effort`, `--fallback-model` and `--verbose` apply by default. Other flags are ignored with a warning, also restrictive ones such as `--disallowedTools`. If you trust your projects, set `allowProjectClaudeArgs: true` in the profile, or move the flags to the profile.
  - **`env`**: variables that configure Claude or the programs it starts (`CLAUDE_*`, `ANTHROPIC_*`, `GIT_*`, `BUN_*`, `XDG_*`, `NPM_CONFIG_*`, `PIP_*`, `UV_*`, `PYTHONPATH`, `PROMPT_COMMAND`, `EDITOR` and similar) are ignored with a warning. If your project sets a private package registry this way, move it to the profile or to a file such as `.npmrc`. Model names, `CLAUDE_CODE_EFFORT_LEVEL`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS` and the git author and committer still work. Set others in the profile's `env`.
  - **`merge: override`** no longer drops the profile's `init` commands or `claudeArgs` unless the profile lets projects set them.
  
  Headless runs still apply a repo's own `.claude/settings.json`, as `claude -p` does. Use `isolation: true` for repos you do not trust.

## 0.9.0

### Minor Changes

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - - Git works when the project is a linked worktree or a submodule: ccpod mounts the repository it belongs to, after checking that the repository really lists the project. Turn it off with `git.worktree: false`; profiles with `isolation: true` have it off unless they set it.
  - Commits in the container use your global git `user.name` and `user.email`. The repo's own config and `init` commands still win. Turn it off with `git.identity: false`.
  - `git gc` in the container no longer drops the host's other worktrees of the project.
  - The identity and the `git gc` fix need the image of this release: run `ccpod image pull`.

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - `network.filter: hostname` (with `policy: restricted`) filters outbound traffic by host name instead of IP address, and blocks DNS lookups as a way out. HTTP and HTTPS go through a small proxy inside the container; everything else is blocked, including SSH. `allow` also takes `*.example.com` and `host:port` there. The default stays `address`.
  
  This needs the new image: ccpod refuses to start on one without support, and `ccpod run --rebuild` updates it. Profiles with their own copy of the official Dockerfile need `ccpod image init --force` first.

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - - `ccpod run --session <name>` runs another session of the same project next to the default one, in its own container. `shell`, `exec`, `logs` and `down` take `--session` too, and `ccpod ps` shows the name. Ports another session already publishes are left out with a warning.
  - Headless runs get a container of their own, removed when they end. They no longer fail while a session is open, and several can run at once. Use `--session <name>` to keep the container for `ccpod logs`.
  - `ccpod shell` and `ccpod exec` without a running session no longer share a container, so one ending does not end the other.
  - Ctrl-C during a headless run reaches Claude as SIGINT, and ccpod always exits with 130.
  - Runs started at the same time no longer race to create the sidecars, and a failed first sidecar start no longer leaves its network behind.
  - Sessions of one project that overlap no longer overwrite each other's folder trust, MCP servers and settings in `.claude.json`. This needs the image of this release: run `ccpod image pull`.

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - - `ccpod plugins update` now updates the installed plugins; `--reset` still removes them all.
  - SSH agent forwarding also provides your `known_hosts` (read-only), so git over ssh no longer stops at an unknown host. It works when ccpod runs as root, and on macOS it uses the socket that Docker Desktop, OrbStack and Colima provide. A root host and Docker Desktop need the new image: run `ccpod image pull`.
  - Projects whose path contains `:` can be mounted.
  - `ccpod down --all` asks before stopping running containers of other projects when used in a terminal; `--force` skips the question.
  - An existing `DOCKER_SOCKET_PATH` takes precedence over an installed OrbStack.
  - A project service that replaces a profile service of the same name now warns which settings are lost.
  - `.git` directories nested in a profile's config are no longer copied into the container.
  - Downloads by `profile install` and `image init` time out instead of hanging, and the quick setup says that it forwards your SSH agent.

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - - New `auth.type: oauth-token`: use a long-lived token from `claude setup-token` (env var or `tokenFile`). It needs no refresh, which suits headless runs and several containers at once.
  - New `ccpod state isolate`: switches an older profile whose projects share one history to `stateIsolation: per-project`, and copies the history to a project you choose. The original is kept. Affected profiles are mentioned once at start and in `ccpod doctor`.
  - Prompt history (up arrow, `Ctrl+R`) is kept with the rest of the persistent state. This needs the image of this release: run `ccpod image pull`.
  - The project `CLAUDE.md` no longer reaches Claude twice. With `claudeMd: override`, only the project's is used, as before. Relative `@imports` in it work, and it cannot import files from outside the project without Claude asking you.

### Patch Changes

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - - The merged-config cache follows file contents instead of modification times: a `git checkout` of your config no longer rebuilds it, and making a hook executable is picked up.
  - `ccpod image init` errors carry the same `error:` prefix as every other command.

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - `ccpod plugins list` and `plugins update --reset` now report an unreachable Docker instead of claiming there is no plugins volume, and `plugins list` exits non-zero when the volume cannot be read instead of showing it as empty.

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - Plugins listed in a profile are enabled on every run. They were only active in the container that installed them, and silently off afterwards. This needs the image of this release: run `ccpod image pull`.

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - `ps`, `logs`, `down`, `state clear` and `prune` work with the `podman` CLI, and a profile whose `config.path` contains the temp directory gets a clear error.

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - - `ccpod image pull` gets the newest image; it did nothing when a copy existed. `ccpod run` warns when the official image on this machine is older than ccpod.
  - A session that leaves `.claude.json` empty or cut short no longer overwrites the saved one.
  - `ccpod down` stops a container that starts while it runs.
  - A FIFO or socket in a profile's config directory is skipped instead of hanging the run.

- [#44](https://github.com/yorch/ccpod/pull/44) [`e7d9be3`](https://github.com/yorch/ccpod/commit/e7d9be369a02ed9f71f394f08a67c7bcdd16307e) Thanks [@yorch](https://github.com/yorch)! - - Security: ccpod refuses a per-project state directory that is a symbolic link. While projects shared one state directory, code in a container could plant one, and after a switch to `stateIsolation: per-project` the next run mounted its target read-write.
  - A project's `.ccpod.yml` cannot set any `ANTHROPIC_*_BASE_URL`, also for providers added later, or `ANTHROPIC_UNIX_SOCKET`.

## 0.8.0

### Minor Changes

- [#43](https://github.com/yorch/ccpod/pull/43) [`c767525`](https://github.com/yorch/ccpod/commit/c767525f5825760807e67b5570a266c5c74336a7) Thanks [@yorch](https://github.com/yorch)! - Config mistakes and CLI typos are now reported instead of silently ignored.
  
  - Unknown keys in `profile.yml` and `.ccpod.yml` print a warning with a suggestion, and fail `ccpod config validate`. Previously `netwrok:` or `polcy: restricted` loaded as the unrestricted default.
  - Unknown flags are errors. `ccpod prune --dryrun` used to delete for real.
  - Errors are one line that names the file, not a stack trace. `ccpod help [command]` works, and Ctrl+C at a prompt says "Cancelled.".
  - A relative `config.path` is resolved against the profile directory. It used to be resolved against the current directory, so the project being opened could supply the trusted profile config.
  - A local profile without `config.path` reads `config/` in the profile directory when it exists, and ccpod warns when the config directory is missing.
  - Overwriting a profile moves its `config/` to `config.bak-<timestamp>`.
  - `.git` from git-sourced profiles is no longer copied into the container; it could contain a token from the remote URL.
  - Git-sourced profiles work when your git config uses `insteadOf` rewrites.
  - Only loopback URLs in `.mcp.json` publish a port on the host.
  - A `null` in a project's `.claude/settings.json` can no longer erase the profile's permissions.
  - `profile install` accepts `../path`, bare file names and GitLab raw/blob links, and fails clearly without a terminal.
  - `ccpod doctor` fails when the profile's Dockerfile is missing.

- [#41](https://github.com/yorch/ccpod/pull/41) [`34ebc64`](https://github.com/yorch/ccpod/commit/34ebc64924ae2ce09e66c664f596dbd57d32e54f) Thanks [@yorch](https://github.com/yorch)! - Full-codebase review fixes (security, bugs, UX, docs).
  
  Security:
  - `auth.keyFile` now rejects any symlink below `~/.ccpod` and non-regular files. The credentials directory is writable from the container, so a planted symlink could previously make another profile's credentials be injected as the API key.
  - The entrypoint refuses symlinked credential sources and replaces (rather than follows) symlinked destinations; the init wizard does the same on the host.
  - `.credentials.json` and `.claude.json` are never copied into `/ccpod/config` (e.g. when `config.path` points at `~/.claude`), even in proxy auth mode.
  - Env values containing CR/LF are refused when the key could steer the Docker CLI itself (`HOME`, `PATH`, `XDG_*`, `*_PROXY`, …), which also covers sidecar env.
  - Project sidecars can no longer mount `ccpod-*` named volumes, only publish on `127.0.0.1`/`[::1]`, and service names and images are validated.
  - `network: restricted` containers now start with `no-new-privileges`.
  - `profile install` risk summary now also lists image, Dockerfile, claudeArgs, plugins, ports, config.path, permissive permissions, restricted allow-lists and key files; sources starting with `-` are rejected.
  - `ccpod run --file` resolves symlinks and checks containment; a project `CLAUDE.md` symlink is honoured only when it stays inside the project.
  
  Bug fixes:
  - The entrypoint waits for Claude to exit before copying credentials back, keeps stdin attached, and classifies hostnames with 3+ dots correctly in the restricted allow-list.
  - The local image tag now also hashes `entrypoint.sh` and the ccpod version, so upgrades rebuild.
  - Proxy auth: a symlinked credential file is refused before a refresh token is consumed, malformed `expires_in` is rejected, a failed start cleans up, shutdown waits for an in-flight refresh, and Keychain write errors no longer include the credential.
  - `ccpod update` refuses to run from `bun run dev` and has network timeouts; `install.sh` stages downloads in a private temp directory.
  - `ccpod profile update` fails when the git sync fails; `down` exits non-zero on failures; `config get/set` ignore prototype keys; `config validate` runs the same merge as `run`; empty `.ccpod.yml` is accepted; extra positionals to `shell`/`exec` are rejected; no wizard is launched in non-interactive runs; the update notice goes to stderr (TTY only).
  
  Docs and CI: fixed the invalid demo cast (raw ESC bytes broke the homepage player), corrected network/DNS, storage, runtime-detection and migration docs, improved website contrast, reduced-motion and footer/table accessibility, and added least-privilege permissions to CI.
  
  Upgrade notes:
  - If you relied on `config.path: ~/.claude` to carry OAuth credentials into the container, they are no longer copied. Run `ccpod init` or set `auth.type` (`oauth`, `api-key` or `proxy`) on the profile.
  - A headless `ccpod run --file`/prompt with no default profile now errors with a pointer to `ccpod init` instead of launching the wizard.
  - Profiles that build from a Dockerfile rebuild once after each ccpod upgrade (the local image tag now includes the ccpod version); old `ccpod-local-*` tags are not pruned automatically.
  - Not done (follow-ups): SHA-pinning the remaining third-party GitHub Actions (could not be resolved offline), aligning CI/release Bun versions with `engines`, root-only credentials mount, and entrypoint integration tests.

- [#43](https://github.com/yorch/ccpod/pull/43) [`c767525`](https://github.com/yorch/ccpod/commit/c767525f5825760807e67b5570a266c5c74336a7) Thanks [@yorch](https://github.com/yorch)! - Container runtime, sidecar and untrusted-repository fixes.
  
  Security:
  - A project's `.claude/` is no longer merged into the user-level config. Its `env`, hooks and permissions applied before Claude Code asked whether to trust the folder, so a cloned repo could redirect API traffic. Claude still reads `/workspace/.claude` itself, under its own trust prompt.
  - Trusting one project no longer trusts every project of the same profile. You are asked once more per project after upgrading; MCP servers you added are kept.
  - `isolation: true` now also stops Claude from reading the project's own settings, skills and `CLAUDE.md`.
  - `auth.type: proxy` on Linux listens on the Docker bridge address only. It listened on all interfaces whenever no other container was running.
  - A git-sourced profile cannot use symlinks to read files outside its checkout.
  
  Sidecars:
  - Services are reachable by name (`db`), as documented.
  - A second `ccpod run` reuses running sidecars instead of failing with a name conflict.
  - Networks are per profile and project, so two profiles can both declare `db`. `ccpod prune` removes the old ones.
  
  Upgrading: run `ccpod down --all` first. A container started from a subdirectory by an older version is not found by project any more, and per-project history from such a directory stays under its old name.
  
  Running:
  - Running from a subdirectory of a project with a `.ccpod.yml` mounts the whole project and starts in that subdirectory (never above the git repository you are in). ccpod prints the mounted directory. `down`, `logs`, `state clear` and `config show` follow the same rule.
  - Headless output on stdout is only Claude's answer, piped stdin reaches Claude, prompts may start with `-`, and options such as `-- --model opus` work together with a prompt.
  - An unquoted prompt (`ccpod run fix the tests`) is an error instead of running `fix`.
  - Reattaching warns when the options or config changed since the container started.
  - Closing the terminal stops a proxy-mode container.
  - `--rebuild` really rebuilds (fresh base image, no layer cache).
  - The same host port in the profile and `.mcp.json` no longer breaks startup.
  - Running as root uses the project owner's uid, or warns when the project belongs to root.
  
  Auth and state:
  - Credentials are written back only when the session changed them, never over a newer login, and with the right owner. `ccpod shell` and `exec` save them too.
  - `network: restricted` allows the hosts Claude itself needs, allows IPv4 as well as IPv6 addresses, and reports hosts that do not resolve.
  - Proxy mode no longer repeats onboarding on every start, and the `permissive` preset no longer asks for confirmation every time.
  - File history, plans and tasks are kept with the rest of the state. New profiles default to `stateIsolation: per-project`; existing ones are unchanged.
  - Changing `config.ref` takes effect at once, also with `sync: daily` or `pin` (from the second run after upgrading).
  
  Other: `prune --dry-run` reports everything a real run would remove, `prune` exits non-zero on failures, `profile delete` also refuses while a container is paused, plugin and init failures are shown, and `ps` no longer cuts container names.

### Patch Changes

- [#43](https://github.com/yorch/ccpod/pull/43) [`c767525`](https://github.com/yorch/ccpod/commit/c767525f5825760807e67b5570a266c5c74336a7) Thanks [@yorch](https://github.com/yorch)! - **Security:** the compiled `ccpod` binary no longer loads `bunfig.toml` or `.env` from the directory it is run in. Earlier binaries did, so running any `ccpod` command inside a malicious repository could execute code on the host or redirect the Docker client. Upgrade before using ccpod in a repository you do not trust.

- [#43](https://github.com/yorch/ccpod/pull/43) [`c767525`](https://github.com/yorch/ccpod/commit/c767525f5825760807e67b5570a266c5c74336a7) Thanks [@yorch](https://github.com/yorch)! - Updated all dependencies and toolchains: simple-git 4, @inquirer/prompts 10, chalk 6, zod 4.6, yaml 2.9, TypeScript 7 and Biome 2.6, plus Astro 7 and Starlight 0.43 for the website. The container image now ships Node 26 LTS, Bun 1.5 and uv 0.14. CI and release builds use one Bun version (`.bun-version`), and every GitHub Action is pinned to a commit SHA.

## 0.7.3

### Patch Changes

- [#39](https://github.com/yorch/ccpod/pull/39) [`d719c84`](https://github.com/yorch/ccpod/commit/d719c84f08e4bddf6bc28de9a4eeaf405b721f47) Thanks [@yorch](https://github.com/yorch)! - Fix a proxy refresh-lock livelock and other follow-up review findings.
  
  - The auth proxy now bounds credential read-back reconciliation instead of retrying forever while holding the cross-process refresh lock. When the store cannot be verified it keeps serving the refreshed token from memory and warns, remembers every consumed generation so a lagging store can never resurrect one, and `stop()` waits on its own bounded budget.
  - A second Ctrl+C in proxy mode exits instead of being ignored, and synchronously (bounded) removes any container the process still owns — including one whose `docker create` had not returned yet, found through its cidfile — so a forced exit cannot orphan it.
  - Multi-line forwarded env values (PEM blobs, JSON credentials) work again: values containing CR/LF fall back to a bare `-e KEY` read from the Docker CLI's own environment instead of hard-failing, while NUL stays rejected. Private env-file directories are PID-tagged, and dead-owner leftovers from SIGKILL are reclaimed on the next start.
  - Profile config sync no longer blocks on untracked files or a trailing-slash remote spelling, while still refusing `.git`-suffixed, scp-style, and ssh-URL spellings that can name different repositories; a reset that would overwrite an untracked file, directory, or ignored path is refused, and the error names the path to remove for a re-clone.
  - Proxy runs say when a detached container is being stopped, and a container already in `removing` no longer turns cleanup into an error.
  - `ccpod doctor` reports non-secret locations and the first line of a daemon error, with credentials embedded in a remote daemon URL redacted before any truncation; `ccpod logs` prints each container header directly before that container's logs; `ccpod state clear` is no longer blocked by running sidecars (they never mount state).
  - Keychain fallback parsing decodes hex-encoded and quote-containing accounts, and credential-store read failures report a non-secret reason code.

## 0.7.2

### Patch Changes

- [#36](https://github.com/yorch/ccpod/pull/36) [`f022615`](https://github.com/yorch/ccpod/commit/f022615a4db3aef9a4023cd0ed812a331f55d5f0) Thanks [@yorch](https://github.com/yorch)! - Harden config, OAuth, Docker env transport, and updater lifecycles; add config explanations, container logs, health-aware sidecar readiness, and passive diagnostics.

## 0.7.1

### Patch Changes

- [#34](https://github.com/yorch/ccpod/pull/34) [`b352fc4`](https://github.com/yorch/ccpod/commit/b352fc4c473353f45abd930ec7b61de674a73946) Thanks [@yorch](https://github.com/yorch)! - Fix `ccpod run -- <claude flags>`: the first token after `--` was also taken as a headless prompt, so `ccpod run -- --verbose` went headless and passed the flag twice. The prompt now comes only from arguments before `--`, and everything after it is forwarded to `claude` (an inline prompt still cannot be combined with bare positional values after `--`, e.g. `--model opus`). The container image now pins `uv` and `bun` versions, and `AuthProxy` token refresh, 401 retry and write-back are covered by tests.

## 0.7.0

### Minor Changes

- [#33](https://github.com/yorch/ccpod/pull/33) [`13c321d`](https://github.com/yorch/ccpod/commit/13c321d6c7f981e5cbe25edd97fdbe27b9bed4dc) Thanks [@yorch](https://github.com/yorch)! - Security hardening, bug fixes, and new commands from a full code review ([#29](https://github.com/yorch/ccpod/issues/29)).
  
  **Security**
  - Project `.ccpod.yml` `env` can no longer set `PATH`/`HOME`/`LD_*`/`DYLD_*`/`BASH_ENV` and similar; bare host-var forwarding from project env now only works for variables the profile lists in its new `allowProjectEnvForward`.
  - Symlinked project `.claude/`, `CLAUDE.md`, and `settings.json` are rejected, and `post-init.sh` is never copied (it bypassed `allowProjectInit`).
  - The docker binary is resolved to an absolute path, entrypoint root commands use a fixed root `PATH`, and `/ccpod/credentials` is no longer chowned.
  - A project-selected profile needs a one-time remembered approval (`~/.ccpod/trusted-projects.json`).
  - `image.dockerfile` relative paths resolve against the profile directory, so a cloned repo's Dockerfile is never built with the profile's credentials.
  - Auth proxy hardening: constant-time sentinel check, bind to the bridge gateway on Linux, upstream stream error handling, port-scoped firewall rule, no reattach in proxy mode.
  - `profile install` now shows a "This profile:" summary and asks for confirmation for every source type (local file and pasted base64 included, not just git and url), and accepts `--force` as an alias for `--yes`.
  - `ccpod shell` uses its own container; `install.sh` aborts on unverifiable downloads.
  
  **New**
  - `ccpod doctor`, `ccpod exec`, `ccpod profile edit`, `--json` on list commands, and a `--yes` alias.
  
  **Fixes**
  - `--no-state`, headless mode (`claude -p`), `prune` no longer deleting history of live projects, `down`/`state clear` failing closed when docker is unreachable, `down --all --profile`, `claudeMd: override` wiping the profile CLAUDE.md, git sync offline fallback and SHA refs, multi-binding ports, `DOCKER_HOST` and rootless Docker, repeatable `--env`, Linux host-uid remap, rootless Docker, the `mountSshDir` path, and lowercased image tags (which can trigger a one-time rebuild).
  
  **Behavior changes**
  - Project `env` bare names, project-chosen profiles, and relative `image.dockerfile` now need the new opt-ins or one-time approval.
  - `--file` now means "read the prompt from this file" (it was forwarded to `claude --file`).
  - `ccpod profile delete` now requires the profile name, refuses while the profile has running containers, fails closed when docker is unreachable, and removes the profile's `ccpod-plugins-<profile>` volume.
  - A profile's identity is its directory name; a differing `name:` in `profile.yml` is overridden with a warning.
  - On Linux the entrypoint remaps the container user to the host uid/gid, so bind-mounted files keep host ownership. Per-project state dirs get a `.ccpod-project` marker that `prune` uses to avoid deleting state for live projects.
  - `ccpod config show` marks ignored project env entries.
  - `ccpod state clear <name>`, `image build <name>`, etc. now error instead of silently using the default profile; use `--profile`.

### Patch Changes

- [#28](https://github.com/yorch/ccpod/pull/28) [`c50b1c9`](https://github.com/yorch/ccpod/commit/c50b1c942705d889f6c0d1b859a8f141b21be8e4) Thanks [@yorch](https://github.com/yorch)! - Move releases to a Changesets-driven, PR-gated flow: merging the generated version PR builds the binaries, attests their provenance, publishes the GitHub release, and pushes the versioned Docker image.

- [#32](https://github.com/yorch/ccpod/pull/32) [`1dd5647`](https://github.com/yorch/ccpod/commit/1dd5647387616224f710abd40e127fba13e5d6ef) Thanks [@yorch](https://github.com/yorch)! - Fix the generated version PR being empty: Changesets now versions the private `ccpod` package.

- [#31](https://github.com/yorch/ccpod/pull/31) [`bf6cca7`](https://github.com/yorch/ccpod/commit/bf6cca77e486728db1db843eea697601ed04b0db) Thanks [@yorch](https://github.com/yorch)! - Fix the release workflow failing on ordinary merges to `main` after a version has already been released.

- [#33](https://github.com/yorch/ccpod/pull/33) [`13c321d`](https://github.com/yorch/ccpod/commit/13c321d6c7f981e5cbe25edd97fdbe27b9bed4dc) Thanks [@yorch](https://github.com/yorch)! - Expand a leading `~` in a profile's `config.path` ([#26](https://github.com/yorch/ccpod/issues/26)), and set `meta.name` on all commands so usage output no longer shows the internal bunfs path.
