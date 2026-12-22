---
title: Quick Start — Run Claude Code in Docker
description: Set up ccpod and run your first Claude Code session in a Docker container in under five minutes. Init wizard, profile creation, and headless mode.
---

This guide gets you from a fresh install to an interactive Claude session in your project. You need a running container runtime: Docker, OrbStack, Colima or Podman.

## 1. Run the wizard

```sh
ccpod init
```

The wizard first asks which mode you want:

- **Quick** — auth only, sensible defaults for everything else. Done in ~3 steps.
- **Full** — also configures network policy, session state, SSH, and Docker image.

Both modes:
- Detect your container runtime (Docker / OrbStack / Colima / Podman)
- Ask for your auth method — detected options are offered first: host Claude Code OAuth (macOS Keychain), `ANTHROPIC_API_KEY` if set in your environment, or auth copied from an existing profile
- Create a `default` profile at `~/.ccpod/profiles/default/profile.yml`

The base image is pulled automatically on first `ccpod run`.

You can re-run `ccpod init` later to add another profile.

## 2. Start a session

```sh
cd path/to/your/project
ccpod run
```

The project is mounted at `/workspace` inside the container: the directory that holds `.ccpod.yml` if there is one, otherwise the current directory. Claude starts there. Exit the session and the container shuts down. Conversation history is wiped unless your profile sets `state: persistent`.

> **Tip:** If you skip `ccpod init`, running `ccpod run` from any directory launches the wizard when no `default` profile exists and you are at an interactive terminal (non-interactive and headless runs error out and point you at `ccpod init`).

## 3. Use a different profile

```sh
ccpod run --profile team
```

Or pin a profile to a project by adding `.ccpod.yml`:

```yaml
# .ccpod.yml
profile: team
```

ccpod walks up from `$PWD` to find this file, so any subdirectory of the repo works. The first time a project selects a non-default profile, ccpod asks you to approve it once and remembers the approval.

## 4. Headless mode

Pass a quoted prompt or a prompt file. Only Claude's answer goes to stdout, piped input reaches Claude, and ccpod exits with Claude's status code:

```sh
ccpod run "summarize the README"
ccpod run --file prompt.txt
git diff | ccpod run "review this diff"
```

Headless runs never ask whether to trust the folder: hooks and settings in the repo's `.claude/` apply at once. Before you run one on code you do not trust, for example a pull request in CI, set [`isolation: true`](../../profiles/configuration/#isolation) in the profile.

## What's next

- [Profiles](../../profiles/overview/) — the unit of portability.
- [Project config](../../project-config/overview/) — overlay a profile per repo.
- [State persistence](../../features/state/) — keep history between sessions.
- [CLI reference](../../reference/cli/) — every command and flag.
