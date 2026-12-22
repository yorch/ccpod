---
title: SSH Agent Forwarding for Claude Code
description: Give the Claude Code container SSH access by forwarding your SSH agent or mounting ~/.ssh read-only. Agent forwarding is recommended; Podman has limits.
---

Claude often needs to clone private repos or push commits. ccpod offers two ways to give the container access to your SSH credentials. Both are off in profiles made by the setup wizard, which leaves [HTTPS with a token](#private-repositories-over-https). In a profile without an `ssh` section, agent forwarding is on.

SSH does not work with `network.filter: hostname`, the wizard's suggestion for the network: that filter passes only HTTP and HTTPS. To use SSH, also set `filter: address` (or `policy: full`) and keep your git host in `network.allow`.

## Agent forwarding (recommended for SSH)

```yaml
ssh:
  agentForward: true
  mountSshDir: false
```

ccpod forwards your host's `SSH_AUTH_SOCK` into the container. Claude can use any key your local agent has loaded — without those keys ever touching the container filesystem. So can any code that runs in the container, for as long as the session lasts, on every server that accepts those keys.

Requires `ssh-agent` to be running on the host with your keys added (`ssh-add ~/.ssh/id_ed25519`).

### Known hosts

Together with the agent, ccpod mounts your `~/.ssh/known_hosts` read-only at `/etc/ssh/ssh_known_hosts2`, a global file that ssh reads by default, so git over ssh does not stop at an unknown host key. It holds public keys only, but shows the names of hosts you connect to unless they are hashed (`HashKnownHosts yes`). It is not mounted when `agentForward` is off.

### Where the socket comes from

- **Linux**: the socket in `SSH_AUTH_SOCK`. If it does not exist, ccpod skips forwarding with a warning.
- **macOS, and Docker Desktop for Linux**: containers run in a VM that cannot use a socket of the host. Docker Desktop, OrbStack and Colima offer the agent inside the VM at `/run/host-services/ssh-auth.sock`, and ccpod mounts that. With Colima, start the VM with `colima start --ssh-agent`. Which agent it is, is up to the runtime: Docker Desktop uses the one of your login session, not necessarily the `SSH_AUTH_SOCK` of your shell.

When the socket belongs to another user than the one Claude runs as (Docker Desktop, or ccpod run as root on Linux), the container relays it through `/run/ccpod-ssh-agent.sock`.

### Podman limitation

Agent forwarding is **not supported with Podman**. Podman on macOS runs inside a Linux VM, which cannot use a Unix socket of the host. ccpod skips forwarding with a warning whenever the runtime is Podman, also on Linux. Use `mountSshDir: true` instead.

## Mount `~/.ssh` read-only

```yaml
ssh:
  agentForward: false
  mountSshDir: true
```

Mounts your `~/.ssh` directory read-only at `/home/node/.ssh` (the `node` user's home — the user Claude and git run as). Use this when:

- The host doesn't run an agent.
- You need access to `~/.ssh/config` or `known_hosts` patterns.
- Agent forwarding doesn't work for your setup (rare).

This is broader access than agent forwarding — the container can read every key file. Prefer agent forwarding when possible.

## Both off

```yaml
ssh:
  agentForward: false
  mountSshDir: false
```

The container has no SSH access. For private repos, use HTTPS with a token.

## Private repositories over HTTPS

Create a token that covers only the repositories you need, such as a [fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-token) on GitHub with read and write access to "Contents". Export it on your machine as `GITHUB_TOKEN`, and add this to the profile:

```yaml
env:
  - GITHUB_TOKEN
init:
  - gh auth setup-git
  # When remotes look like git@github.com:org/repo:
  - 'git config --global url."https://github.com/".insteadOf git@github.com:'
```

`gh auth setup-git` makes git use the token for `github.com`; `gh` uses it by itself. Claude can read the token, so keep its rights small. For GitLab, use a project access token and this instead of the `gh` line:

```yaml
env:
  - GITLAB_TOKEN
init:
  - |-
    git config --global credential.https://gitlab.com.helper '!f() { echo username=oauth2; echo "password=$GITLAB_TOKEN"; }; f'
```

## Combining with restricted network

If you set `network.policy: restricted`, remember to add `github.com` (or your git host) to `network.allow` — SSH still needs to reach the host. This only works with the default `network.filter: address`; with `hostname`, use git over HTTPS.
