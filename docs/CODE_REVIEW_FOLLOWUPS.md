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

- `claude` reads the project `CLAUDE.md` twice: merged into the user-level file
  by ccpod, and natively from `/workspace`.
- `history.jsonl` (prompt history) is not kept with the rest of the state.
- Two concurrent `ccpod exec` without a running container share the first one's
  `-shell` container, which ends with the first command.
- A Ctrl-C during a headless run reaches Claude as SIGTERM, not SIGINT.
- A project path containing `:` cannot be bind-mounted.
- A failed first sidecar start leaves the network behind until `ccpod prune`.
- SSH agent forwarding: `known_hosts` is not provided, a root host needs a
  readable socket, and the macOS socket path is unverified on real hardware.
- `services` deep merge replaces a service of the same name as a whole
  (documented, but surprising when adding one env var).
- `DOCKER_SOCKET_PATH` is outranked by an installed OrbStack.
- `ccpod plugins update` does nothing without `--reset`.
- `ccpod down --all` asks for no confirmation.
- The quick wizard enables SSH agent forwarding without saying so.
- `profile install` and `image init` downloads have no timeout.

## Maintainability

- `init/wizard.ts` (about 670 lines) mixes prompts with auth detection; the
  latter belongs in `src/auth/`.
- `ProfileConfig` / `ProjectConfig` in `src/types/index.ts` duplicate the Zod
  schemas; derive them with `z.infer`.
- Container paths (`/workspace`, `/ccpod/*`) and name prefixes (`ccpod-net-`,
  `ccpod-svc-`, `ccpod-plugins-`) are repeated; move them to `src/constants.ts`.
- About 20 `process.exit(1)` calls remain in commands; prefer throwing and
  `exitWithError`.
- `hashProfileDir` in `src/config/writer.ts` keys on mtimes, so a `git checkout`
  misses the cache. Harmless, but content hashing would be steadier.

## Test coverage gaps

- `src/cli/commands/ps.ts`, `state/clear.ts` and `src/plugins/*` have no unit
  tests.
- `src/update/updater.ts`: rename failure paths.
- macOS (Keychain, Docker Desktop, OrbStack) and Podman are only covered by
  mocks.
