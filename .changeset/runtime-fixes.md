---
'ccpod': minor
---

Container runtime, sidecar and untrusted-repository fixes.

Security:
- A project's `.claude/` is no longer merged into the user-level config. Its `env`, hooks and permissions applied before Claude Code asked whether to trust the folder, so a cloned repo could redirect API traffic. Claude still reads `/workspace/.claude` itself, under its own trust prompt.
- Trusting one project no longer trusts every project of the same profile. You are asked once more per project after upgrading; MCP servers you added are kept.
- `isolation: true` now also stops Claude from reading the project's own settings, skills and `CLAUDE.md`.
- `auth.type: proxy` on Linux listens on the Docker bridge address only. It listened on all interfaces whenever no other container was running.
- A git-sourced profile cannot use symlinks to read files outside its checkout.

Sidecars:
- Services are reachable by name (`db`), as documented.
- A second `ccpod run` reuses running sidecars instead of failing with a name conflict.
- Networks are per profile and project, so two profiles can both declare `db`. `ccpod prune` removes the old ones.

Upgrading: run `ccpod down --all` first. A container started from a subdirectory by an older version is not found by project any more, and per-project history from such a directory stays under its old name.

Running:
- Running from a subdirectory of a project with a `.ccpod.yml` mounts the whole project and starts in that subdirectory (never above the git repository you are in). ccpod prints the mounted directory. `down`, `logs`, `state clear` and `config show` follow the same rule.
- Headless output on stdout is only Claude's answer, piped stdin reaches Claude, prompts may start with `-`, and options such as `-- --model opus` work together with a prompt.
- An unquoted prompt (`ccpod run fix the tests`) is an error instead of running `fix`.
- Reattaching warns when the options or config changed since the container started.
- Closing the terminal stops a proxy-mode container.
- `--rebuild` really rebuilds (fresh base image, no layer cache).
- The same host port in the profile and `.mcp.json` no longer breaks startup.
- Running as root uses the project owner's uid, or warns when the project belongs to root.

Auth and state:
- Credentials are written back only when the session changed them, never over a newer login, and with the right owner. `ccpod shell` and `exec` save them too.
- `network: restricted` allows the hosts Claude itself needs, allows IPv4 as well as IPv6 addresses, and reports hosts that do not resolve.
- Proxy mode no longer repeats onboarding on every start, and the `permissive` preset no longer asks for confirmation every time.
- File history, plans and tasks are kept with the rest of the state. New profiles default to `stateIsolation: per-project`; existing ones are unchanged.
- Changing `config.ref` takes effect at once, also with `sync: daily` or `pin` (from the second run after upgrading).

Other: `prune --dry-run` reports everything a real run would remove, `prune` exits non-zero on failures, `profile delete` also refuses while a container is paused, plugin and init failures are shown, and `ps` no longer cuts container names.
