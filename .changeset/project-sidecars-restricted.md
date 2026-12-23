---
"ccpod": minor
---

**Changes for existing profiles (security):** With `network.policy: restricted`, a sidecar that a project declares no longer starts unless `network.allow` in the profile lists its name. Until now it started, and only connections from the Claude container to it were blocked: the sidecar, which has unrestricted network access, could still connect to the Claude container and carry data out from there. This concerns only profiles with `allowProjectServices: true`.

- Sidecars that are still running but not allowed are removed when the next session starts, also those that ccpod 0.11 started. Open sessions of the project lose them too. If a profile sidecar runs with another configuration than the profile's, it is replaced. Named volumes stay.
- Two services whose names differ only in upper and lower case are now an error, with any network policy: Docker's DNS ignores case, so one could answer for the other.
