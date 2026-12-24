---
title: Run Claude Code on Untrusted Repos
description: Confine Claude Code to a container with a restricted network, no SSH access, and isolated state when working on code you did not write.
---

Pointing an AI agent at a repo you did not write is a trust problem: the repo's files, `CLAUDE.md`, and settings all end up in front of a tool that can run commands. ccpod does not make that risk disappear, but it lets you shrink what a bad repo can reach. A container shares the host's kernel: for code you believe is hostile, use [a virtual machine](../alternatives/). This guide builds a dedicated `sandbox` profile for that job.

## 1. Create a separate profile

Keep untrusted work out of your everyday profile so loosening one never loosens the other.

```sh
ccpod profile create sandbox
```

The wizard already suggests a filtered network and no SSH. Its list of allowed hosts is made for everyday work, so shorten it here: GitHub, GitLab and package registries are also places to send data to. Edit `~/.ccpod/profiles/sandbox/profile.yml`:

```yaml
name: sandbox
description: Untrusted repos. Restricted network, no SSH, ephemeral state.

config:
  source: local
  path: ~/.my-claude-config

image:
  use: ghcr.io/yorch/ccpod:latest

auth:
  type: api-key
  keyEnv: ANTHROPIC_API_KEY_SANDBOX
  viaProxy: true   # the key stays on the host

state: ephemeral

isolation: true

ssh:
  agentForward: false
  mountSshDir: false

network:
  policy: restricted
  filter: hostname
  allow: []   # what Claude itself needs is always allowed

resources:    # adjust to your machine
  memory: 4g
  cpus: 2
  pids: 2048
```

`config.path` can point at an empty directory if you do not want your usual settings and skills inside the sandbox, or at a trimmed copy of your config as described in [Move your `~/.claude` config into a profile](../migrate-claude-config/).

Each section below explains one of these choices.

## 2. Restrict the network

With `policy: restricted`, the entrypoint installs firewall rules before Claude starts and drops all outbound traffic except loopback and the hosts in `allow`. `filter: hostname` sends HTTP and HTTPS through a proxy that checks the host name, and blocks DNS lookups and everything else. Without it, the filter works by IP address and DNS stays open. Sidecars declared in the profile are reachable, those of a project do not start unless `allow` lists them. If the rules cannot be installed, the container exits instead of running open.

Start with an empty list instead of the wizard's, and add hosts as Claude needs them, for example a package registry:

```yaml
network:
  policy: restricted
  filter: hostname
  allow:
    - registry.npmjs.org
```

