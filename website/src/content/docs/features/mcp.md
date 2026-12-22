---
title: MCP Server Port Auto-detection
description: ccpod reads your project's .mcp.json and automatically exposes HTTP and SSE MCP server ports from the Claude container, with no manual port flags.
---

Claude Code uses the [Model Context Protocol](https://modelcontextprotocol.io) to talk to external servers (HTTP/SSE or stdio). HTTP/SSE servers need their port reachable from inside the container. ccpod handles this for you.

## How it works

If the project root contains a `.mcp.json` and the profile has `ports.autoDetectMcp: true` (default), ccpod parses the file at startup, takes every HTTP/SSE entry whose URL is on `localhost`, and publishes its port on the host's `127.0.0.1`. Servers on other hosts need no published port, but under a [restricted network](../network/) their host must be in `network.allow`.

```json
// .mcp.json
{
  "mcpServers": {
    "filesystem": {
      "type": "http",
      "url": "http://localhost:8765"
    },
    "git": {
      "type": "sse",
      "url": "http://localhost:8766/sse"
    }
  }
}
```

Both `8765` and `8766` are exposed automatically. No `ports.list` entry needed.

## Disable it

```yaml
ports:
  autoDetectMcp: false
```

Or list ports manually:

```yaml
ports:
  list:
    - "8765:8765"
```

## stdio MCP servers

`stdio` MCP servers don't need port forwarding — they're spawned as child processes by Claude. They *do* need their runtime binary inside the container.

- `npx`-based MCPs (`@modelcontextprotocol/server-*`, etc.) **just work** because the base image bundles Node.js.
- Other runtimes (Python, Go, custom binaries) require a custom image. Set `image.use: build` in the profile and add the runtime to your `Dockerfile`.

## Servers for every project

`claude mcp add` inside a session, also with `-s user`, adds a server to the current project only. To give all projects of a profile a server, put it in the profile: see [Logins and MCP servers](../state/#logins-and-mcp-servers).

## Inspecting the result

```sh
ccpod config show
```

The `ports:` section in the resolved config lists every mapping ccpod will hand to Docker — manual + auto-detected combined.
