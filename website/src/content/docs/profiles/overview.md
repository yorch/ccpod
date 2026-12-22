---
title: ccpod Profiles — Portable Claude Environments
description: A ccpod profile bundles your Claude container image, auth, settings, plugins, CLAUDE.md, MCP servers, and network policy into a portable, versionable unit.
---

A **profile** is the unit of portability in ccpod. It bundles everything that defines a Claude environment:

- the container image
- auth (API key or OAuth)
- Claude config (settings, plugins, skills, `CLAUDE.md`, hooks)
- network policy
- forwarded host env vars
- sidecar services
- state mode (ephemeral or persistent)

Profiles live at `~/.ccpod/profiles/<name>/profile.yml`.

## Where Claude config comes from

A profile points at a Claude config tree using `config.source`:

- **`local`** — a directory on disk (e.g. your existing `~/.claude` or a copy you maintain).
- **`git`** — a remote git repo. ccpod clones it into `~/.ccpod/profiles/<name>/config/` and pulls based on `sync` (`always`, `daily`, or `pin`).

The cloned/local tree is what gets mounted as `/ccpod/config` (read-only) inside the container. The container entrypoint copies it into `~/.claude/` at startup, then layers credentials on top.

## Multiple profiles

Create as many as you want — one for personal work, one for a client, one shared with your team. Switch per-run with `--profile <name>` or per-project with `.ccpod.yml`'s `profile:` field.

```sh
ccpod profile list
ccpod profile create work
ccpod profile update team        # force re-pull a git config
ccpod profile delete experiment
ccpod profile export team        # export to base64 for sharing
ccpod profile install <source>   # install from base64, URL, or git repo
```

## Storage layout

```
~/.ccpod/
├── profiles/
│   └── <name>/
│       ├── profile.yml          # the config
│       ├── config/              # cloned git config (if source: git)
│       └── .ccpod-sync-lock     # last git-sync timestamp
└── credentials/
    └── <name>/                  # auth tokens for this profile
```

Plus storage managed automatically:

- `ccpod-plugins-<name>.<projectHash>` Docker volumes — installed Claude plugins, one per project
- `~/.ccpod/state/<name>/` host directory — history, projects, sessions (only when `state: persistent`)

## Next: [Configuration reference](../configuration/)
