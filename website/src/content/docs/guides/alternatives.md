---
title: ccpod and the Alternatives
description: When Claude Code's Bash sandbox, a dev container, Docker Sandboxes, a virtual machine or a cloud session fits better than ccpod, and when ccpod does.
---

There are several ways to run Claude Code apart from the rest of your machine. This page says when each one fits. It is based on each product's own documentation, read on **22 December 2026**; we did not test the other tools. They change quickly, so follow the links before you decide. Anthropic keeps [its own comparison](https://code.claude.com/docs/en/sandbox-environments).

## At a glance

| | Boundary | Your personal Claude setup | Docker for the agent |
|---|---|---|---|
| **ccpod** | Container, shared kernel | From a profile | No |
| **[Bash sandbox](https://code.claude.com/docs/en/sandboxing)** | OS limits on shell commands only | Used as is | [Outside the sandbox](https://code.claude.com/docs/en/sandbox-troubleshooting#docker-commands-fail) |
| **[Dev container](https://code.claude.com/docs/en/devcontainer)** | Container, shared kernel | Kept in a volume, or set in the repo | If you [add it](https://containers.dev/features) |
| **[Docker Sandboxes](https://docs.docker.com/sandboxes/security/isolation/)** | Virtual machine | [Skills only](https://docs.docker.com/sandboxes-cli/faq/); kits for shared setups | Yes, its own engine |
| **[coop](https://github.com/trailofbits/coop)** | Virtual machine | [Selected files](https://github.com/trailofbits/coop/blob/main/docs/claude-integration.md) from `~/.claude` | Yes, its own engine |
| **[Cloud session](https://code.claude.com/docs/en/claude-code-on-the-web)** | Virtual machine, remote | [Not used](https://code.claude.com/docs/en/cloud-environments); the repo's is | Yes |

## Claude's Bash sandbox

`/sandbox` limits where shell commands can write and what they can connect to. It needs no container and little setup, and Claude keeps using your tools and config. Choose it when you trust the code, follow along, and want to catch mistakes.

The documentation says it [is not a security boundary](https://code.claude.com/docs/en/sandboxing): hooks, MCP servers and Claude's file tools run outside it. The separate [sandbox runtime](https://code.claude.com/docs/en/sandbox-environments#sandbox-runtime), a beta, covers the whole Claude process.

## Dev containers

A [dev container](https://containers.dev/) is defined in the repo and works with VS Code, JetBrains IDEs, GitHub Codespaces and others. It can use [Docker Compose](https://code.visualstudio.com/docs/devcontainers/create-dev-container) for services. Choose it when the whole team should develop in the same container, editor included, or when the repo has one already.

It describes one repo's environment, where a ccpod profile describes your Claude setup for all of them. The boundary is the same kind as ccpod's. Anthropic advises using dev containers [only with trusted repositories](https://code.claude.com/docs/en/devcontainer), and publishes an example with a firewall.

## Docker Sandboxes (`sbx`)

Each [sandbox](https://docs.docker.com/sandboxes/security/isolation/) is a small virtual machine with its own kernel and Docker engine. Outbound traffic is [blocked unless a rule allows it](https://docs.docker.com/sandboxes/security/defaults/), and a proxy on the host can add credentials so that the agent does not see them. Choose it when you want a stronger boundary than a container, the agent must build or run containers, or you use other agents too.

It requires [signing in to Docker](https://docs.docker.com/sandboxes-cli/install/). Local sandboxes need macOS on Apple silicon, Windows 11, or Ubuntu with KVM. You share a setup through [kits](https://docs.docker.com/sandboxes-cli/use-kits/) and, still experimental, [environment files](https://docs.docker.com/sandboxes-cli/configuration/environment-files/).

## Other virtual machines

[coop](https://github.com/trailofbits/coop), from Trail of Bits, runs Claude Code and other agents in virtual machines, [with Firecracker on Linux and Lima on macOS](https://github.com/trailofbits/coop/blob/main/docs/getting-started.md) (Apple silicon). You can also set up a machine yourself, for example [with Lima](https://lima-vm.io/docs/examples/ai/).

Choose a virtual machine for code you believe is hostile. What you mount into it, and the credentials you give it, are still exposed.

## Cloud sessions

[Claude Code in the cloud](https://code.claude.com/docs/en/claude-code-on-the-web) runs in a virtual machine that Anthropic manages by default, and keeps going when you close your laptop. The [environment](https://code.claude.com/docs/en/cloud-environments) limits the network to an allow-list by default and includes Docker, PostgreSQL and Redis. Choose it to hand off work, or to keep code off your machine altogether.

It needs a Claude subscription, and a GitHub connection to clone from GitHub. It does not read your personal `~/.claude`.

## When ccpod fits

- You want **one Claude setup in many repos**, or on several machines, [synced from git](../../profiles/team/).
- Your projects need **[local services](../../features/sidecars/)** such as a database, started together with Claude.
- You already use **plain Docker**, OrbStack, Colima or Podman on macOS or Linux, and want no other account or virtual machine.
- You trust the code more or less, but want Claude's commands kept away from your other files, with a [filtered network](../../features/network/#filter-by-host-name).

## When it does not

- **Hostile code.** The container shares the kernel. [A stricter profile](../untrusted-repos/) lowers the risk but does not make it a virtual machine.
- **An agent that builds or runs containers.** ccpod does not give Claude access to Docker.
- **Agents other than Claude Code**, or native Windows.
- **Hiding every credential from the agent.** ccpod can keep the Anthropic [API key or Claude login](../../profiles/configuration/#auth-required) on the host, but not by default, and code in the container can still use it while the session runs. Other secrets that you forward, such as `GITHUB_TOKEN`, are readable in the container.
