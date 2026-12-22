---
title: What Is ccpod? Claude Code in Docker Explained
description: What ccpod is, what problem it solves, and when to use it. ccpod runs Claude Code in Docker with one reusable setup for all your repos.
---

`ccpod` is a small CLI that runs [Claude Code](https://docs.claude.com/en/docs/claude-code) inside a container, with the entire Claude environment described by a portable **profile**.

## The problem

A typical Claude Code setup lives in `~/.claude/`: settings, plugins, skills, hooks, `CLAUDE.md` and, on Linux, credentials. That directory is:

- **Per-machine.** Move to a new laptop and you start over.
- **Hard to share across repos.** You can commit a `.claude/` directory to a repo, but then each repo has its own copy.
- **Tied to your host.** Claude uses the tools installed there, and its commands can reach your other files unless you restrict them.

## The model

ccpod splits configuration into two layers:

1. A **profile** at `~/.ccpod/profiles/<name>/profile.yml` that defines the Claude environment: image, auth, settings, plugins, `CLAUDE.md`, network policy, sidecar services.
2. A **project config** (`.ccpod.yml`) that lives in a repo and overlays the profile for that project.

`ccpod run` resolves both layers, merges them with documented strategies, and starts a Claude session inside a container with your project mounted at `/workspace`.

## When to reach for it

- You work on multiple machines and want a single source of truth.
- Your team wants a shared Claude config that updates daily from a git repo.
- You want sidecar services (Postgres, Redis) wired to Claude with one config file.
- You want to limit which hosts Claude can connect to.
- You want to keep your host's `~/.claude` untouched while experimenting.

## What ccpod does *not* do

- It does not replace Claude Code — it runs the official binary inside the container.
- It does not require Docker specifically. OrbStack, Colima and Podman work too, and are auto-detected. Podman has no SSH agent forwarding.
- It is not a virtual machine. A container shares the host's kernel, so it is not the right place for code you believe is hostile. See [ccpod and the alternatives](../../guides/alternatives/).
- It does not lock you into a hosted service. Profiles are plain YAML in your home directory or a git repo of your choice.

Ready? Head to [Installation](../installation/).
