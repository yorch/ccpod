---
'ccpod': minor
---

- New `auth.type: oauth-token`: use a long-lived token from `claude setup-token` (env var or `tokenFile`). It needs no refresh, which suits headless runs and several containers at once.
- New `ccpod state isolate`: switches an older profile whose projects share one history to `stateIsolation: per-project`, and copies the history to a project you choose. The original is kept. Affected profiles are mentioned once at start and in `ccpod doctor`.
- Prompt history (up arrow, `Ctrl+R`) is kept with the rest of the persistent state. This needs the image of this release: run `ccpod image pull`.
- The project `CLAUDE.md` no longer reaches Claude twice. With `claudeMd: override`, only the project's is used, as before. Relative `@imports` in it work, and it cannot import files from outside the project without Claude asking you.