When a session ends, ccpod names the hosts that were refused; during one, `ccpod exec -- cat /run/ccpod/egress.log` shows them. See [Network Policy](../../features/network/#filter-by-host-name) for the details and the tools that do not work this way.

## 3. Give it no SSH access

Both `agentForward` and `mountSshDir` are off in the profile above, so the container cannot use your keys. If Claude needs to clone a private repo, pass a narrowly scoped token instead and add your git host to `network.allow`:

```yaml
env:
  - GITHUB_TOKEN
init:
  - gh auth setup-git
```

See [Private repositories over HTTPS](../../features/ssh/#private-repositories-over-https).

## 4. Keep state ephemeral, or isolate it per project

`state: ephemeral` wipes Claude's history and todos when the container exits. If you want history to persist, isolate it per project so one repo's conversations are never visible to another:

```yaml
state: persistent
stateIsolation: per-project
```

See [State Persistence](../../features/state/).

Installed plugins are separate for each project by default. Leave `pluginIsolation` at `per-project`: with `per-profile`, a repo could alter a plugin that Claude later runs in another project, with that project's files and login.

## 5. Use a dedicated API key

The profile above reads its key from `ANTHROPIC_API_KEY_SANDBOX`, so you can create a separate key with its own spend limit and revoke it without touching your main one.

With `viaProxy: true`, the repo's code cannot read that key: a proxy on the host adds it to the requests. The code can still use the proxy while the session runs, for its own requests and at your cost, so keep the spend limit. See [`auth`](../../profiles/configuration/#auth-required).

`auth.type: proxy` does the same for a Claude login: the container never receives your OAuth credentials at all. With `auth.type: oauth` it does: the projects of a profile are kept from each other's MCP servers and logins, but they share the Claude login, and a repo's code can copy it or replace it with one of its own, which your other projects would then use.

## 6. Ignore the repo's own config

`isolation: true` makes Claude ignore the repo's settings, hooks, skills and `CLAUDE.md`, and ccpod ignore its `.ccpod.yml`. This matters most for headless runs, which apply the repo's settings without asking.

If you remove it because you want the repo's `CLAUDE.md`, the rules below still apply.

A repo's `.ccpod.yml` is treated as untrusted. These profile flags are off by default, so leave them off in the sandbox profile:

| Flag | What it would allow |
|---|---|
| `allowProjectServices` | The repo starts its own sidecar containers. With a restricted network, only those whose names are in `network.allow`. |
| `allowProjectClaudeArgs` | The repo passes any flag to `claude`, for example to skip permission prompts or to redirect API traffic. |
| `allowProjectInit` | The repo runs its own init commands. |
| `allowProjectHostMounts` | The repo's sidecars mount host paths. Only matters when `allowProjectServices` is also on. |
| `allowProjectEnvForward` | A list of host variable names (for example `GITHUB_TOKEN`) the repo may forward into the container by name. Empty by default, so a repo cannot pull your secrets out of your shell. Keep it empty in the sandbox profile. |

The repo can never change the network policy or allow-list, the container's privileges or its limits. It cannot set environment variables that would redirect your credentials or hijack the container (`ANTHROPIC_API_KEY`, `HTTPS_PROXY`, `PATH`, `LD_PRELOAD`, `NODE_OPTIONS`, `CLAUDE_*`, `GIT_*`, and similar), and it cannot use `${VAR}` interpolation to read host variables. `CLAUDE.md` is read only when it resolves to a regular file inside the repo, so a symlink cannot point at files like `~/.ssh` or `~/.aws/credentials`; escaping links are ignored with a warning.

## 7. Limit what it can use up

By default a container can have at most 4096 processes, which stops fork bombs, but a repo's code can take all memory and CPU of the machine. `resources` limits those too; see the [reference](../../profiles/configuration/#resources) for the values.

Leave `security.privileges` at its default, `minimal`: code in the container then cannot become root there, which takes away one step towards an escape. If a repo needs system packages, put them in a Dockerfile rather than allow `sudo`.

## 8. Run it explicitly

Select the profile on the command line rather than relying on anything inside the repo. (If a repo's `.ccpod.yml` names a `profile:`, ccpod asks you to approve it the first time and remembers the answer; `--profile` never prompts and always wins.)

```sh
cd path/to/untrusted-repo
ccpod run --profile sandbox
```

## What this does not protect against

- **The project is mounted read-write** at `/workspace`. Claude, or anything it runs, can modify or delete files in that directory. Work on a fresh clone or a branch.
- **A git worktree shares its repository.** If the project is a linked worktree, the container can write to the repository it belongs to, including hooks that git on your host would run in your other checkouts. Use a separate clone, or set `git.worktree: false`. In any checkout, look at `.git/hooks` and `.git/config` before running git on the host after an untrusted session.
- **Commits need a name.** Your global git `user.name` and `user.email` are visible in the container unless the profile sets `git.identity: false`.
- **Without `isolation: true`, project Claude settings apply once you trust the folder.** Claude Code asks "Trust this folder?" the first time in each project; after a yes, the repo's `.claude/settings.json` (hooks, `env`, permissions) applies inside the container. **Headless runs never ask**: `ccpod run "prompt"` applies the project's settings and hooks at once, because that is how `claude -p` works. Those settings can set `ANTHROPIC_BASE_URL` and so send your API key or token to another server.
- **The kernel is shared.** Restricted mode limits where traffic can go, and dropped privileges make an escape harder, but a kernel bug reaches the host. There is no limit on disk use either.

For a full list of what ccpod enforces, see [Internals](../../reference/internals/).
