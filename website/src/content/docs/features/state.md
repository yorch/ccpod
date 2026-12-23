---
title: Persistent or Ephemeral Claude State
description: Keep or wipe Claude Code's history, todos, and project state on exit, shared per profile or isolated per project.
---

Claude Code keeps projects, todos, and feature-flag state under `~/.claude/`. ccpod treats that data as **state** and lets you choose how it lives across runs.

## Modes

| Mode | Storage | Survives container exit? | Survives host reboot? |
|---|---|---|---|
| `ephemeral` *(default)* | tmpfs inside the container | No | No |
| `persistent` | `~/.ccpod/state/<profile>/` on the host | Yes | Yes |

Configure in the profile:

```yaml
state: persistent
```

Override for a single run:

```sh
ccpod run --no-state           # force ephemeral, regardless of profile
```

## What's persisted

When `state: persistent`, the entrypoint symlinks these into the volume:

- `projects/`
- `todos/`, `tasks/`, `plans/`
- `file-history/` (what `/rewind` restores)
- `statsig/`
- `history.jsonl` (your earlier prompts, for the up arrow and `Ctrl+R`)

Settings, plugins, skills, `CLAUDE.md`, and credentials are *not* in this volume — they come from the merged config and credential mounts, so they regenerate cleanly on every run.

## Resetting

To wipe the state directory for a profile:

```sh
ccpod state clear              # current profile (current project only if per-project isolation)
ccpod state clear --profile team   # specific profile
ccpod state clear --all        # all projects for the profile (per-project isolation)
```

This deletes the relevant state directory. The next `ccpod run` recreates it empty.

## Per-project isolation

Profiles created by `ccpod init` set `stateIsolation: per-project`. A profile without the field shares one state directory (`~/.ccpod/state/<profile>/`) between all its projects, so conversation history, todos, and Claude's per-project memory are visible, and writable, across projects. Every project is `/workspace` inside its container, so Claude cannot tell them apart. To switch such a profile, stop its containers and run this in the project that should get the existing history:

```sh
ccpod state isolate                    # asks what to do with the shared history
ccpod state isolate --project ~/app    # copy it to another project than the current one
ccpod state isolate --fresh            # copy it nowhere: every project starts empty
```

It sets `stateIsolation: per-project` in `profile.yml` and copies the shared history to that project. ccpod cannot split the history, because nothing in it says which project a conversation belongs to: the project gets all of it. Pick a project you trust, or use `--fresh`.

Nothing is deleted or moved. The original stays in `~/.ccpod/state/<profile>/`, so you can run the command again in another project before its first session to give that one a copy too. A project that already has its own history is left alone. To undo the switch, set `stateIsolation: per-profile`. To delete the original once you no longer need it, remove everything in that directory except the subdirectories with a 16-character hash for a name (`ccpod state clear --all` removes those too).

If a profile keeps state and does not have the field, ccpod mentions this once when a session starts, and in `ccpod doctor`. Set `stateIsolation: per-profile` if you want to share.

Each project gets its own state directory at `~/.ccpod/state/<profile>/<projectHash>/`, where `<projectHash>` is derived from the project path. State from one project is not visible to another.

Orphaned per-project state dirs — those whose project directory no longer exists — can be cleaned with `ccpod prune`. Each state dir records its project path in a `.ccpod-project` marker; dirs without one, or whose project may be on a drive that is not mounted, are always kept. It also removes the MCP servers and logins that such a project saved under `~/.ccpod/credentials/<profile>/`.

State isolation does not cover installed plugins. They have their own setting, [`pluginIsolation`](../../profiles/configuration/#pluginisolation), which is per project by default; `ccpod state isolate` does not change it.

## Logins and MCP servers

Whatever `state` is, ccpod keeps the login between runs, in `~/.ccpod/credentials/<profile>/`. The projects of a profile share the Claude login, the account, the onboarding and a few preferences such as the theme. All else that Claude saves next to them belongs to the project it was saved in: folder trust, MCP servers and the logins to them. The project's code cannot reach what other projects saved.

So `claude mcp add -s user` adds a server to the current project only. For a server in every project of a profile, put it in the profile. Create `mcp.json` in the profile's config directory:

```json
{
  "mcpServers": {
    "docs": {
      "type": "http",
      "url": "https://mcp.example.com",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    }
  }
}
```

and load it in `profile.yml`:

```yaml
claudeArgs: ['--mcp-config', '/home/node/.claude/mcp.json']
env:
  - DOCS_TOKEN   # for ${DOCS_TOKEN} above
```

`claude mcp list` does not show servers loaded this way; `/mcp` in a session does. If a server needs a sign-in, each project asks for it once. With a restricted network, add the server's host to `network.allow`.

Servers that were added with `-s user` before ccpod 0.11 still reach every project. They are in `mcpServers` in `~/.ccpod/credentials/<profile>/.claude.json`, which you can edit while no session is running; no session changes them any more. Sign-ins to them are renewed per project from now on, so you may have to sign in again once in each. After an upgrade, look through that file once if you used the profile for code you do not trust, because an earlier session could have added servers or an `env` section to it:

```sh
jq '{mcpServers, env}' ~/.ccpod/credentials/<profile>/.claude.json
```

With `auth.type: oauth`, the login itself is in every project's container: its code can use it, copy it, or replace it with another one. For code you do not trust, use a profile of its own, or [`auth.type: proxy`](../../profiles/configuration/#auth-required).

## When to choose which

- **Ephemeral** is the right default. Every session starts without earlier history.
- **Persistent** when you want long-running memory: continued sessions across days, accumulated todos, or session resume across restarts.
- **Per-project isolation** when using the same profile across projects with different trust levels, to prevent cross-project state leakage.

For shared / open-source profiles, prefer ephemeral so contributors aren't surprised by stale state.
