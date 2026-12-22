---
'ccpod': minor
---

Config mistakes and CLI typos are now reported instead of silently ignored.

- Unknown keys in `profile.yml` and `.ccpod.yml` print a warning with a suggestion, and fail `ccpod config validate`. Previously `netwrok:` or `polcy: restricted` loaded as the unrestricted default.
- Unknown flags are errors. `ccpod prune --dryrun` used to delete for real.
- Errors are one line that names the file, not a stack trace. `ccpod help [command]` works, and Ctrl+C at a prompt says "Cancelled.".
- A relative `config.path` is resolved against the profile directory. It used to be resolved against the current directory, so the project being opened could supply the trusted profile config.
- A local profile without `config.path` reads `config/` in the profile directory when it exists, and ccpod warns when the config directory is missing.
- Overwriting a profile moves hand-written `config/` files to `config.bak-<timestamp>`.
- `.git` from git-sourced profiles is no longer copied into the container; it could contain a token from the remote URL.
- Git-sourced profiles work when your git config uses `insteadOf` rewrites.
- Only loopback URLs in `.mcp.json` publish a port on the host.
- A `null` in a project's `.claude/settings.json` can no longer erase the profile's permissions.
- `profile install` accepts `../path`, bare file names and GitLab raw/blob links, and fails clearly without a terminal.
- `ccpod doctor` fails when the profile's Dockerfile is missing.
