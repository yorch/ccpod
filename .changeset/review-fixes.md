---
'ccpod': patch
---

- Error messages and warnings no longer pass escape sequences from a repo's `.ccpod.yml`, a shared config or Docker on to the terminal.
- `ccpod config validate` finds the mistakes with `auth.viaProxy` that stop `ccpod run`.
