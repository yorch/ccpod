---
"ccpod": minor
---

With `network.policy: restricted`, a sidecar that a project declares no longer starts unless `network.allow` in the profile lists its name. Until now it started, and only connections from the Claude container to it were blocked: the sidecar, which has unrestricted network access, could still connect to the Claude container and carry data out from there. This concerns only profiles with `allowProjectServices: true`.
