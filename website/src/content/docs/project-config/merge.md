---
title: Merge Strategies for Profile and Project Config
description: "How ccpod combines a profile, a project .ccpod.yml, and run-level flags: deep merge versus override, how CLAUDE.md combines, and what is not merged."
---

ccpod merges configuration in layers. Each asset has a documented strategy so the result is predictable.

Merging happens across three independent axes — each has its own control:

| Axis | Controlled by | Configurable? |
|---|---|---|
| ccpod settings (ports, services, env, claudeArgs, init) | `merge` in `.ccpod.yml` | yes |
| `CLAUDE.md` content | `config.claudeMd` in `.ccpod.yml` | yes |
| project `.claude/` (settings, skills, hooks) | — | no — not merged; Claude Code reads it itself |

They are separate flags because the assets have different merge semantics: CLAUDE.md is text (add to or replace the profile's), and ccpod settings vary per asset type.

## Strategy switches

| Setting | Where | Values | Default |
|---|---|---|---|
| `merge` | `.ccpod.yml` | `deep` \| `override` | `deep` |
| `config.claudeMd` | `.ccpod.yml` | `append` \| `override` | `append` |
| `isolation` | `profile.yml` | `true` \| `false` | `false` |

`merge: override` makes the project config replace the profile for the listed sections. `ports.list` is the exception: it is always concatenated, whatever the strategy. `merge: deep` (default) layers the project on top of the profile per asset, with the rules below.

When the profile sets `isolation: true`, **all project config is ignored** — merge strategy, CLAUDE.md, settings.json, env keys, MCP ports, and `.claude/` (Claude Code is started with `--setting-sources user`). The profile config is used as-is. See [Profile Configuration](../../profiles/configuration/#isolation).

## Per-asset rules (deep merge)

| Asset | Rule |
|---|---|
| `.claude/` (`settings.json`, `skills/`, `hooks`, agents, commands) | Not merged. The profile's become Claude's user-level config; Claude Code reads the project's `.claude/` itself from `/workspace`, after its own folder-trust prompt. Claude Code then applies its own precedence (project settings over user settings). |
| `CLAUDE.md` | The profile's becomes Claude's user-level `CLAUDE.md`. Claude Code reads the project's itself from `/workspace`, after the profile's, also when you start in a subdirectory. With `config.claudeMd: override` the profile's is left out if the project has a `CLAUDE.md`. |
| `plugins` | The install list lives in the profile only. |
| `services` | Combined by service name — only if the profile sets `allowProjectServices: true`; otherwise project services are ignored. If the profile restricts the network, its `network.allow` must also list the name. A project service with the name of a profile service replaces it whole; ccpod warns about the settings lost. See [Sidecar Services](../../features/sidecars/#when-to-use-a-profile-sidecar-vs-a-project-sidecar). |
| `claudeArgs` | The project's flags follow the profile's. Flags other than `--model`, `--effort`, `--fallback-model` and `--verbose` need `allowProjectClaudeArgs: true` in the profile; without it, `merge: override` does not drop the profile's flags either. |
| `env` | Union of both lists. Project bare names (host-var forwarding) need `allowProjectEnvForward` in the profile. |
| `ports.list` | Concatenated; project ports bind to `127.0.0.1` only. If the profile and the project publish the same host port, the profile's entry is used. |
| `security`, `resources` | Ignored with a warning; profile-owned. |
| `network` | Ignored. The policy and allow-list are profile-owned; a project that declares `network:` gets a warning. See [Network Policy](../../features/network/). |

## CLI overrides

Run-level flags take final precedence:

| Flag | Effect |
|---|---|
| `--profile <name>` | Override which profile to use. |
| `--env KEY=VALUE` | Inject an env var (or override one already forwarded). |
| `--rebuild` | Force image rebuild / repull regardless of cache. |
| `--no-state` | Force `state: ephemeral` for this run only. |
| `--file <path>` | Headless mode: the prompt is read from this file (relative to the project; absolute paths and `..` are rejected) and run with `claude -p`. |
| `"prompt text"` | Headless mode via inline prompt. Mutually exclusive with `--file`. |
| `-- <args>` | Flags appended verbatim to the `claude` command. Appended after `claudeArgs` from profile/project. |

## Inspecting the result

```sh
ccpod config show
```

The output shows the fully resolved `ResolvedConfig`: image, env (keys only), ports, services, and the `allowProject*` flags and which project entries were ignored. (The merged config directory itself lives under a private per-user dir, `${TMPDIR}/ccpod-u<uid>/`.)
