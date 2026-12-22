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

## Project config cannot change the policy

The network policy and allow-list are owned by the profile. If a project's `.ccpod.yml` declares `network:` settings, ccpod prints a warning and ignores them, whatever the `merge` strategy. Otherwise an untrusted repo could downgrade a `restricted` profile to `full` or widen the allow-list. To allow another host for a project, add it to the profile.

## Caveats

- Resolution is done **once at container start**. IPs resolved at startup remain allowed even if DNS changes; new IPs for the same hostname are blocked until container restart.
- The filter works on IP addresses, not names. Allowing a host behind a CDN also allows other sites on the same addresses. DNS queries to the container's resolver are allowed, so data can still leak through DNS lookups.
- Loopback (`lo`) is always allowed, so MCP servers running inside the container remain reachable.
- Sidecar containers are reached over their Docker bridge IP, not loopback. Under `restricted`, they are blocked unless you list their service names in `allow`. The name is resolved once at startup, like any other host.
- Restricted mode is a defense-in-depth tool, not a sandbox. Combine with ephemeral state and no SSH agent forwarding for sensitive work.
