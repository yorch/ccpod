# ccpod

Run Claude Code inside Docker containers with portable, composable configuration.

**Why:** Your Claude setup (settings, skills, hooks, CLAUDE.md, plugins) usually lives on one machine. ccpod puts it in a **profile**, which you can sync from git and use with every repo. Each session starts in a fresh container with that setup, your project, and any local services you declare.

A container keeps Claude away from the rest of your files, but it shares the host's kernel and is not a virtual machine. See [what it protects](https://ccpod.brnby.com/#what-the-container-protects) and [ccpod and the alternatives](https://ccpod.brnby.com/guides/alternatives/).

Works with Docker, OrbStack, Colima and Podman (without SSH agent forwarding), auto-detected.

📖 **Docs:** https://ccpod.brnby.com

---

## Install

```sh
# macOS / Linux — one-liner installer
curl -fsSL https://ccpod.brnby.com/install.sh | sh

# Or build from source (requires Bun)
bun run build   # outputs dist/ccpod
```

The installer places `ccpod` in `/usr/local/bin` by default. Override with `CCPOD_INSTALL_DIR=~/.local/bin` or pin a version with `CCPOD_VERSION=v0.4.0`, set on `sh` (`curl … | CCPOD_VERSION=v0.4.0 sh`).

---

## Quick start

```sh
ccpod init          # first-run wizard: detect runtime, set up auth, create default profile
ccpod run           # interactive Claude session in the current directory
```

The project directory (the one with `.ccpod.yml`, else the current one) is mounted at `/workspace` inside the container. Claude runs there.

---

## Profiles

A profile defines the complete Claude environment for a session: Docker image, auth, settings, plugins, CLAUDE.md, SSH config, network policy, and sidecar services.

Profiles live at `~/.ccpod/profiles/<name>/profile.yml`. The wizard suggests a network that is limited to package registries, GitHub, GitLab and what Claude needs, and keeps your SSH agent out of the container; both can be changed in the profile. Fields left out use the defaults shown below.

### Profile config (`~/.ccpod/profiles/<name>/profile.yml`)

```yaml
name: personal
description: My personal Claude environment

config:
  source: local               # "local" | "git"
  path: ~/.my-claude-config   # local path to your ~/.claude config dir
  # For git-based configs:
  # source: git
  # repo: https://github.com/org/claude-config
  # sync: daily               # "always" | "daily" | "pin"
  # ref: main

image:
  use: ghcr.io/yorch/ccpod:latest   # pre-built image with Claude Code
  # use: build                     # build locally using dockerfile:
  # dockerfile: Dockerfile          # relative to the profile directory

auth:
  type: api-key              # "api-key" | "oauth" | "oauth-token" | "proxy"
  keyEnv: ANTHROPIC_API_KEY  # env var to read key from
  # keyFile: ~/.ccpod/credentials/default/api-key  # must be a regular file under ~/.ccpod (symlinks rejected)
  # viaProxy: true           # keep the key on the host; a local proxy adds it to requests

state: ephemeral             # "ephemeral" (default) | "persistent"

ssh:
  agentForward: true         # forward SSH_AUTH_SOCK (new profiles: false)
  mountSshDir: false         # mount ~/.ssh read-only

network:
  policy: full               # "full" (default) | "restricted" (new profiles)
  allow: []                  # domains/IPs to allow in restricted mode
  filter: address            # "address" (default) | "hostname" (stricter, HTTP(S) only; new profiles)

ports:
  list:
    - "3000:3000"            # host:container
  autoDetectMcp: true        # expose HTTP/SSE MCP ports from .mcp.json

plugins:
  - mcp-server-brave-search  # delta-installed on first run; skipped if already present

claudeArgs:                  # extra flags passed to claude on every run
  - "--verbose"

env:
  - DATABASE_URL             # host env vars to forward into container

services:                    # optional sidecar containers
  postgres:
    image: postgres:17
    env:
      POSTGRES_PASSWORD: dev
    volumes:
      - pg-data:/var/lib/postgresql/data
```

