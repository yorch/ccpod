---
'ccpod': patch
---

- Security: ccpod refuses a per-project state directory that is a symbolic link. While projects shared one state directory, code in a container could plant one, and after a switch to `stateIsolation: per-project` the next run mounted its target read-write.
- A project's `.ccpod.yml` cannot set any `ANTHROPIC_*_BASE_URL`, also for providers added later, or `ANTHROPIC_UNIX_SOCKET`.
