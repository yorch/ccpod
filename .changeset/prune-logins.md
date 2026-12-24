---
'ccpod': patch
---

`ccpod prune` now also removes the MCP servers, MCP logins and settings that deleted projects left in `~/.ccpod/credentials/<profile>/`. The Claude login and other shared settings stay. ccpod records each project's path from this version on, so what a project saved before is kept until it has run once more. Prune says how many such projects there are, and where to read how to remove those of projects you have already deleted.

Prune no longer takes a project for deleted when the directory above it is empty, as a mount point is while its drive is not mounted. It keeps the state, logins and plugins of such a project and names it.
