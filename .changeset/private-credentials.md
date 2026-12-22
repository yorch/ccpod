---
'ccpod': minor
---

**Changes for existing profiles (security):** projects that share a profile no longer reach each other through the saved logins:

- Code in the container can no longer read or change `~/.ccpod/credentials/<profile>`. This needs the image of this release; ccpod warns when yours is older (`ccpod image pull`, or `ccpod run --rebuild` for your own Dockerfile) and works with it as before.
- MCP servers, MCP logins and other settings that a session saves now stay in that project. The Claude login, the account, onboarding and a few preferences remain shared. **`claude mcp add -s user` therefore no longer reaches the profile's other projects**; servers you added earlier still do, but you may have to sign in to them once per project. The docs (Persistent or Ephemeral Claude State) show how to give a server to all projects of a profile.
- If you ran code you do not trust with a profile, check once what it may have left for the other projects: `jq '{mcpServers, env}' ~/.ccpod/credentials/<profile>/.claude.json`.
