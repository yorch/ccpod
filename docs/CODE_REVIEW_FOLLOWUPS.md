# Code Review Follow-ups

Open items from the project's code reviews. Resolved items are removed; their
record is git history and the "Security invariants" section of `AGENTS.md`.
Last refreshed by the 2026-12 review, which also ran ccpod end to end against
real Docker.

## Needs a design decision

- **Git worktrees and submodules do not work in the container.** `.git` is a
  file pointing at a directory outside the project, which is not mounted. The
  pointer is written by the repo, so mounting its target needs the user's
  consent (a hostile `.git` file could name any host path).
- **No git identity.** Commits made in the container fail until the profile
  sets `user.name`/`user.email` through `init`. Forwarding only those two
  values from the host would be a safe default.
- **`network: restricted` filters addresses, not names.** Allowing a host behind
  a CDN allows its neighbours, and DNS queries remain a way out. A filtering
  HTTP proxy with a hostname allow-list would close both.
- **Existing profiles still share state between projects.** Only new ones get
  `stateIsolation: per-project`. Changing the schema default would hide the
  history of existing users; it needs a migration.
- **One session per project and profile.** A second `ccpod run` attaches to the
  first. Parallel sessions need their own container names and credentials.
- **`CLAUDE_CODE_OAUTH_TOKEN`** (from `claude setup-token`) is not an auth type.
  It is long-lived and needs no refresh, so it would suit headless runs better
  than copying the OAuth login.

## Behaviour

- With the `podman` CLI (auto-detected Podman, no `DOCKER_HOST`), `ps`, `down`,
  `state clear` and `prune` fail on Podman 4.9: its `ps --format` has no
  `.Label`. Setting `DOCKER_HOST` to the Podman socket (Docker CLI) works.
- `claude` reads the project `CLAUDE.md` twice: merged into the user-level file
  by ccpod, and natively from `/workspace`.
- `history.jsonl` (prompt history) is not kept with the rest of the state.
- Two concurrent `ccpod exec` without a running container share the first one's
  `-shell` container, which ends with the first command.
- A Ctrl-C during a headless run reaches Claude as SIGTERM, not SIGINT.
- A failed first sidecar start leaves the network behind until `ccpod prune`.
- SSH agent forwarding on macOS follows the documentation of Docker Desktop,
  OrbStack and Lima (Colima) but is unverified on real hardware.
- Plugins installed by one container are disabled in the next one: the install
  persists in the volume, but `enabledPlugins` is in the container's own
  `settings.json`, and the entrypoint skips what is already installed.

## Test coverage gaps

- macOS (Keychain, Docker Desktop, OrbStack) is only covered by mocks.
- The `podman` CLI is only covered by mocks; CI runs Podman through its
  Docker-compatible API.
