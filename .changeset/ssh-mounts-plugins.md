---
'ccpod': minor
---

- `ccpod plugins update` now updates the installed plugins; `--reset` still removes them all.
- SSH agent forwarding also provides your `known_hosts` (read-only), so git over ssh no longer stops at an unknown host. It works when ccpod runs as root, and on macOS it uses the socket that Docker Desktop, OrbStack and Colima provide. A root host and Docker Desktop need the new image: run `ccpod image pull`.
- Projects whose path contains `:` can be mounted.
- `ccpod down --all` asks before stopping running containers of other projects when used in a terminal; `--force` skips the question.
- An existing `DOCKER_SOCKET_PATH` takes precedence over an installed OrbStack.
- A project service that replaces a profile service of the same name now warns which settings are lost.
- `.git` directories nested in a profile's config are no longer copied into the container.
- Downloads by `profile install` and `image init` time out instead of hanging, and the quick setup says that it forwards your SSH agent.
