---
title: Restrict Claude Code's Network Access
description: Limit the container's outbound traffic with a restricted policy and a host allow-list. It fails closed if firewall rules fail.
---

By default the Claude container has full outbound network access. For sensitive work, switch to **restricted mode** and explicitly allow-list the destinations Claude is permitted to reach.

## Full mode (default)

```yaml
network:
  policy: full
```

The container is attached to a standard bridge network with normal outbound. Use this for everyday development.

## Restricted mode

```yaml
network:
  policy: restricted
  allow:
    - api.github.com
    - registry.npmjs.org
```

The hosts Claude Code itself needs are always allowed, so do not list them: `api.anthropic.com`, plus `claude.ai` and `platform.claude.com` for `auth.type: oauth`. With `auth.type: oauth-token` that is `api.anthropic.com` alone: the token is never refreshed. With `auth.type: proxy` only the proxy's port on the host is allowed.

What happens:

1. ccpod adds `--cap-add NET_ADMIN` to the container so the entrypoint can write iptables rules, and `--security-opt no-new-privileges` so nothing can regain privileges after the firewall is set up.
2. At container start, the entrypoint applies these OUTPUT rules **before** launching Claude:
   - `ACCEPT` loopback and established/related connections
   - `ACCEPT` DNS (UDP + TCP port 53) to the nameservers listed in `/etc/resolv.conf` only, not to any host
   - For each entry in `allow`: resolve hostname → IPv4 and IPv6 addresses, then `ACCEPT` each. IPs and CIDRs are used directly. A host that does not resolve is reported and stays blocked.
   - `DROP` all other outbound
3. The resolution happens once at startup — if a domain's IPs rotate during your session, reconnection to new IPs will be blocked until you restart the container.

Restricted mode fails closed: if `iptables` is unavailable, or a loopback, established-connection, or default-deny rule cannot be installed, the container exits instead of running with unrestricted outbound access. IPv6 is locked down the same way.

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

The entrypoint then starts a small proxy inside the container, as a user of its own. Only that user gets DNS and outbound connections. Claude and everything it starts can reach the proxy, `localhost`, allowed sidecars and, with `auth.type: proxy`, the auth proxy on the host. The proxy:

- connects only to host names on the list, and to IP addresses or CIDR ranges on the list
- checks that the TLS server name matches the host that was asked for, and refuses an encrypted ClientHello (ECH)
- refuses a listed name that resolves to a private, link-local or loopback address. For an internal server, list its address or range as well as its name
- logs what it refused, without URLs or contents, to `/run/ccpod/egress.log` in the container: `ccpod exec -- cat /run/ccpod/egress.log`

If the proxy cannot start, the container does not start. If it stops later, the network stays blocked until you restart the container.

ccpod sets `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (upper and lower case) and `NODE_USE_ENV_PROXY=1`, and ignores your own proxy variables from the profile. Claude Code, git over HTTPS, curl, wget, npm, bun, pip, uv, gh and Node.js 24+ follow them. Others need help or do not work:

| Tool | What to do |
|---|---|
| git over SSH | Use HTTPS, for example `git config --global url."https://github.com/".insteadOf git@github.com:` in `init` |
| Java, Gradle, Maven | Pass `-Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=3118` |
| Programs that ignore proxy variables, database clients, UDP and QUIC | Blocked. Use `filter: address` if you need them |
| Chromium and other browsers | They usually send ECH-like data, which is refused |
| A company proxy on the host's network | Not supported; the container must have direct access |

Sidecars are allowed by address, on every port, when their service name is in `allow`. A sidecar has its own unrestricted network, so allow only ones that do not relay traffic.

This mode needs a current image. ccpod refuses to start on an older one; `ccpod run --rebuild` updates it. If you build from your own copy of the official Dockerfile, run `ccpod image init --force` first, which overwrites your changes. Older versions of ccpod do not know `network.filter` and filter by address: 0.8 prints a warning about the unknown key, earlier ones say nothing.

What it does not stop: data sent to an allowed host. That includes accounts of other people on it, a different `Host` header inside an encrypted connection (some CDNs route by it), and, with a `*.` entry, DNS lookups that reach that domain's own servers. As under every policy, `init` commands and plugin installs run before the network is restricted.

## Project config cannot change the policy

The network policy, filter and allow-list are owned by the profile. If a project's `.ccpod.yml` declares `network:` settings, ccpod prints a warning and ignores them, whatever the `merge` strategy. Otherwise an untrusted repo could downgrade a `restricted` profile to `full` or widen the allow-list. To allow another host for a project, add it to the profile.

## Caveats

- With the default filter, resolution is done **once at container start**. IPs resolved at startup remain allowed even if DNS changes; new IPs for the same hostname are blocked until container restart.
- Unless you set `filter: hostname`, the filter works on IP addresses, not names. Allowing a host behind a CDN also allows other sites on the same addresses. DNS queries to the container's resolver are allowed, so data can still leak through DNS lookups.
- Loopback (`lo`) is always allowed, so MCP servers running inside the container remain reachable.
- Sidecar containers are reached over their Docker bridge IP, not loopback. Under `restricted`, they are blocked unless you list their service names in `allow`. The name is resolved once at startup, like any other host.
- Restricted mode is a defense-in-depth tool, not a sandbox. Combine with ephemeral state and no SSH agent forwarding for sensitive work.
