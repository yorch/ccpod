---
'ccpod': minor
---

- `ccpod run --session <name>` runs another session of the same project next to the default one, in its own container. `shell`, `exec`, `logs` and `down` take `--session` too, and `ccpod ps` shows the name. Ports another session already publishes are left out with a warning.
- Headless runs get a container of their own, removed when they end. They no longer fail while a session is open, and several can run at once. Use `--session <name>` to keep the container for `ccpod logs`.
- `ccpod shell` and `ccpod exec` without a running session no longer share a container, so one ending does not end the other.
- Ctrl-C during a headless run reaches Claude as SIGINT, and ccpod always exits with 130.
- Runs started at the same time no longer race to create the sidecars, and a failed first sidecar start no longer leaves its network behind.
- Sessions of one project that overlap no longer overwrite each other's folder trust, MCP servers and settings in `.claude.json`. This needs the image of this release: run `ccpod image pull`.
