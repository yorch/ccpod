---
'ccpod': patch
---

- `ccpod image pull` gets the newest image; it did nothing when a copy existed. `ccpod run` warns when the official image on this machine is older than ccpod.
- A session that leaves `.claude.json` empty or cut short no longer overwrites the saved one.
- `ccpod down` stops a container that starts while it runs.
- A FIFO or socket in a profile's config directory is skipped instead of hanging the run.
