---
'ccpod': minor
---

**Changes for existing profiles (security):** Claude's container now starts with only the few capabilities its setup needs, and programs in it can no longer become root.

- **What you may notice:** `sudo`, `su` and other setuid programs do not work, for example `sudo apt-get install` in `init:` or in your own image. Neither do programs given file capabilities with `setcap` (except `cap_net_bind_service`). Install packages in the Dockerfile instead.
- **To go back,** set the new `security: { privileges: docker }` in the profile. A project's `.ccpod.yml` cannot, and `ccpod profile install` points it out.

**New:** `resources: { memory, cpus, pids }` in the profile limits what the container can use, for example `memory: 8g`. Memory and CPUs have no limit unless you set one. Processes and threads are now limited to 4096, also in existing profiles; `pids: unlimited` turns that off. Sidecars are not affected.
