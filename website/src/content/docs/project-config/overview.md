---
title: Project Config (.ccpod.yml)
description: Add a .ccpod.yml to a repo to choose a profile and add ports, env vars, and CLAUDE.md content for that project. Project config is untrusted by default.
---

A profile is global to your machine. A **project config** lives in a repo and overlays the profile for that project. ccpod walks up from `$PWD` to find a `.ccpod.yml`, so any subdirectory of the repo works: the directory that holds the file is mounted at `/workspace`, and Claude starts in the subdirectory you ran ccpod from. A `.ccpod.yml` in your home directory applies to every project below it but never causes your home to be mounted. Likewise, a git repository below the file is mounted by itself, so a `.ccpod.yml` shared by a folder of clones does not expose them to each other.

## Why use one

- Pin which profile this repo uses (`profile:`) — you approve this once per project.
- Expose extra ports (published on `127.0.0.1` only).
- Set extra env vars.
- Add sidecar services that only this project needs (if the profile allows it).
- Add a `CLAUDE.md` to the profile's, or replace the profile's with it.
- Pass extra flags to `claude` on every run (`claudeArgs`).

## What a project can't do

A `.ccpod.yml` ships with the code you are about to run in the container, so it is **untrusted**. The profile owner stays in control:

- **`network:`** is profile-owned. A project's `network:` block is ignored with a warning, so a repo cannot weaken a `restricted` profile. The same goes for `security:` and `resources:`.
- **`services:`** are ignored unless the profile sets `allowProjectServices: true`; even then volumes must be named volumes and ports are loopback-only unless `allowProjectHostMounts: true`. If the profile restricts the network, a service starts only if `network.allow` in the profile lists its name.
- **`claudeArgs:`** may contain only `--model`, `--effort`, `--fallback-model` and `--verbose`, unless the profile sets `allowProjectClaudeArgs: true`. Other flags are ignored with a warning.
- **`init:`** is ignored unless the profile sets `allowProjectInit: true`.
- **`env:`** may not use `${VAR}` interpolation, may not set sensitive keys (`CLAUDE_*`, `ANTHROPIC_*`, `GIT_*`, `BUN_*` and `XDG_*` except models, output limits and commit identity, package-manager settings such as `NPM_CONFIG_REGISTRY`, interpreter paths such as `PYTHONPATH`, editors, endpoints, proxies, TLS trust, `PATH`/`LD_*`-style hijack vars, `CCPOD_*`, `DOCKER_*`), and bare names that forward a host variable are ignored unless the profile lists them in `allowProjectEnvForward`.
- **`profile:`** needs your one-time approval the first time a project picks a profile (remembered in `~/.ccpod/trusted-projects.json`); `--profile` skips the prompt.
- **`.claude/`** is not copied into the user-level config. Claude Code reads the project's `.claude/` itself from `/workspace`, after its own folder-trust prompt.
- **`CLAUDE.md`** is read only if it is a regular file, or a symlink that resolves to a regular file inside the project; other symlinks are ignored with a warning. Claude reads it from `/workspace`, so a relative symlink works there; for an absolute one, ccpod adds the content to the user-level `CLAUDE.md` instead.

## Example

```yaml
# .ccpod.yml at the repo root
profile: personal              # which profile to base on
merge: deep                    # "deep" (default) | "override"

claudeArgs:
  - "--model"
  - "opus"

config:
  claudeMd: append             # "append" (default) | "override"

ports:
  list:
    - "4000:4000"

env:
  - LOG_LEVEL=debug

# Only honored if the profile sets allowProjectServices: true
services:
  redis:
    image: redis:7
    ports:
      - "6379:6379"
```

## Schema

Unknown keys are reported with a warning, and a suggestion when they look like a typo.

| Field | Type | Notes |
|---|---|---|
| `profile` | string | Which profile to use. Falls back to `default`. |
| `merge` | `deep` \| `override` | How to combine ccpod settings with the profile. `deep` (default): project adds to/appends profile values. `override`: project sections fully replace the profile's (omitted fields revert to schema defaults, except `init` and `claudeArgs` when the profile does not let the project set them; `ports.list` is always concatenated). See [Merge Strategies](../merge/). |
| `claudeArgs` | string[] | Extra CLI flags passed to `claude`, after the profile's. Only `--model`, `--effort`, `--fallback-model` and `--verbose` **unless the profile sets `allowProjectClaudeArgs: true`**; with it, `merge: override` replaces the profile's flags. |
| `init` | string[] | Shell commands run in `/workspace` as `node` before Claude starts. Deep: appended after profile commands. Override: replaces. **Ignored unless the profile sets `allowProjectInit: true`**, and when profile has `isolation: true`. |
| `config.claudeMd` | `append` \| `override` | `append`: Claude gets the profile's `CLAUDE.md` and the project's. `override`: only the project's, if it has one. |
| `network` | — | Not honored. Network policy is profile-owned; a project `network:` block is ignored with a warning. See [Network Policy](../../features/network/). |
| `security`, `resources` | — | Not honored, with a warning. Only the profile sets the container's privileges and limits. |
| `ports` | object | Extra port mappings (`list`, `autoDetectMcp`). |
| `services` | object | Extra sidecars; one with the name of a profile sidecar replaces it. **Ignored unless the profile sets `allowProjectServices: true`**, and with `network.policy: restricted` also lists the name in `network.allow`. |
| `env` | string[] | Extra env entries. Each is `KEY=value` (literal), or a bare `KEY` (forward host var — **ignored unless the profile lists `KEY` in `allowProjectEnvForward`**). Unlike profile and `--env`, project entries may **not** use `${VAR}` interpolation — a malicious project repo could otherwise exfiltrate host secrets. See [profile env reference](../../profiles/configuration/#env). |

> **Note:** If the profile has [`isolation: true`](../../profiles/configuration/#isolation), this entire file is ignored — the profile config is used as-is regardless of what `.ccpod.yml` contains.

## Inspecting the result

```sh
ccpod config show              # print resolved merged config
ccpod config show --explain    # explain sources, ignored inputs and runtime-rejected values
ccpod config validate          # validate without running
```

`ccpod config show` displays the merged view; `--explain` adds the provenance of effective values and explains project entries ignored by policy. It reports runtime-rejected project inputs as errors and exits non-zero, rather than implying that `ccpod run` can use them. Env values are redacted; host environment values are not resolved by this command.
