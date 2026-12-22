---
'ccpod': patch
---

- The merged-config cache follows file contents instead of modification times: a `git checkout` of your config no longer rebuilds it, and making a hook executable is picked up.
- `ccpod image init` errors carry the same `error:` prefix as every other command.