### Project config (`.ccpod.yml` in project root)

Overrides the profile for a specific project. ccpod walks up from `$PWD` to find it.

```yaml
profile: personal            # which profile to use
merge: deep                  # "deep" (default) | "override"

config:
  claudeMd: append           # "append" (default) | "override"

ports:
  list:
    - "4000:4000"           # published on 127.0.0.1 only

env:
  - LOG_LEVEL=debug         # literal values are fine
  # Bare names (e.g. STRIPE_SECRET_KEY) forward a host variable, but only if
  # the profile lists them in allowProjectEnvForward.
```

> **Trust boundary:** a repo's `.ccpod.yml` is untrusted. `network:` is owned by the profile (a project's `network:` is ignored with a warning, as are `security:` and `resources:`), project `services:` and `init:` are ignored unless the profile sets `allowProjectServices` / `allowProjectInit`, project `claudeArgs:` are limited to a few harmless flags unless it sets `allowProjectClaudeArgs`, and `profile:` needs your one-time approval. See [Project config](https://ccpod.brnby.com/project-config/overview/).

**Merge strategies:**

| Asset | Default behavior |
|-------|-----------------|
| `settings.json`, skills, hooks | Not merged: the profile's become the user-level config, and Claude Code reads the project's `.claude/` itself |
| `CLAUDE.md` | Claude reads both, the profile's first (or only the project's with `override`) |
| plugins | Profile-only (`plugins:` in `profile.yml`); projects cannot change the `plugins:` install list |
| `services` | Combined by name, a project service replacing the profile's of the same name — but project sidecars are ignored unless the profile sets `allowProjectServices: true` |
| `env` | Union of both lists (project bare-name forwards need `allowProjectEnvForward`) |

---

## CLI reference

```
ccpod run                        Interactive Claude session
ccpod run "fix lint errors"      Headless: inline prompt
ccpod run --file prompt.txt      Headless: prompt read from a file (exit with container code)
ccpod run --profile <name>       Use a specific profile
ccpod run --env KEY=VALUE        Pass/override env var for this run
ccpod run --rebuild              Force image rebuild or repull
ccpod run --no-state             Force ephemeral state for this run
ccpod run --resume <session-id>  Resume a previous Claude session
ccpod run --session <name>       Another session next to the default one, in its own container

ccpod shell                      Open an interactive shell in the container
ccpod exec -- <command>          Run a one-off command in the project container
ccpod doctor                     Passively check config and local prerequisites
ccpod doctor --probe             Also probe the Docker daemon (read-only, bounded)
ccpod logs                       View current-project container logs (may contain secrets)

ccpod init                       First-run setup wizard
ccpod init --profile <name>      Create a named profile

ccpod profile create <name>
ccpod profile list [--json]
ccpod profile edit <name>        Edit profile.yml in $EDITOR (validated before saving)
ccpod profile update <name>      Force-pull git-based config
ccpod profile delete <name>      Remove config, credentials, state and plugins volumes
ccpod profile install <source>   Install a profile from URL, git repo, or base64 blob
ccpod profile export <name>      Print a portable base64-encoded profile blob

ccpod plugins list [--profile <name>] [--all]       Plugins of this project; --all: of every project
ccpod plugins update [--profile <name>] [--reset] [--all]   Update installed plugins; --reset removes them all (reinstalled next run)

ccpod image init [--profile <name>]       Download Dockerfile for local customization
ccpod image init --from <url>             Use a custom Dockerfile URL
ccpod image build [--profile <name>]      Build local Dockerfile image
ccpod image build --apply                 Also update profile image.use to the built tag
ccpod image pull [--profile <name>]       Pull latest base or declared image

ccpod ps                         List running ccpod containers
ccpod ps --all                   Include stopped containers (also: --profile, --json, --details)
ccpod logs --all --follow        Follow logs from every project
ccpod down                       Stop Claude container + sidecars for $PWD
ccpod down --all [--force]       Stop every ccpod container on this machine
ccpod down --profile <name>      Limit teardown to a specific profile
ccpod down --session <name>      Stop only that session (sidecars keep running)

ccpod state clear [--profile <name>]      Delete state directory (resets projects/todos)
ccpod prune [--dry-run] [--force]         Remove stopped containers, orphaned networks/volumes/state/logins

ccpod config get <key>           Get a global config value
ccpod config set <key> <value>   Set a global config value
ccpod config show                Print resolved merged config
ccpod config show --explain      Include sources, ignored inputs and runtime errors
ccpod config validate            Validate .ccpod.yml, the profile and their merge

ccpod update                     Update ccpod to the latest release
```

