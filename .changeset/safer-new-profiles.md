---
'ccpod': minor
---

**Profiles created by `ccpod init` and `ccpod profile create` are more restrictive.** Existing and installed profiles keep their settings.

- **Network:** the wizard suggests a network filtered by host name, with a list of package registries, GitHub, GitLab and what Claude needs written to `profile.yml`. Other hosts are blocked, including web pages Claude tries to fetch. You can edit the list or choose full access instead.
- **SSH:** the SSH agent is off unless you turn it on in full mode. The docs show how to use private repositories over HTTPS with a token.
- When a session ends, ccpod names the hosts the filter refused (needs the image of this release: `ccpod image pull`).
- An old copy of the official image is updated automatically when the profile filters by host name. Other start-up errors of the filter say how to fix them.
- `ccpod init` without a terminal fails at once instead of hanging.

**Changes for existing profiles with `network.policy: restricted`:**

- The container can now reach the sidecars declared in the same profile without listing them in `network.allow`. If you kept one blocked on purpose, note that this no longer works. Sidecars declared by a project stay blocked unless listed; ccpod now warns and names what to add. Project service names with a dot are refused, because they could pass for an allowed internet host.
- With `auth.type: api-key`, `platform.claude.com` is allowed. Without it, the first start of Claude Code failed.
