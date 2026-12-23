---
title: Restrict Claude Code's Network Access
description: Limit the container's outbound traffic with a restricted policy and a host allow-list. It fails closed if firewall rules fail.
---

`network` in the profile decides what the Claude container can reach. The setup wizard (`ccpod init`, `ccpod profile create`) suggests a filtered network: only the hosts listed in `profile.yml`, checked by host name. Profiles made before that suggestion existed keep what they have, and a profile without a `network` section has full access.

## What the wizard writes

With the choice "Filtered", the new profile gets `policy: restricted`, `filter: hostname` and this list, which you can edit:

| For | Hosts |
|---|---|
| Claude Code updates, plugin downloads, documentation | `downloads.claude.ai`, `code.claude.com` |
| npm, bun, pnpm, yarn, native modules | `registry.npmjs.org`, `registry.yarnpkg.com`, `repo.yarnpkg.com`, `nodejs.org` |
| pip, uv | `pypi.org`, `files.pythonhosted.org`, `releases.astral.sh` |
| cargo, rustup | `index.crates.io`, `static.crates.io`, `static.rust-lang.org` |
| Go modules | `proxy.golang.org`, `sum.golang.org` |
| GitHub: clones, API, downloads, LFS downloads | `github.com`, `api.github.com`, `codeload.github.com`, `raw.githubusercontent.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`, `github-cloud.githubusercontent.com` |
| GitLab | `gitlab.com` |
| Claude's check before a WebFetch (only with `auth.type: proxy`; other types always have it, except with `auth.viaProxy`) | `api.anthropic.com` |

Everything else is blocked. You will notice that with:

