---
title: Share a Claude Code Environment with Your Team
description: Sync a ccpod profile from a git repo so your whole team gets the same CLAUDE.md, settings, skills, hooks, plugins, and sidecars, refreshed daily or on every run.
---

The most common reason teams adopt ccpod is to align on a single Claude environment. The fix is a profile with `config.source: git`.

## 1. Put your Claude config in a repo

Create a repo with the contents of a Claude config dir at the root:

```
your-org/claude-config
├── ccpod-shared.yml     # optional: plugins, sidecars and more, see below
├── settings.json
├── CLAUDE.md
├── skills/
│   └── ...
└── hooks/
    └── ...
```

Push it. Make sure teammates have read access.

### Share plugins, sidecars and commands

A file named `ccpod-shared.yml` in the root of the repo adds to every teammate's profile. All fields are optional:

```yaml
# ccpod-shared.yml
plugins:
  - code-review@claude-plugins-official
services:
  postgres:
    image: postgres:17
    env:
      POSTGRES_PASSWORD: dev
    volumes:
      - pg-data:/var/lib/postgresql/data
init:
  - git config --global pull.rebase true
claudeArgs: [--model, opus]
permissions: moderate
```

They mean the same as [in `profile.yml`](../configuration/), with these limits:

| Field | With the teammate's `profile.yml` | Limits |
|---|---|---|
| `plugins` | Both lists | Ignored under `network.policy: restricted`, see below |
| `init` | Both lists, the shared commands first | Ignored under `network.policy: restricted`, see below |
| `services` | A service of the same name in `profile.yml` replaces the shared one | No host paths. Ports are published on `127.0.0.1` only. No dots in names. Volume `pg-data` becomes `ccpod-shared-<profile>.pg-data`, so it is never one of another program |
| `claudeArgs` | Both lists; for a flag given twice, the one in `profile.yml` counts | Only `--model`, `--effort`, `--fallback-model` and `--verbose`. Most others have a setting in `settings.json` |
| `permissions` | `profile.yml` wins if it sets the field | None: `settings.json` can already grant the same |

Everything else (image, network, ports, SSH, auth, env, state, the `allowProject*` keys and so on) stays each teammate's own decision. ccpod ignores such keys with a warning, and stops at an invalid value. Share those settings once with `ccpod profile export` and `ccpod profile install`.

**With a filtered network.** `init` commands and plugin installs run before the [filter](../../features/network/) starts, and sidecars are not filtered at all. So that a change in the repo cannot open a teammate's network, a profile with `policy: restricted`, which the setup wizard suggests, ignores them with a warning. To accept them, set this in `profile.yml`. It also covers later changes in the repo, such as another image for the listed sidecar:

```yaml
config:
  allowSharedSetup: true   # run the shared init commands and install the shared plugins
network:
  allow:
    - postgres             # start this shared sidecar
```

**Check it.** `ccpod run` and `ccpod profile update` print one line with what the file adds. `ccpod config show --explain` shows the result and what was ignored; `ccpod config validate` checks the file. To try a change before you push it, use a profile with `source: local` and the checkout as `path`. To ignore the file on your machine, set `config.shared: false`.

**Who can push decides.** Anyone who can push to this repo can run code in the container of every teammate, with their project and login, through the hooks in `settings.json` or through this file. Protect its branch, or set `ref` to a tag or commit.

## 2. Define the profile

Each teammate runs:

```sh
ccpod profile create team
```

…and changes these parts of `~/.ccpod/profiles/team/profile.yml`. Keep the rest, such as `network`, `ssh` and `stateIsolation`: without them the profile gets an open network, your SSH agent and shared state.

```yaml
name: team
description: Shared team Claude environment

config:
  source: git
  repo: https://github.com/your-org/claude-config
  sync: daily         # "always" | "daily" | "pin"
  ref: main

image:
  use: ghcr.io/yorch/ccpod:latest

auth:
  type: api-key
  keyEnv: ANTHROPIC_API_KEY
```

## 3. Use it

```sh
ccpod run --profile team
```

…or pin it per project with `.ccpod.yml`:

```yaml
profile: team
```

## How sync works

| `sync` | Behavior |
|---|---|
| `always` | Pull on every `ccpod run`. |
| `daily` *(default)* | Pull at most once per 24h. Tracked in `~/.ccpod/profiles/team/.ccpod-sync-lock`. |
| `pin` | Never auto-pull. Use `ccpod profile update team` to force. |

To force an update at any time:

```sh
ccpod profile update team
```

## Layered overrides

A team profile is a baseline. Individuals can:

- change their own `profile.yml`, which wins over `ccpod-shared.yml`
- override per project via `.ccpod.yml` (deep-merge by default — see [Merge Strategies](../../project-config/merge/))
- override per run via flags like `--env`, `--no-state`, `--rebuild`

Profiles stay clean; project- and run-level overrides do *not* mutate the profile file.
