# Code Review Follow-ups

Open items from the project's code reviews. Resolved items are removed; their
record is git history and the "Security invariants" section of `AGENTS.md`.
Last refreshed by the 2026-12 review, which also ran ccpod end to end against
real Docker.

## Needs a design decision

- **One session per project and profile.** A second `ccpod run` attaches to the
  first. Parallel sessions need their own container names and credentials.

## Behaviour

- With the `podman` CLI (auto-detected Podman, no `DOCKER_HOST`), `ps`, `down`,
  `state clear` and `prune` fail on Podman 4.9: its `ps --format` has no
  `.Label`. Setting `DOCKER_HOST` to the Podman socket (Docker CLI) works.
- Two concurrent `ccpod exec` without a running container share the first one's
  `-shell` container, which ends with the first command.
- A Ctrl-C during a headless run reaches Claude as SIGTERM, not SIGINT.
- `network: restricted` with the default filter, sidecars and custom DNS servers
  (`--dns` in the Docker daemon config): lookups fail once the firewall is up,
  because Docker's resolver forwards them from inside the container. Harmless
  for security. `filter: hostname` allows them.
- A failed first sidecar start leaves the network behind until `ccpod prune`.
- SSH agent forwarding on macOS follows the documentation of Docker Desktop,
  OrbStack and Lima (Colima) but is unverified on real hardware.

## Test coverage gaps

- macOS (Keychain, Docker Desktop, OrbStack) is only covered by mocks.
- The `podman` CLI is only covered by mocks; CI runs Podman through its
  Docker-compatible API.