---

## State persistence

| Mode | History & memory | Survives restart |
|------|-----------------|-----------------|
| `ephemeral` (default) | tmpfs — wiped on exit | No |
| `persistent` | `~/.ccpod/state/<profile>/` on host | Yes |

Switch for a single run: `ccpod run --no-state`

Reset: `ccpod state clear [--profile <name>]` — deletes `~/.ccpod/state/<profile>/`

---

## Storage layout

```
~/.ccpod/
  config.yml                # global ccpod config (autoCheckUpdates, etc.)
  trusted-projects.json     # projects approved to select a non-default profile (0600)
  profiles/<name>/
    profile.yml
    .ccpod-sync-lock        # timestamp of last git sync
    config/                 # cloned Claude config (only if source: git)
  credentials/<name>/       # auth tokens — persist across container restarts
  projects/<name>/<hash>    # file holding the project path (used by prune)
  state/<name>/             # projects, todos, statsig (persistent mode only)
    <projectHash>/          # per-project dirs when stateIsolation: per-project
      .ccpod-project        # marker holding the project path (used by prune)

Docker named volumes (managed by ccpod):
  ccpod-plugins-<profile>.<projectHash>   # installed Claude plugins, per project
  ccpod-plugins-<profile>                 # shared, with pluginIsolation: per-profile
```

---

## Global config

`~/.ccpod/config.yml` controls ccpod's own behaviour (not the container).

| Key | Default | Description |
|-----|---------|-------------|
| `autoCheckUpdates` | `true` | Check for new ccpod releases on startup |

```sh
ccpod config set autoCheckUpdates false   # disable startup update checks
ccpod config set autoCheckUpdates true    # re-enable
```

---

## MCP auto-detection

If `.mcp.json` exists at the project root and `ports.autoDetectMcp: true` (default), ccpod reads HTTP/SSE MCP entries and automatically exposes their ports. No manual port config needed for most MCP setups.

> **Note:** stdio-based MCP servers require their runtime binaries inside the container. `npx`-based MCPs work automatically since the base image includes Node.js. Other runtimes need a custom `dockerfile:`.

---

## Shared team profile

Point your team at a shared git repo:

```yaml
# ~/.ccpod/profiles/team/profile.yml
name: team
config:
  source: git
  repo: https://github.com/your-org/claude-config
  sync: daily
  ref: main
```

Everyone gets the same CLAUDE.md, settings, skills and hooks. Updates flow in daily (or on demand with `ccpod profile update team`). Plugins, sidecars, `init` commands, a few `claude` flags and the permissions preset can come from the repo too, in a [`ccpod-shared.yml`](https://ccpod.brnby.com/profiles/team/#share-plugins-sidecars-and-commands). The image, network and other `profile.yml` settings stay on each machine; share them with `ccpod profile export` and `ccpod profile install`.

---

## Base image

The official base image is `ghcr.io/yorch/ccpod` — built from `docker/Dockerfile` and published automatically on every push to `main` (`:main`, `:latest`) and on each release (`:1.2.3`, `:1.2`, `:latest`). The default `:latest` tag floats; set `image.use` to a version tag such as `ghcr.io/yorch/ccpod:1.2.3` to fix the tools in it. Claude Code is not fixed by the tag: it updates itself in the container.

To use a custom image, set `image.use` in your profile. To build locally from a Dockerfile, set `image.use: build` and `image.dockerfile: Dockerfile` (a relative path is resolved inside the profile directory, `~/.ccpod/profiles/<name>/`).