- **Web pages.** Claude's WebFetch only works for listed hosts. Web search works, because it runs on Anthropic's side.
- **MCP servers over HTTP.** Add their host. Connectors from claude.ai need `mcp-proxy.anthropic.com`.
- **Large Go modules and Go toolchains.** Their downloads redirect to `storage.googleapis.com`. It is not on the list, because anyone can store data there.
- **git over SSH**, database clients and other programs that do not use an HTTP proxy. See [Filter by host name](#filter-by-host-name).

**Code hosts and registries also work as a way out.** Someone who controls what Claude does could push your code to their own GitHub repository, or publish it in a package. The list makes that harder than an open network, not impossible. For code you do not trust, [remove what you do not need](../../guides/untrusted-repos/).

## See what was refused, and allow it

When a session ends, ccpod names the hosts the filter refused. During a session, run this in the project's directory on your machine:

```sh
ccpod exec -- cat /run/ccpod/egress.log
```

Add a host you trust to `network.allow` (`ccpod profile edit <name>`), then end the session and start a new one.

## Full mode

```yaml
network:
  policy: full
```

The container is attached to a standard bridge network with normal outbound. Claude, and any code it runs, can send your project and its credentials anywhere.

## Restricted mode

```yaml
network:
  policy: restricted
  allow:
    - api.github.com
    - registry.npmjs.org
```

The hosts Claude Code itself needs are always allowed, so do not list them:

| `auth.type` | Always allowed |
|---|---|
| `api-key` | `api.anthropic.com`, `platform.claude.com` (Claude Code checks at its first start that it can reach both) |
| `oauth` | `api.anthropic.com`, `claude.ai`, `platform.claude.com` |
| `oauth-token` | `api.anthropic.com`; the token is never refreshed |
| `proxy`, or `api-key` with `viaProxy` | only the auth proxy's port on the host. Add `api.anthropic.com` if you want WebFetch: Claude Code asks it whether a site is safe |

[Sidecars](../sidecars/) declared in the profile are allowed as well.

What happens:

1. ccpod adds the capabilities `NET_ADMIN` and `NET_RAW` to the container so the entrypoint can write iptables rules. Claude itself does not have them, and `no-new-privileges` keeps it from getting them, whatever [`security.privileges`](../../profiles/configuration/#security) says.
2. At container start, the entrypoint applies these OUTPUT rules **before** launching Claude:
   - `ACCEPT` loopback and established/related connections
   - `ACCEPT` DNS (UDP + TCP port 53) to the nameservers listed in `/etc/resolv.conf` only, not to any host
   - For each entry in `allow`: resolve hostname → IPv4 and IPv6 addresses, then `ACCEPT` each. IPs and CIDRs are used directly. A host that does not resolve is reported and stays blocked.
   - `DROP` all other outbound
3. The resolution happens once at startup — if a domain's IPs rotate during your session, reconnection to new IPs will be blocked until you restart the container.

Restricted mode fails closed: if `iptables` is unavailable, or a loopback, established-connection, or default-deny rule cannot be installed, the container exits instead of running with unrestricted outbound access. IPv6 is locked down the same way. Some rootless and VM-based container runtimes do not support these rules. To use one of them anyway, set `policy: full`.

## Filter by host name

By default the firewall works with IP addresses. That leaves two gaps: allowing a host behind a CDN also allows the other sites on the same addresses, and DNS lookups can carry data out. `filter: hostname` closes both, for tools that use HTTP or HTTPS:

```yaml
network:
  policy: restricted
  filter: hostname
  allow:
    - registry.npmjs.org
    - "*.example.com"          # every subdomain, but not example.com itself
    - git.example.com:8443     # another port; without one, 443 and 80 are allowed
```

The entrypoint then starts a small proxy inside the container, as a user of its own. Only that user gets DNS and outbound connections. Claude and everything it starts can reach the proxy, `localhost`, allowed sidecars and, with `auth.type: proxy` or `auth.viaProxy`, the auth proxy on the host. The proxy:

- connects only to host names on the list, and to IP addresses or CIDR ranges on the list
- checks that the TLS server name matches the host that was asked for, and refuses an encrypted ClientHello (ECH)
- refuses a listed name that resolves to a private, link-local or loopback address. For an internal server, list its address or range as well as its name
- logs what it refused, without URLs or contents, to `/run/ccpod/egress.log` in the container: `ccpod exec -- cat /run/ccpod/egress.log`

If the proxy cannot start, the container does not start. If it stops later, the network stays blocked until you restart the container.

ccpod sets `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (upper and lower case) and `NODE_USE_ENV_PROXY=1`, and ignores your own proxy variables from the profile. Claude Code, git over HTTPS, curl, wget, npm, bun, pip, uv, gh and Node.js 24+ follow them. Others need help or do not work:

| Tool | What to do |
|---|---|
| git over SSH | Use [HTTPS with a token](../ssh/#private-repositories-over-https) |
| Java, Gradle, Maven | Pass `-Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=3118` |
| Programs that ignore proxy variables, database clients, UDP and QUIC | Blocked. Use `filter: address` if you need them |
| Chromium and other browsers | They usually send ECH-like data, which is refused |
| A company proxy on the host's network | Not supported; the container must have direct access |

Sidecars are allowed by address, on every port. A sidecar has its own unrestricted network, so do not declare one in the profile that relays traffic for the container.

This mode needs a current image. ccpod updates an old copy of the official image by itself, and refuses to start on any other image without support. Images built from the official one have it. If you build from your own copy of the official Dockerfile, run `ccpod image init --force` first, which overwrites your changes. Older versions of ccpod do not know `network.filter` and filter by address: 0.8 prints a warning about the unknown key, earlier ones say nothing.

What it does not stop: data sent to an allowed host. That includes accounts of other people on it, a different `Host` header inside an encrypted connection (some CDNs route by it), and, with a `*.` entry, DNS lookups that reach that domain's own servers. As under every policy, `init` commands and plugin installs run before the network is restricted. Until it is, Claude's `settings.json` has only `enabledPlugins`, and saved MCP servers are missing, so that a synced config cannot run code there; `claude` runs in its safe mode, without hooks, plugins, skills and MCP servers. An `init` command can therefore add an MCP server, but not see or remove a saved one, and what it writes to a `*.json` file that your config also has is replaced. A variable that an install needs, such as a token for a private marketplace, belongs under `env:` in the profile, not in `settings.json`.

## Project config cannot change the policy

The network policy, filter and allow-list are owned by the profile. If a project's `.ccpod.yml` declares `network:` settings, ccpod prints a warning and ignores them, whatever the `merge` strategy. Otherwise an untrusted repo could downgrade a `restricted` profile to `full` or widen the allow-list. To allow another host for a project, add it to the profile.

## Caveats

- With the default filter, resolution is done **once at container start**. IPs resolved at startup remain allowed even if DNS changes; new IPs for the same hostname are blocked until container restart.
- Unless you set `filter: hostname`, the filter works on IP addresses, not names. Allowing a host behind a CDN also allows other sites on the same addresses. DNS queries to the container's resolver are allowed, so data can still leak through DNS lookups.
- Loopback (`lo`) is always allowed, so MCP servers running inside the container remain reachable.
- Sidecars from a team's [`ccpod-shared.yml`](../../profiles/team/#share-plugins-sidecars-and-commands) start only if `allow` lists their names.
- Sidecars declared in the profile are allowed automatically; their names are resolved once at startup. Sidecars that a project declares are not started, with a warning, until you add their service names to `allow` in the profile: a sidecar has unrestricted network access, so a repo could use one to get around the filter. That includes a project service that replaces one of the profile.
- Restricted mode is a defense-in-depth tool, not a sandbox. Combine with ephemeral state and no SSH agent forwarding for sensitive work.
