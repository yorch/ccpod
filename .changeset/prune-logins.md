---
'ccpod': patch
---

`ccpod prune` now also removes the MCP servers, MCP logins and settings that deleted projects left in `~/.ccpod/credentials/<profile>/`. The Claude login and other shared settings stay. ccpod records each project's path from this version on, so what a project saved before is kept until it has run once more; prune says how many such projects there are.
