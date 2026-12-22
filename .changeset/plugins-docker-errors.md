---
'ccpod': patch
---

`ccpod plugins list` and `plugins update --reset` now report an unreachable Docker instead of claiming there is no plugins volume, and `plugins list` exits non-zero when the volume cannot be read instead of showing it as empty.
