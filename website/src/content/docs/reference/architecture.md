---
title: "Architecture: From Profile to Running Container"
description: How the ccpod pipeline loads, merges, and runs a Claude Code container — from profile config to live Docker session. Covers the 8-step execution pipeline.
---

ccpod is a CLI built with [citty](https://github.com/unjs/citty) that orchestrates the official Claude Code binary inside a container. This page walks the data flow end to end.

## High-level

```
┌──────────────── Host ────────────────┐
│                                       │
│  ccpod (single binary)                │
│  ┌─────────────────────────────────┐  │
│  │ load → sync → merge → resolve   │  │
│  │      → write → spec → run       │  │
│  └────────────────┬────────────────┘  │
│                   │ ContainerSpec     │
│                   ▼                   │
│       Docker / OrbStack / Colima /    │
│       Podman (auto-detected socket)   │
│                                       │
└────────────────┬──────────────────────┘
                 │
        ┌────────▼─────────┐
        │ Claude container │  /workspace ◄── $PWD
        │                  │  /ccpod/config (ro) ◄── merged config dir
        │ exec claude      │  /ccpod/private/credentials ◄── auth tokens (root only)
        │                  │  /ccpod/plugins (volume)
        │                  │  /ccpod/state (host bind or tmpfs)
        └──────────────────┘
```

## The pipeline

`ccpod run` executes these steps in order:

### 1. Load

`src/config/loader.ts` reads:

- the profile at `~/.ccpod/profiles/<name>/profile.yml`
- a `.ccpod.yml` found by walking up from `$PWD`

Both pass through Zod schemas in `src/config/schema.ts`. Invalid configs fail fast.

If no profile is specified and the `default` profile doesn't exist, an interactive `ccpod run` launches the setup wizard (`ccpod init`) before continuing. Non-interactive runs (no TTY, or a headless prompt/`--file`) fail with an error pointing at `ccpod init` instead.

### 2. Sync

`src/profile/git-sync.ts` checks the profile's `config.source`. If `git`, it pulls based on `sync` (`always`, `daily`, or `pin`) and writes a timestamp to `.ccpod-sync-lock`.

### 3. Merge

`src/config/merger.ts` combines profile + project per the documented [merge strategies](../../project-config/merge/). `CLAUDE.md` is handled separately by `planClaudeMd()` (`src/config/claude-md.ts`): ccpod writes the profile's file, and Claude reads the project's itself.

### 4. Auth

`src/auth/resolver.ts` resolves the auth block to env vars or credential files in `~/.ccpod/credentials/<profile>/`.

### 5. Write merged config

`src/config/writer.ts` writes the merged Claude config tree to a deterministic, content-addressed dir under a private per-user parent: `${TMPDIR}/ccpod-u<uid>/ccpod-<sha256(content)>/`. Same content → same path → skip rewrite (and the dir's mtime is refreshed; dirs unused for 14 days are swept). Files over 1 MiB are identified by size and mtime instead of content. The tree is assembled in a `mkdtemp` dir and atomically renamed into place. Mode `0o700` for dirs, `0o600` for files. The project's `.claude/` is not part of it. The project `CLAUDE.md` is read only when it resolves to a regular file inside the project, and `post-init.sh` is generated only from trust-gated `init` commands.

### 6. Build container spec

`src/container/builder.ts` turns the `ResolvedConfig` into a `ContainerSpec`: image, env, mounts, network, ports, tmpfs, labels. Exports `computeProjectHash(projectDir)` for labels and network names.

### 7. Sidecars

`src/container/sidecars.ts` ensures the shared network exists (`ccpod-net-<profile>-<projectHash>`) and starts every declared service. All sidecars get `ccpod.project` and `ccpod.profile` labels for discovery.

### 8. Run

`src/container/runner.ts` creates / reattaches / starts the container via the `docker` CLI (`Bun.spawn`).

- TTY mode → interactive, attach raw stdin/stdout/stderr.
- Headless mode (a prompt or `--file`) → stream stdout/stderr, pass piped stdin through, exit with the container's status.

## Inside the container

The base image (`ghcr.io/yorch/ccpod`) ships an entrypoint that assembles `~/.claude/` at startup from four mount points:

```
/ccpod/config       → copied into ~/.claude (settings, CLAUDE.md, skills, hooks)
/ccpod/private/credentials → this project's view of the logins, copied (only root can enter /ccpod/private)
/ccpod/plugins      → symlinked as ~/.claude/plugins
/ccpod/state        → symlinked items (projects/, todos/, file-history/, plans/, tasks/, statsig/, history.jsonl)
                      only when state: persistent
```

Then it delta-installs any plugins listed in `CCPOD_PLUGINS_TO_INSTALL` (the full declared `plugins:` list from the profile — the entrypoint skips those recorded in `installed_plugins.json` and prints the ones that fail) and `exec`s the Claude binary.

If `CCPOD_NETWORK_POLICY=restricted`, the entrypoint applies iptables OUTPUT rules (by default: ACCEPT loopback/established, DNS to the `/etc/resolv.conf` nameservers only, the auth proxy port, and resolved allowed hosts, DROP all else) before launching Claude. With `network.filter: hostname` it starts a filtering proxy instead and lets only that reach DNS and the outside; see [Network Policy](../../features/network/#filter-by-host-name). The container must have `--cap-add NET_ADMIN` for this — ccpod adds it (and `NET_RAW`) when `network.policy: restricted`. Under every policy it otherwise drops the capabilities the entrypoint does not need; see [`security`](../../profiles/configuration/#security).

## Module map

| Path | Purpose |
|---|---|
| `src/cli/index.ts` | Citty router. |
| `src/cli/commands/*` | One file per command (`run`, `init`, `profile/*`, etc.). |
| `src/config/loader.ts` | Read profile + project config. |
| `src/config/merger.ts` | Per-asset merge strategies. |
| `src/config/writer.ts` | Write merged config to temp dir. |
| `src/config/schema.ts` | Zod schemas. |
| `src/profile/manager.ts` | CRUD for `~/.ccpod/profiles/`. |
| `src/profile/git-sync.ts` | Clone/pull git config sources. |
| `src/runtime/detector.ts` | Auto-detect runtime socket. |
| `src/runtime/docker.ts` | `dockerExec` and `dockerSpawn`. |
| `src/container/builder.ts` | Build `ContainerSpec`. |
| `src/container/runner.ts` | Create/reattach/start container. |
| `src/container/sidecars.ts` | Shared network + sidecar lifecycle. |
| `src/mcp/parser.ts` | Parse `.mcp.json`, extract HTTP/SSE ports. |
| `src/image/manager.ts` | Pull or `docker build` the image. |
| `src/auth/resolver.ts` | Resolve auth block to env/creds. |
| `src/auth/detector.ts` | Find auth sources on the host for the setup wizard. |

## Container labels

All ccpod-managed containers get these labels for discovery (used by `ccpod ps` and `ccpod down`):

| Label | Value |
|---|---|
| `ccpod.profile` | profile name |
| `ccpod.project` | First 16 hex chars of SHA-256 over the resolved (realpath) project path |
| `ccpod.type` | `main`, `shell` or sidecar service name |
| `ccpod.session` | name given with `ccpod run --session`, or `run-<id>` for a headless run; absent on the default session |
| `ccpod.version` | ccpod binary version |

## Security invariants

- Profile names are validated by `/^[a-zA-Z0-9_-]{1,64}$/` at parse time.
- `--file` paths are rejected if absolute or starting with `..`.
- Merged config dirs are written mode `0o700`, files `0o600`.
- Host paths that contain `:` are mounted with `--mount` instead of `-v`, where the colon would be read as a separator.
- `DOCKER_SOCKET_PATH` env var selects the socket for non-standard setups, before any auto-detection.

## See also

- [Internals](../internals/) — type definitions, entrypoint assembly, full startup sequence
- [Storage Layout](../storage/)
- [CLI Reference](../cli/)
