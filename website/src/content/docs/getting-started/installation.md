---
title: Install ccpod on macOS or Linux
description: Install the ccpod binary on macOS or Linux. Supports Docker, OrbStack, Colima, and Podman. Pre-built binaries for x86_64 and arm64.
---

ccpod is a single executable. The Linux builds are linked against glibc, so they do not run on Alpine and other musl systems. You need a container runtime — Docker, OrbStack, Colima, or Podman — installed and running on the host. ccpod auto-detects the socket.

## From a release binary

```sh
curl -fsSL https://ccpod.brnby.com/install.sh | sh
ccpod --version
```

Installs to `/usr/local/bin` by default. Override with env vars, set on `sh` (not on `curl`):

```sh
# Custom install directory
curl -fsSL https://ccpod.brnby.com/install.sh | CCPOD_INSTALL_DIR=~/.local/bin sh

# Pin a specific version
curl -fsSL https://ccpod.brnby.com/install.sh | CCPOD_VERSION=v0.7.3 sh
```

Pre-built binaries are published for Linux and macOS on x86_64 and arm64.

## From source

You need [Bun](https://bun.sh) 1.4 or newer.

```sh
git clone https://github.com/yorch/ccpod.git
cd ccpod
bun install
bun run build      # outputs dist/ccpod
./dist/ccpod --version
```

To run without building:

```sh
bun run dev -- --version
```

## Verifying the runtime

If `DOCKER_HOST` is set, ccpod uses it: a remote `tcp://` or `ssh://` host, or a `unix://` socket that exists. Otherwise ccpod looks for a Docker-compatible socket in the following order:

1. OrbStack (`~/.orbstack/run/docker.sock`)
2. Docker (`/var/run/docker.sock`, `~/.docker/run/docker.sock`, and rootless `$XDG_RUNTIME_DIR/docker.sock`)
3. Colima (`~/.colima/default/docker.sock`, `~/.colima/docker.sock`)
4. Podman (`$XDG_RUNTIME_DIR/podman/podman.sock`, `~/.local/share/containers/podman/machine/podman.sock`)

With Podman, SSH agent forwarding is [not available](../../features/ssh/#podman-limitation). ccpod's automated tests run against Podman through its Docker-compatible API, not with the `podman` command.

Set `DOCKER_SOCKET_PATH` to use a specific Docker socket; it takes precedence over auto-detection.

## Next: [Quick Start](../quick-start/)
