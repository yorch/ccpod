---
title: "Sidecar Services: Postgres, Redis and More"
description: Run Postgres, Redis, queues, or any container alongside Claude Code. ccpod puts sidecars on a shared Docker network and starts them before the main container.
---

Many projects need a database or queue to be useful. ccpod lets you declare those as **sidecars** in the same config that defines your Claude environment, so a single `ccpod run` brings everything up on a shared network.

## Declare in a profile or project config

```yaml
services:
  postgres:
    image: postgres:17
    env:
      POSTGRES_PASSWORD: dev
      POSTGRES_DB: app
    volumes:
      - pg-data:/var/lib/postgresql/data
    ports:
      - "5432:5432"   # optional — only needed if you want host access

  redis:
    image: redis:7
    ports:
      - "6379:6379"

  # Optional dependency ordering and image healthcheck readiness:
  worker:
    image: example/worker:latest
    dependsOn: [postgres, redis]
    ready:
      timeoutSeconds: 90   # requires an image HEALTHCHECK; default 60, range 1–3600
```

## How they wire up

Before starting the Claude container, ccpod:

1. Creates a Docker network for this profile and project: `ccpod-net-<profile>-<projectHash>`.
2. Starts each declared sidecar on it, with the service name as network alias.
3. Labels each container so `ccpod ps` and `ccpod down` can find them.

Dependencies are checked for missing services and cycles before network/container changes, then started in deterministic dependency order. If `ready` is configured, ccpod bounds container creation/start and waits for the image healthcheck to report `healthy` within the timeout. Configuring `ready` on an image without a healthcheck is an error. Without `ready`, ccpod does not wait for health after Docker starts the container. A failed startup/readiness check rolls back only what that invocation created: its containers and, if it was new, the network. When several runs start at once, one starts the sidecars and the others wait for it.

The Claude container joins the same network, so sidecars are reachable **by service name as hostname**:

```sh
# inside the Claude container
psql postgres://postgres:dev@postgres:5432/app
redis-cli -h redis
```

## With a restricted network

Under [`network.policy: restricted`](../network/), which the setup wizard suggests for new profiles, the Claude container can reach the sidecars of the **profile**, on every port. Sidecars that a **project** declares are not started, and ccpod prints a warning with the name to add:

```yaml
# ~/.ccpod/profiles/<name>/profile.yml
allowProjectServices: true
network:
  policy: restricted
  allow:
    - postgres     # the service name in the project's .ccpod.yml
```

One that is still up, from ccpod 0.11 or because you changed the profile since, is removed when the next session starts, also for the sessions that are open. So is a project's sidecar that runs in place of one of the profile, once the profile's applies again. ccpod 0.11 did not note who declared a sidecar, so one that it started for the profile is also replaced if its configuration changed since.

The reason: a sidecar has unrestricted network access of its own, so a repo could pass data out through one. A project service that replaces a profile service of the same name counts as the project's. Project service names with a dot are refused under a restricted network, because they could stand for an internet host on your list.

## Lifecycle

| Command | Effect |
|---|---|
| `ccpod run` | Start the sidecars that are not running yet, then start Claude. A running sidecar whose configuration changed is kept, with a warning; run `ccpod down` to apply the change. (Not always [with a restricted network](#with-a-restricted-network).) |
| `ccpod ps` | List all running ccpod containers (Claude + sidecars). |
| `ccpod down` | Stop and remove the Claude container and *all* sidecars for `$PWD`. With `--session <name>`, only that session; the sidecars stay for the others. |

`ccpod down` is scoped per-project (by a hash of the resolved project path), so multiple projects can run in parallel without interfering.

## Persistent service data

Use named volumes (e.g. `pg-data:/var/lib/postgresql/data`) so service data survives `ccpod down` and `ccpod run` cycles. The volume is *not* deleted when you stop sidecars — wipe it explicitly with `docker volume rm` when you're done.

## When to use a profile sidecar vs. a project sidecar

- **Profile** (`~/.ccpod/profiles/<name>/profile.yml`): always-on services that every project using this profile expects.
- **Team** (`ccpod-shared.yml` in the config repo): services that everyone with this [team profile](../../profiles/team/#share-plugins-sidecars-and-commands) gets. Host paths are not allowed, and with a restricted network each needs its name in `network.allow`.
- **Project** (`.ccpod.yml`): services specific to this repo. **Requires `allowProjectServices: true`** in the profile — project-declared services are ignored by default so a cloned repo cannot start arbitrary containers on the shared network.

Under deep merge, the two are combined by service name. A project entry with the same name as a profile entry replaces it as a whole; nothing is inherited, and ccpod warns which env keys, volumes, ports, `dependsOn` or `ready` settings are lost. This is deliberate: a project that could change the image, or even one variable or volume, of a profile's service could run its own code there with the secrets and host mounts the profile gave it. To add one variable, repeat the whole service in `.ccpod.yml`.

## Security

- **Sidecar env values** are transported through a private temporary env-file (directory mode `0700`, file mode `0600`) supplied to Docker by path. Values are not put in Docker argv or the Docker client's process environment; NULs are rejected, a value containing a line break falls back to a bare `-e KEY` read from the Docker client's own environment (still not argv), and is refused outright for keys that could steer the Docker CLI itself (`HOME`, `PATH`, `XDG_*`, `*_PROXY`, `DOCKER_*`, …), and the file is removed after the Docker command completes.
- **Project-declared services** are ignored unless the profile sets `allowProjectServices: true`. When enabled, project service volumes and ports are still sanitized (named volumes only, loopback-only ports) unless `allowProjectHostMounts` is also set. Project service volumes whose names start with `ccpod-` are rejected, since that prefix is reserved for ccpod's own volumes such as plugin installs; project ports may bind only `127.0.0.1` or `[::1]` (not `localhost`). Service names (project or profile) must match `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`, may not differ from each other only in upper and lower case (Docker's DNS ignores it), and `image` may not start with `-`.
- **Sidecar startup failure** rolls back any sidecars started earlier in the same call, so a partial failure does not leave orphaned containers.
