---
title: "CLI Reference: Every Command and Flag"
description: "Every ccpod command and flag: run, shell, exec, doctor, init, update, profile, plugins, image, config, ps, logs, down, prune, state."
---

`ccpod` is a single binary. All commands accept `--help`.

Profile selection is uniform: commands that act on a profile take `--profile <name>` (default: the project's `.ccpod.yml` `profile:`, else `default`), except the `ccpod profile …` management commands, which take the profile name as an argument. An unknown flag is an error, with a suggestion when it looks like a typo. Passing a stray positional to a command that does not accept one (for example `ccpod shell foo` or `ccpod exec ls`) is an error rather than being silently ignored. When a newer release exists, the update notice is printed to stderr (and only on a TTY), so piped stdout such as `ccpod config show --json | jq` stays clean. Confirmation prompts can be skipped with `--force` or `--yes` (`-y`) wherever they exist.

## `ccpod run`

Start an interactive Claude session, or run a single headless prompt. The project is mounted at `/workspace`: the nearest parent directory with a `.ccpod.yml` (never your home directory, and not above the git repository you are in), otherwise the current directory. Claude starts in the subdirectory you ran ccpod from. `shell`, `exec`, `down`, `logs`, `state clear` and `config show` find the project the same way.

```sh
ccpod run                              # interactive session, default profile
ccpod run "fix all lint errors"        # headless: inline prompt text
ccpod run --file prompt.txt            # headless: prompt read from a file
ccpod run --profile team               # use a specific profile
ccpod run --env KEY=VALUE              # set/override an env var (repeatable)
ccpod run --rebuild                    # pull the base image and rebuild without cache, or repull
ccpod run --no-state                   # force ephemeral state for this run
ccpod run --resume <session-id>        # resume a previous Claude session
ccpod run --session docs               # a second session next to the default one
ccpod run -- --dangerously-skip-permissions   # pass flags directly to claude
```

### Headless mode

An inline prompt or `--file` starts a non-interactive run: ccpod reads the prompt (for `--file`, from the host, relative to the project directory — absolute paths and `..` are rejected, symlinks are resolved and must stay inside the project, and the target must be a regular file; max 100,000 bytes) and runs `claude -p -- "<prompt>"`, streaming Claude's output to stdout. ccpod's own messages go to stderr, and piped stdin reaches Claude (`git diff | ccpod run "review this"`). Quote a prompt of several words; `ccpod run fix the tests` is an error. Flags after `--` are forwarded too, so `ccpod run --file task.md -- --output-format json` works for CI. If no `default` profile exists and the run is non-interactive (no TTY, or a headless prompt), ccpod errors with a pointer to `ccpod init` instead of launching the setup wizard. Headless runs need working auth up front (an API key, a saved OAuth login, or host OAuth credentials for `auth.type: proxy`) because there is no prompt to recover from a missing one. `--file` and an inline prompt are mutually exclusive.

Everything after `--` is forwarded verbatim to the `claude` command inside the container and appended after any `claudeArgs` declared in the profile or project config. The prompt is only ever taken from arguments *before* `--`, so both can be used together: `ccpod run "fix it" -- --model opus`. An interactive run needs a terminal; passing Claude's own `-p` after `--` counts as headless.

Each headless run gets a container of its own, removed when it ends, so it works while a session is open and several can run at once. To keep the container (for `ccpod logs`), name it with `--session <name>`.

Ctrl-C reaches Claude as SIGINT, and ccpod exits with 130. If Claude has not ended after 5 seconds, ccpod stops the container. A second Ctrl-C exits right away.

### Reattaching

Running `ccpod run` again for a project whose container is still running reattaches to it. The container keeps the options it was started with; if they or the config changed since, ccpod says so, and `ccpod down` applies them on the next run. With `auth.type: proxy` or `auth.viaProxy` this is refused: the container's auth proxy belongs to the `ccpod run` process that started it, so run `ccpod down` first, or start another session next to it with `--session`. Detaching (Ctrl-P Ctrl-Q) from a proxy-mode session leaves a container that can no longer reach the API; ccpod warns when that happens.

### Parallel sessions

`ccpod run --session <name>` runs another interactive session of the same project and profile in its own container. Running it again with the same name reattaches to it, as above. Names have up to 32 letters, digits, `-` and `_`.

```sh
ccpod run                        # the default session
ccpod run --session docs         # another one, in a second terminal
ccpod shell --session docs       # a shell in its container
ccpod down --session docs        # stop only that one
```

All sessions work on the same project directory, saved state, plugins and sidecars. A port that another session of the project already publishes is left out, with a warning, for as long as that container lives; this includes headless runs. With `auth.type: oauth`, each container holds a copy of the login; changes are merged when a session ends, but if one refreshes the login, another long-running one may have to sign in again. `auth.type: proxy` avoids that.

This name is unrelated to the session ID that `--resume` takes.

### Resuming sessions

When an interactive session ends, ccpod prints:

```
To resume a session: ccpod run --resume <session-id>
```

Copy the session ID from Claude's exit output and pass it to `--resume`. Session files are only preserved when the profile uses `state: persistent`, so the hint is only printed then.

## `ccpod shell`

Open an interactive shell in the container without starting Claude. Useful for debugging mounts, testing MCP servers, or inspecting the merged config.

```sh
ccpod shell                    # open /bin/bash
ccpod shell --profile team     # use a specific profile
ccpod shell --env KEY=VALUE    # set/override an env var
ccpod shell --no-state         # force ephemeral state
ccpod shell --rebuild          # force image rebuild or repull
ccpod shell --session docs     # use the container of `ccpod run --session docs`
```

`ccpod shell` takes no positional arguments; use `ccpod exec -- <command>` to run a command.

If a container for this project/profile is already running (e.g. Claude is active), `ccpod shell` exec's into it with `docker exec -it` — a second shell alongside the running session. Otherwise it starts a container of its own, `ccpod-<profile>-<hash>-shell-<id>`, which is removed when the shell ends. `--session <name>` picks a named session, which must be running. A shell container does not publish the project's ports.

:::note
The target image must have `/bin/bash`. Alpine-based images typically only have `/bin/sh` and will fail. The official ccpod image always includes bash.
:::

## `ccpod exec`

Run a one-off command in the project container and exit with its status — the non-interactive sibling of `ccpod shell`.

```sh
ccpod exec -- ls -la /workspace
ccpod exec --profile team -- npm test
ccpod exec -- cat /workspace/package.json | jq .name   # stdout stays clean for piping
```

Everything after `--` is the command; anything before `--` that is not a flag (for example `ccpod exec ls`) is rejected rather than dropped. It uses the same container selection as `ccpod shell` (exec into the running container, else one of its own, so commands running at the same time do not affect each other); flags are `--profile`, `--session`, `--env`, `--rebuild`, and `--no-state`. Setup progress is printed to stderr so stdout contains only the command's output. The command runs as the `node` user. `--env`, `--no-state` and `--rebuild` only take effect when a new container is started; if ccpod attaches to one that is already running it warns that they were ignored.

## `ccpod doctor`

Passively checks local runtime configuration, project/profile config validity, credential-source presence (not credential contents), image configuration, what a `ccpod-shared.yml` adds, and profile sync freshness. Checks name the paths and runtime locations they inspected (profile directory, project config path, daemon socket/host); nothing secret is read. It does not contact Docker unless you pass `--probe`; that read-only daemon probe has a 5-second timeout and reports the first line of any daemon error. `--json` prints the check summary, and the command exits non-zero if any check fails.

```sh
ccpod doctor
ccpod doctor --profile team
ccpod doctor --probe --json
```

## `ccpod init`

First-run setup wizard. Detects the container runtime, then offers two modes:

- **Quick** — asks for auth and network access; everything else (state, SSH, image) uses sensible defaults.
- **Full** — walks through all options: auth, config source, network policy, session state, SSH forwarding, and Docker image (official / custom registry / build your own).

```sh
ccpod init
ccpod init --profile team      # create a named profile
```

The suggested network is [filtered by host name](../../features/network/#what-the-wizard-writes), with a list of common developer hosts. Full mode also offers a filter by address; both offer full access. The SSH agent is off unless you turn it on in full mode. `ccpod profile create <name>` asks the same questions. Both need a terminal.

Re-run at any time to add another profile. Existing profiles do not change. The generated `profile.yml` is fully annotated — all fields can be edited by hand after setup (or with `ccpod profile edit`).

## `ccpod update`

Update ccpod to the latest release.

```sh
ccpod update                   # download, verify (SHA-256) and replace the current binary
```

Checks GitHub releases for the latest version. If permission denied, run with `sudo ccpod update`. It refuses to run unless ccpod is a compiled release binary (for example it will not overwrite the Bun runtime under `bun run dev`); update a source checkout with git instead. Release metadata and download requests have network timeouts.

## Profile commands

```sh
ccpod profile create <name>         # interactive create, same as `ccpod init --profile <name>`
ccpod profile list [--json]         # show all profiles
ccpod profile edit <name>           # edit profile.yml in $EDITOR, validated before saving
ccpod profile update <name>         # force-pull git config (resets sync lock; exits non-zero if the sync fails)
ccpod profile delete <name>         # delete config, credentials, state and plugins volumes
ccpod profile install <source>      # install a profile from git, URL, file, or base64
ccpod profile export <name>         # print base64-encoded profile for sharing
```

### `ccpod profile edit <name>`

Opens `profile.yml` in `$VISUAL` / `$EDITOR` (default `vi`) on a private copy. The real file is replaced only if the result parses, passes validation, and keeps the same `name`; otherwise you can re-edit or discard.

### `ccpod profile delete <name>`

Removes `~/.ccpod/profiles/<name>/`, `~/.ccpod/credentials/<name>/`, `~/.ccpod/state/<name>/` and the plugins volumes of all its projects. Refuses while the profile has running or paused containers (`ccpod down --profile <name>` first). Prompts for confirmation unless `--force` / `--yes` is given.

### `ccpod profile install <source>`

Installs a profile from any source — auto-detected:

| Input | Detected as |
|-------|-------------|
| `https://github.com/...`, `https://gitlab.com/...`, `https://bitbucket.org/...`, any `http(s)://...` ending in `*.git`, `git@...`, `git://...`, or `ssh://...` | Git repo (clones, reads `profile.yml` at root) |
| `https://...` (other) | Raw URL fetch |
| `/path/...`, `./path/...`, `~/...` | Local file |
| Anything else | Base64-encoded profile string |

Git and URL sources ask for confirmation before fetching. Sources beginning with `-` are rejected (they would be parsed as git options). After parsing, ccpod lists anything notable the profile enables — init commands, sidecar images, a non-default image or local Dockerfile, extra `claudeArgs`, plugins, published ports, `config.path`, a config repo, `config.allowSharedSetup`, the permissive permissions preset, `security.privileges: docker`, plugins shared between projects, restricted-network allow-lists, `auth.keyFile`, literal env vars, an `ANTHROPIC_BASE_URL` that sends prompts and the credential elsewhere, a `~/.ssh` mount, unrestricted network, `allowProject*` trust flags — and asks you to confirm before writing it. `--yes` (`-y`) skips both prompts. If a profile with the same name already exists, you're prompted to overwrite, rename, or cancel.

### `ccpod profile export <name>`

Prints a base64-encoded string of the profile to stdout. Pipe it anywhere:

```bash
ccpod profile export myprofile | pbcopy   # copy to clipboard
ccpod profile export myprofile > shared.txt
```

To install from the string on another machine:
```bash
ccpod profile install <paste-string-here>
```

## Plugin commands

```sh
ccpod plugins list [--profile <name>] [--all] [--json]   # list the plugins of this project
ccpod plugins update [--profile <name>] [--all]          # update the installed plugins
ccpod plugins update --reset [--profile <name>] [--all]  # remove the plugins volume (reinstalled on next run)
```

Each project has its own plugins (see [`pluginIsolation`](../../profiles/configuration/#pluginisolation)), and these commands act on those of the current one. `--all` covers every project of the profile. `list --all` and `update --reset --all` also include volumes that the profile's current `pluginIsolation` leaves unused, such as the shared one of ccpod 0.10 and older.

`plugins update` refreshes the plugin marketplaces and runs `claude plugin update` for every installed plugin, in a temporary container of the profile's image. That container gets the profile's `env` and SSH access (for private marketplaces), but not your project or Claude login. Restart running sessions to use the new versions; the command exits non-zero if any update fails. With `--reset`, the volume is removed and every plugin listed under `plugins:` in the profile is reinstalled on the next `ccpod run`.

## Image commands

```sh
ccpod image init [--profile <name>]    # download Dockerfile into profile dir for customization
ccpod image build [--profile <name>]   # build from profile's dockerfile
ccpod image pull [--profile <name>]    # pull (or update) the profile's image
```

### `ccpod image init`

Downloads the official ccpod Dockerfile and the scripts it copies in (`entrypoint.sh`, `egress-proxy.mjs`) to `~/.ccpod/profiles/<profile>/` and sets `image.dockerfile` in `profile.yml`.

**Flags:**
- `--from <url>` — download from a custom URL instead of the official Dockerfile
- `--force` — overwrite existing Dockerfile
- `--profile <name>` — target profile (defaults to current project's profile or `default`)

### `ccpod image build`

Build a local Docker image from the profile's Dockerfile. A relative `image.dockerfile` is resolved against the profile directory (never the project); `--dockerfile` paths are relative to the current directory.

**Flags:**
- `--apply` — update `profile.yml` `image.use` to the built tag after build
- `--dockerfile <path>` — Dockerfile path (overrides profile's `image.dockerfile`)
- `--tag <tag>` — custom image tag (overrides auto-generated `ccpod-local-<profile>-<hash>:latest`)
- `--profile <name>` — target profile (defaults to current project's profile or `default`)

The auto-generated tag hashes the Dockerfile, any `entrypoint.sh` and `egress-proxy.mjs` next to it or in the build context, and the ccpod version, so profiles that build from a Dockerfile rebuild once after each ccpod upgrade (old `ccpod-local-*` tags are not pruned automatically). If `image.dockerfile` is set, `image.use` is ignored at run time and the tag is recomputed from the Dockerfile; `--apply` warns about this.

After editing the Dockerfile, run `ccpod image build --apply` to build and activate it.

### `ccpod image pull`

Downloads the newest version of the profile's image. ccpod never does this on its own, so run it after upgrading ccpod; `ccpod run` warns when the official image on this machine is too old. If the pull fails, a local copy is kept.

**Flags:**
- `--force` — fail if the pull fails, even if there is a local copy
- `--profile <name>` — target profile

## Lifecycle commands

```sh
ccpod ps [--all] [--profile <name>] [--json] [--details]  # list ccpod containers
ccpod logs [--tail <n|all>] [--follow] [--all] [--profile <name>] [--service <name>] [--session <name>]
ccpod down [--all] [--force] [--profile <name>] [--session <name>]  # stop + remove containers (and sidecars)
ccpod prune [--dry-run] [--force] [--profile <name>]
ccpod state clear [--profile <name>] [--all] [--force]
```

### `ccpod ps`

Lists ccpod containers (running only by default). `--all` includes stopped ones, `--profile` filters, and `--json` prints a machine-readable array with inspected lifecycle fields. `--details` adds exit code and health status to the human-readable output.

### `ccpod logs`

Shows logs for containers belonging to the current project and selected profile. Use `--all` for all projects, `--service <name>` to select a sidecar, `--session <name>` to select a named session, `--tail <n|all>` (default `100`) to bound output, and `--follow` to stream. Logs can contain application secrets; ccpod prints a warning before streaming them.

```sh
ccpod logs
ccpod logs --tail 200 --service postgres
ccpod logs --all --follow --profile team
```

### `ccpod down`

Stops and removes the containers for the current project (matched by the `ccpod.project` label, which holds the project hash of the resolved project path; run it from the project directory). A container that is already gone is reported as such; any other stop/remove failure sets a non-zero exit code. `--all` targets every project on this machine; in a terminal it first asks if that would stop running containers of other projects (`--force` / `--yes` skips the question, and scripts are never asked); `--profile <name>` narrows either form to one profile. All sessions are stopped, unless `--session <name>` picks one; that leaves the sidecars running, because other sessions may use them.

### `ccpod prune`

Garbage-collects ccpod leftovers:

- stopped ccpod containers;
- orphaned `ccpod-net-*` sidecar networks (skipped when `--profile` is given);
- unreferenced plugins volumes whose profile is gone from disk, or whose project directory no longer exists. A shared volume that an existing profile no longer uses is kept, and prune prints the command to remove it;
- per-project state directories whose project directory no longer exists. Each state dir records its project path in a `.ccpod-project` marker; dirs without one (from older versions) are kept;
- the MCP servers, MCP logins and settings that such a project saved in `~/.ccpod/credentials/<profile>/`. The Claude login and everything else the projects share stays. ccpod records the project's path when it runs (from 0.12 on); prune keeps what has no recorded path and says for how many projects. To remove that of projects you deleted, see [Remove what a deleted project left](../storage/#remove-what-a-deleted-project-left). The project's entry in the common `.claude.json` is only removed while the profile has no containers; if it has, prune asks you to run it again later.

A project counts as deleted only if other files are left next to where it was. If the directory above it is missing or empty, the project may be on a drive that is not mounted: prune keeps what belongs to it and names it.

**Flags:**
- `--dry-run` — show what would be removed, including volumes held only by containers that would go too
- `--force` / `--yes` — skip confirmation prompts for volumes, state dirs and saved logins
- `--profile <name>` — restrict to one profile

Exits non-zero if something could not be removed.

### `ccpod state clear`

Deletes the persistent state directory: `~/.ccpod/state/<profile>/` (or only the current project's subdirectory when the profile uses `stateIsolation: per-project`; `--all` clears every project). Refuses while a container is running, and also when Docker cannot be reached (it will not delete state it cannot prove is idle).

**Flags:**
- `--profile <name>` — target profile
- `--all` — clear all projects' state for the profile
- `--force` / `--yes` — skip the confirmation prompt

### `ccpod state isolate`

For a profile whose projects share one persistent state directory: sets `stateIsolation: per-project` in its `profile.yml` (comments are kept) and copies the shared history to one project, the current one by default. The shared original is kept, so the command can be repeated in other projects. A project that already has its own history is not touched, and running it twice changes nothing. Refuses while a container of the profile is running or Docker cannot be reached. See [State](../../features/state/#per-project-isolation).

**Flags:**
- `--profile <name>` — target profile
- `--project <dir>` — project that gets the copy (default: the current one)
- `--fresh` — copy nothing; every project starts empty
- `--yes` — copy without asking

## Config commands

```sh
ccpod config show [--json] [--explain] [--profile <name>]   # print the effective merged config
ccpod config validate [--profile <name>]        # validate .ccpod.yml + profile (and their merge) without running
ccpod config get <key>                          # get a global config value
ccpod config set <key> <value>                  # set a global config value
```

### `ccpod config show`

Prints the merged result for the current directory: auth, image, network, security, resources, ports, services, init, plugins, claudeArgs, isolation, permissions, the `allowProject*` flags, and env (keys only), followed by a preview of the user-level CLAUDE.md that ccpod writes, and whether Claude reads a project CLAUDE.md in addition. `--json` emits JSON. `--explain` adds each value's source, merge/provenance details, project inputs ignored by policy, and any inputs runtime would reject; rejected inputs cause a non-zero exit rather than being presented as usable config. What a team's [`ccpod-shared.yml`](../../profiles/team/#share-plugins-sidecars-and-commands) adds is part of the result, as of the last sync; `--explain` lists it, and what was ignored. Env values are redacted and host env values are never resolved.

### `ccpod config validate`

Validates the profile and project schemas and the profile's `ccpod-shared.yml` (as last synced), then runs the same merge `ccpod run` performs, so errors that only appear after merging (bad port mappings, unknown `dependsOn`) are reported here and the command exits non-zero. An empty `.ccpod.yml` is accepted.

### `ccpod config get/set`

Reads and writes global ccpod configuration at `~/.ccpod/config.yml`.

**Known keys:**
- `autoCheckUpdates` — boolean (true/false) — whether to check for updates on startup

Example:
```sh
ccpod config get autoCheckUpdates
ccpod config set autoCheckUpdates false
```

## Global flags

| Flag | Effect |
|---|---|
| `--help` | Show help for the command. |
| `--version` | Print ccpod version. |

## Environment variables

| Var | Purpose |
|---|---|
| `DOCKER_HOST` | Honored when set (including remote `tcp://` / `ssh://` hosts and an existing `unix://` socket). Otherwise ccpod auto-detects OrbStack, Docker (including rootless), Colima, or Podman. |
| `DOCKER_SOCKET_PATH` | Docker socket to use instead of auto-detecting a runtime (`DOCKER_HOST` still goes first). If it does not exist, auto-detection continues without `/var/run/docker.sock`. |
| `CCPOD_INSTALL_SKIP_VERIFY` | `install.sh` only: proceed even if the download's checksum cannot be verified. |
| `CCPOD_TEST_DIR` | Used by tests to redirect `~/.ccpod` to a temp dir. |
| Anything in your profile's `env:` list | Forwarded into the container. |
