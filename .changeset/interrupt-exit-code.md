---
"ccpod": patch
---

A headless session that ends right after Ctrl-C now always returns the command's own exit code. Sometimes it was 130 instead.
