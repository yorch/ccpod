---
'ccpod': minor
---

**An API key can stay on the host.** With `viaProxy: true` next to `auth.type: api-key`, the container gets a random key that only works with a local proxy, and the proxy adds the real one to the requests, as `auth.type: proxy` does for a Claude login. Code in the container cannot read the key or take it along. It can still use it through the proxy while the session runs, so give the key a spend limit.

- `ccpod init` and `ccpod profile create` ask where the key should be. Existing profiles do not change.
- MCP servers and preferences are saved between sessions as usual. This needs the image of this release (`ccpod image pull`).
- An `ANTHROPIC_BASE_URL` under `env:` in the profile, such as an LLM gateway, is used by the proxy.
- `ccpod profile install` now points out a profile that sends prompts and the credential to another address than Anthropic's.
