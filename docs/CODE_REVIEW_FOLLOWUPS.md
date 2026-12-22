# Code Review Follow-ups

Open items from the project's code reviews. Resolved items are removed; their
record is git history and the "Security invariants" section of `AGENTS.md`.
Last refreshed by the 2026-12 review, which also ran ccpod end to end against
real Docker.

## Needs a design decision

- **Parallel `oauth` sessions hold copies of one login.** When one container
  refreshes it, the refresh token in the others is void; they have to sign in
  again once their access token expires. `auth.type: proxy` is not affected.

## Behaviour

- `network: restricted` with the default filter, sidecars and custom DNS servers
  (`--dns` in the Docker daemon config): lookups fail once the firewall is up,
  because Docker's resolver forwards them from inside the container. Harmless
  for security. `filter: hostname` allows them.
- `git worktree prune` in a container on an ordinary checkout drops the metadata
  of worktrees outside the project (documented; `git gc` is safe). Mounting each
  one read-only would prevent it, but adds host paths taken from the repo.
- SSH agent forwarding on macOS follows the documentation of Docker Desktop,
  OrbStack and Lima (Colima) but is unverified on real hardware.

## Test coverage gaps

- macOS (Keychain, Docker Desktop, OrbStack) is only covered by mocks.
- The `podman` CLI is only covered by mocks; CI runs Podman through its
  Docker-compatible API.
