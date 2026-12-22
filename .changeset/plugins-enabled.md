---
'ccpod': patch
---

Plugins listed in a profile are enabled on every run. They were only active in the container that installed them, and silently off afterwards. This needs the image of this release: run `ccpod image pull`.
