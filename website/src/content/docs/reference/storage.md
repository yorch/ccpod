---
title: Where ccpod Stores Profiles and State
description: Where ccpod keeps profiles, credentials, persistent state, and Docker volumes on your machine, and what each directory contains.
---

ccpod stores everything under `~/.ccpod/` plus a small set of Docker named volumes. There is no global database, no daemon, no hidden state.

## Host filesystem

```
~/.ccpod/
├── config.yml                      # global ccpod config (autoCheckUpdates, etc.)
├── trusted-projects.json           # projects approved to select a non-default profile (0600)
├── locks/                          # locks for ccpod commands running at once
├── profiles/
│   ├── default/
│   │   ├── profile.yml             # the profile definition
│   │   ├── .ccpod-sync-lock        # last git-sync timestamp (if source: git)
│   │   ├── .ccpod-state-notice     # the shared-state notice was shown
│   │   ├── .ccpod-plugins-notice   # the per-project plugins notice was shown
│   │   └── config/                 # cloned Claude config (only if source: git)
│   └── team/
│       └── profile.yml
├── credentials/
│   ├── default/                    # auth tokens for "default" profile
│   │   ├── .credentials.json       # Claude login, shared by the projects
│   │   ├── .claude.json            # account, preferences, folder trust per project
│   │   ├── .credentials.<projectHash>.json  # one project's MCP logins
│   │   └── .claude.<projectHash>.json       # one project's MCP servers and settings
│   └── team/                       # auth tokens for "team" profile
├── projects/<profile>/<projectHash>  # file holding the project's path (used by prune)
├── git-links/<projectHash>/        # link files mounted into worktree and submodule sessions
└── state/                          # only when state: persistent
    ├── default/                    # projects, todos, statsig for "default"
    │   └── <projectHash>/          # per-project dirs when stateIsolation: per-project
    │       └── .ccpod-project      # marker holding the project path (used by prune)
    └── team/
```

`ccpod prune` removes what a project saved under `credentials/` once its directory no longer exists. To forget the MCP servers and logins of a project you keep, delete its two `<projectHash>` files there; servers added with `claude mcp add` without `-s user` are in `.claude.json`, under `ccpodProjects.<projectHash>`.

In tests this can be redirected with `CCPOD_TEST_DIR`.

### Remove what a deleted project left

`ccpod prune` keeps the files of projects whose path it does not know (they last ran with ccpod 0.11 or older), and of projects that may be on a drive that is not mounted. If you deleted such a project, remove them by hand:

1. Get its `<projectHash>` from the path it had, without a slash at the end and with symlinks resolved:

   ```sh
   printf %s /home/me/code/old-project | sha256sum | cut -c1-16   # macOS: shasum -a 256
   ```

2. End the sessions of the profile (`ccpod down --all --profile <profile>`).
3. Delete `.claude.<projectHash>.json` and `.credentials.<projectHash>.json` in `~/.ccpod/credentials/<profile>/`, and the entry `<projectHash>` under `ccpodProjects` in the `.claude.json` there.
4. Delete `~/.ccpod/state/<profile>/<projectHash>/` and `~/.ccpod/projects/<profile>/<projectHash>`, and run `docker volume rm ccpod-plugins-<profile>.<projectHash>`, if they exist.

If you no longer have the path, compare the hashes in the file names with those of the projects you still use.

## Docker named volumes

| Name | Purpose | Lifetime |
|---|---|---|
| `ccpod-plugins-<profile>.<projectHash>` | Installed Claude plugins of one project | Persists across runs; removed by `ccpod plugins update --reset`, `ccpod profile delete` and, once the project or profile is gone, `ccpod prune` |
| `ccpod-plugins-<profile>` | Plugins shared by all projects, with `pluginIsolation: per-profile` (and by ccpod 0.10 and older) | As above, but `ccpod prune` keeps it while the profile exists |

They carry the labels `ccpod.profile`, `ccpod.project` (the hash) and `ccpod.workdir` (the project's path).

Plus one network per profile and project for sidecars: `ccpod-net-<profile>-<projectHash>`, where `<projectHash>` is the first 16 hex characters of the SHA-256 of the resolved (realpath) project path.

## Host state directory

When `state: persistent`, Claude's projects, todos, prompt history and statsig data are stored on the host at:

```
~/.ccpod/state/<profile>/
```

This is a plain host directory (not a Docker volume), so it survives host reboots and is easy to back up or inspect. Wiped by `ccpod state clear`.

With `stateIsolation: per-project`, the directory is `~/.ccpod/state/<profile>/<projectHash>/` instead, one per project.

## Container mounts

Inside a Claude container:

| Mount | Source | Mode |
|---|---|---|
| `/workspace` | `$PWD` on host | rw bind |
| `/ccpod/config` | `${TMPDIR}/ccpod-u<uid>/ccpod-<hash>/` (merged config) | ro bind |
| `/ccpod/private/credentials` | `~/.ccpod/credentials/<profile>/` | rw bind, only for root in the container (`/ccpod/credentials` with an [older image](../internals/#claude-assembly)) |
| `/ccpod/plugins` | `ccpod-plugins-<profile>.<projectHash>` | volume |
| `/ccpod/state` | `~/.ccpod/state/<profile>/` *or* tmpfs | rw bind / tmpfs |
| `/ccpod/git/...` | the repository of a linked worktree or submodule, see [`git`](../../profiles/configuration/#git) | rw bind, other worktrees ro |

## Project files

Two files in your repo control behavior:

| File | Purpose |
|---|---|
| `.ccpod.yml` | Project config — overlays the profile. ccpod walks up from `$PWD` to find it. |
| `.mcp.json` | Standard Claude MCP config; ccpod auto-exposes HTTP/SSE ports if `ports.autoDetectMcp: true`. |

Both are optional.
