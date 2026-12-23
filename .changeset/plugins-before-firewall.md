---
'ccpod': patch
---

With `network.policy: restricted`, a synced Claude config can no longer run code before the network filter starts. Plugin installs and `init` commands run before it, and Claude applied the `env` of `settings.json` to them, so whoever could push to a team's config repo could get around the filter. An earlier session could do the same through its saved settings. Most of Claude's settings and the saved MCP servers are now held back until the filter is up. Claude itself runs in its safe mode until then, without hooks, plugins and MCP servers. An `init` command cannot see or remove a saved MCP server any more. If a plugin install or `init` command needs a variable from `settings.json`, move it to `env:` in `profile.yml`. This needs the image of this release (`ccpod image pull`).
