import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { OWNED_CID_DIR_PREFIX } from '../constants.ts';
import { ensureVolume } from '../plugins/volume.ts';
import { getCcpodHome } from '../profile/manager.ts';
import {
  dockerExec,
  dockerSpawn,
  removeContainerSync,
  stopContainerDetached,
} from '../runtime/docker.ts';
import {
  DOCKER_ID_RE,
  isGoneOrGoing,
  isNoSuchContainer,
} from '../runtime/docker-errors.ts';
import { withProcessLock } from '../util/process-lock.ts';
import { type ContainerSpec, LABEL_PROJECT, LABEL_SPEC } from './builder.ts';
import {
  chosenLimits,
  explainLimitedExit,
  limitArgs,
  limitsHint,
} from './limits.ts';
import { isActiveState, listCcpodContainers } from './list.ts';
import { mountArgs } from './mounts.ts';
import { privilegeArgs } from './privileges.ts';

type DockerExecFn = typeof dockerExec;
type DockerSpawnFn = typeof dockerSpawn;

// Container IDs this process created and has not finished cleaning up. A user
// who insists on exiting (second Ctrl+C) cannot await the normal path, so the
// signal handler gives these up synchronously instead of orphaning them. The
// value says whether the container may have a refreshed login to save on exit.
const ownedContainerIds = new Map<string, boolean>();
// Cidfiles for `docker create` calls that have not returned yet: if the user
// forces an exit while a create is still in flight, the ID docker already wrote
// there is the only way to find that container again.
const pendingCidfiles = new Set<string>();

/**
 * Give up every container this process still owns. Called from a signal handler
 * immediately before a forced exit, where awaiting is not an option. A
 * container that may hold a refreshed login is only told to stop: Docker kills
 * it a few seconds later if it does not. Never throws.
 */
export function forceRemoveOwnedContainers(
  remove: (id: string) => void = removeContainerSync,
  stop: (id: string) => void = stopContainerDetached,
): void {
  const ids = new Set<string>();
  for (const [id, savesLogin] of ownedContainerIds) {
    if (savesLogin) {
      stop(id);
    } else {
      ids.add(id);
    }
  }
  for (const cidfile of pendingCidfiles) {
    const id = readContainerIdSync(cidfile);
    if (id !== undefined) {
      ids.add(id);
    }
    // The async finally cannot run after process.exit, so drop the private
    // scratch directory here as well.
    rmSync(dirname(cidfile), { force: true, recursive: true });
  }
  for (const id of ids) {
    remove(id);
  }
  ownedContainerIds.clear();
  pendingCidfiles.clear();
}

/** Read a `--cidfile` docker wrote, if it is already there and well-formed. */
function readContainerIdSync(cidfile: string): string | undefined {
  try {
    const id = readFileSync(cidfile, 'utf8').trim();
    return DOCKER_ID_RE.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

export interface RunnerDeps {
  dockerExec: DockerExecFn;
  dockerSpawn: DockerSpawnFn;
}

function defaultDeps(): RunnerDeps {
  return { dockerExec, dockerSpawn };
}

export async function runContainer(
  spec: ContainerSpec,
  deps: RunnerDeps = defaultDeps(),
  signal?: AbortSignal,
): Promise<number> {
  const exitCode = await runOrAttach(spec, deps, signal);
  explainLimitedExit(spec.resources, exitCode);
  return exitCode;
}

async function runOrAttach(
  spec: ContainerSpec,
  deps: RunnerDeps,
  signal?: AbortSignal,
): Promise<number> {
  throwIfAborted(signal);
  const state = await containerState(spec.name, deps.dockerExec);
  throwIfAborted(signal);

  if (state === 'running') {
    // A headless run (tty=false) must not `docker attach` to a live
    // interactive session: attach would hijack its stdio and the caller's
    // signal forwarding could then stop the user's session. Only an
    // interactive run reattaches to resume the session.
    if (!spec.tty) {
      throw new Error(
        `This session is already running (${spec.name}). ` +
          'Leave out --session to run the prompt in a container of its own, or ' +
          'run without a prompt to attach to the session.',
      );
    }
    // In proxy auth mode the container's ANTHROPIC_BASE_URL/key point at the
    // auth proxy owned by the `ccpod run` process that created it. That proxy
    // dies with that process, and a proxy started by this run would never be
    // used by the existing container — reattaching would just hand the user a
    // session that fails (or dies when the original terminal exits).
    if (spec.proxyAuth) {
      throw new Error(
        `This session is already running (${spec.name}) with a per-run auth proxy that cannot be shared. ` +
          "Start another one next to it with 'ccpod run --session <name>', or stop it with 'ccpod down' (sessions with auth.type: proxy or auth.viaProxy cannot be reattached).",
      );
    }
    console.log(`Reattaching to running container: ${spec.name}`);
    await warnIfSpecChanged(spec, deps);
    return deps.dockerSpawn(['attach', spec.name]);
  }

  await removeForFreshRun(spec.name, state, deps);
  throwIfAborted(signal);
  if (spec.proxyAuth || (signal !== undefined && !spec.tty)) {
    return runOwnedContainer(spec, deps, signal);
  }
  if (spec.pluginsVolume) {
    await ensureVolume(spec.pluginsVolume, deps.dockerExec);
  }
  if (Object.keys(spec.portBindings).length === 0) {
    return deps.dockerSpawn(buildRunArgs(spec), spec.secretEnv);
  }
  const { finished } = await withPortsLock(spec, async () => {
    const finished = deps.dockerSpawn(
      buildRunArgs(spec, await freePorts(spec, deps)),
      spec.secretEnv,
    );
    // Let the next session look only once this one's ports are visible.
    await Promise.race([
      finished.catch(() => {}),
      untilCreated(spec.name, deps),
    ]);
    // Wrapped, so that it is not awaited here.
    return { finished };
  });
  return finished;
}

const PORTS_LOCK_WAIT_MS = 60_000;
const CREATE_WAIT_MS = 10_000;
// A container that never got past `created` does not hold its ports for long.
const CREATED_CLAIM_MS = 60_000;

/** Port choice and container creation must be one step for a project. */
function withPortsLock<T>(
  spec: ContainerSpec,
  fn: () => Promise<T>,
): Promise<T> {
  return withProcessLock(`ports:${spec.labels[LABEL_PROJECT]}`, fn, {
    label: 'port',
    optional: true,
    root: join(getCcpodHome(), 'locks'),
    waitMs: PORTS_LOCK_WAIT_MS,
  });
}

async function untilCreated(name: string, deps: RunnerDeps): Promise<void> {
  const deadline = Date.now() + CREATE_WAIT_MS;
  while (Date.now() < deadline) {
    const state = await containerState(name, deps.dockerExec).catch(() => null);
    if (state !== 'not_found') {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** The spec's ports, minus those another session of the project publishes. */
async function freePorts(
  spec: ContainerSpec,
  deps: RunnerDeps,
): Promise<ContainerSpec['portBindings']> {
  const others = (
    await listCcpodContainers(
      {
        all: true,
        project: spec.labels[LABEL_PROJECT] ?? '',
        service: 'main',
      },
      deps.dockerExec,
    )
  ).filter(
    (c) =>
      c.name !== spec.name && (isActiveState(c.state) || c.state === 'created'),
  );
  const takenBy = new Map<string, string>();
  if (others.length > 0) {
    // Not checking the exit code: it only says that one of them is gone.
    const { stdout } = await deps.dockerExec([
      'inspect',
      '--format',
      '{{.Name}}\t{{.State.Status}}\t{{json .Created}}\t{{json .HostConfig.PortBindings}}',
      ...others.map((c) => c.id),
    ]);
    for (const line of stdout.split('\n').filter(Boolean)) {
      const [name = '', state, created = '""', bindings = ''] =
        line.split('\t');
      if (
        state === 'created' &&
        Date.now() - Date.parse(JSON.parse(created)) > CREATED_CLAIM_MS
      ) {
        continue;
      }
      const published = (JSON.parse(bindings) ??
        {}) as ContainerSpec['portBindings'];
      for (const { HostPort } of Object.values(published).flat()) {
        takenBy.set(HostPort, name.replace(/^\//, ''));
      }
    }
  }
  const free: ContainerSpec['portBindings'] = {};
  for (const [port, bindings] of Object.entries(spec.portBindings)) {
    free[port] = bindings.filter(({ HostPort }) => {
      const owner = takenBy.get(HostPort);
      if (owner) {
        console.warn(
          `Warning: port ${HostPort} is already published by ${owner}; this container starts without it.`,
        );
      }
      return owner === undefined;
    });
  }
  return free;
}

// `docker exec` sees the container's variables, not the entrypoint's, which
// points SSH_AUTH_SOCK at its relay when `node` may not use the socket itself.
const WITH_AGENT_RELAY = [
  'sh',
  '-c',
  '[ ! -S /run/ccpod-ssh-agent.sock ] || export SSH_AUTH_SOCK=/run/ccpod-ssh-agent.sock; exec "$@"',
  'sh',
];

// Where a shell session goes: `docker exec` into the main (claude) container if
// it is up, else (null) a fresh container of its own.
export async function findRunningShellTarget(
  spec: ContainerSpec,
  deps: RunnerDeps = defaultDeps(),
): Promise<string | null> {
  return spec.execTarget &&
    (await containerState(spec.execTarget, deps.dockerExec)) === 'running'
    ? spec.execTarget
    : null;
}

export async function shellContainer(
  spec: ContainerSpec,
  deps: RunnerDeps = defaultDeps(),
  signal?: AbortSignal,
  options: { allowCreate?: boolean } = {},
): Promise<number> {
  throwIfAborted(signal);
  const target = await findRunningShellTarget(spec, deps);
  throwIfAborted(signal);
  if (target) {
    const cmd = spec.cmd ?? ['/bin/bash'];
    // The image's final USER is root (the entrypoint drops to node); exec
    // bypasses the entrypoint, so drop privileges explicitly or files created
    // in /workspace end up root-owned.
    return deps.dockerSpawn([
      'exec',
      spec.tty ? '-it' : '-i',
      '-u',
      'node',
      '-e',
      'HOME=/home/node',
      '-w',
      spec.workingDir,
      target,
      ...(spec.env.some((e) => e.startsWith('SSH_AUTH_SOCK='))
        ? WITH_AGENT_RELAY
        : []),
      ...cmd,
    ]);
  }

  if (options.allowCreate === false) {
    throw new Error(
      'The running container stopped before the command could join it; retry the command to start a new container.',
    );
  }

  const exitCode = await runOwnedContainer(spec, deps, signal);
  explainLimitedExit(spec.resources, exitCode);
  return exitCode;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error('Container startup cancelled');
  }
}

async function runOwnedContainer(
  spec: ContainerSpec,
  deps: RunnerDeps,
  signal?: AbortSignal,
): Promise<number> {
  throwIfAborted(signal);
  if (spec.pluginsVolume) {
    await ensureVolume(spec.pluginsVolume, deps.dockerExec);
    throwIfAborted(signal);
  }
  // `--cidfile` publishes the container ID before this call can return, so a
  // forced exit during create still knows what to remove.
  const cidDir = mkdtempSync(
    join(
      tmpdir(),
      `${OWNED_CID_DIR_PREFIX}${process.getuid?.() ?? 'user'}-${process.pid}-`,
    ),
  );
  chmodSync(cidDir, 0o700);
  const cidFile = join(cidDir, 'container-id');
  const create = (portBindings = spec.portBindings) => {
    const createArgs = buildRunArgs(spec, portBindings);
    createArgs.splice(0, 1, 'create', '--cidfile', cidFile);
    return deps.dockerExec(createArgs, spec.secretEnv);
  };
  pendingCidfiles.add(cidFile);
  let created: { exitCode: number; stderr: string; stdout: string };
  try {
    created =
      Object.keys(spec.portBindings).length === 0
        ? await create()
        : await withPortsLock(spec, async () =>
            create(await freePorts(spec, deps)),
          );
  } finally {
    pendingCidfiles.delete(cidFile);
    rmSync(cidDir, { force: true, recursive: true });
  }
  if (created.exitCode !== 0) {
    // A name conflict may belong to a concurrent invocation. No cleanup by
    // name is safe here because this call did not obtain an owned container ID.
    throw new Error(
      [
        `Failed to create container '${spec.name}': ${created.stderr}`,
        limitsHint(spec.resources, created.stderr),
      ]
        .filter(Boolean)
        .join('\n'),
    );
  }
  // Such as "Your kernel does not support memory limit capabilities".
  if (created.stderr && chosenLimits(spec.resources).length > 0) {
    console.error(created.stderr);
  }
  const containerId = created.stdout.trim();
  if (!DOCKER_ID_RE.test(containerId)) {
    throw new Error(
      `Docker returned an invalid container ID for '${spec.name}'`,
    );
  }
  // Owned from here on: a forced exit may remove it, and a stale registration
  // is harmless (removing an already-gone container is a no-op).
  ownedContainerIds.set(containerId, !spec.proxyAuth);

  if (signal?.aborted) {
    await removeOwnedContainer(containerId, deps);
    ownedContainerIds.delete(containerId);
    throwIfAborted(signal);
  }

  let startRequested = false;
  let startFinished = false;
  let abortCleanup: Promise<boolean> | undefined;
  let resolveAbortedCleanup: (() => void) | undefined;
  let rejectAbortedCleanup: ((reason: unknown) => void) | undefined;
  const abortedCleanup = new Promise<void>((resolve, reject) => {
    resolveAbortedCleanup = resolve;
    rejectAbortedCleanup = reject;
  });
  const onAbort = () => {
    if (startRequested && !abortCleanup) {
      abortCleanup = stopOwnedContainer(
        containerId,
        deps,
        () => startFinished,
        // With a TTY, Ctrl+C reaches the program as a key press, so a signal
        // means that ccpod itself is being ended.
        !spec.tty && signal?.reason === 'SIGINT',
      );
      // Install a rejection handler immediately while attach/start is pending.
      void abortCleanup.then(resolveAbortedCleanup, rejectAbortedCleanup);
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  let exitCode = 1;
  let callbackError: unknown;
  try {
    throwIfAborted(signal);
    startRequested = true;
    const startArgs = [
      'start',
      '--attach',
      ...(spec.openStdin ? ['--interactive'] : []),
      containerId,
    ];
    const startPromise = deps.dockerSpawn(startArgs);
    if (signal) {
      const outcome = await Promise.race([
        startPromise.then(
          (code) => ({ code, kind: 'finished' as const }),
          (error: unknown) => ({ error, kind: 'failed' as const }),
        ),
        abortedCleanup.then(
          () => ({ kind: 'cancelled' as const }),
          (error: unknown) => ({ error, kind: 'cleanup-failed' as const }),
        ),
      ]);
      if (outcome.kind === 'finished') {
        // Interrupted is not done, even if the program ended cleanly.
        exitCode = signal.aborted ? outcome.code || 130 : outcome.code;
      } else if (outcome.kind === 'failed') {
        callbackError = outcome.error;
      } else if (outcome.kind === 'cleanup-failed') {
        callbackError = outcome.error;
      } else {
        exitCode = 130;
      }
    } else {
      exitCode = await startPromise;
    }
  } catch (err) {
    callbackError = err;
  } finally {
    startFinished = true;
    signal?.removeEventListener('abort', onAbort);
  }

  // Cleanup is restricted to the ID returned by this invocation's successful
  // create. Proxy jobs always stop on return/detach. Non-proxy headless jobs
  // stop only for cancellation or an abnormal start/attach failure, preserving
  // their ordinary completion behavior.
  let cleanupError: unknown;
  try {
    if (abortCleanup) {
      await abortCleanup;
    } else if (spec.proxyAuth || callbackError !== undefined) {
      const stopped = await stopOwnedContainer(
        containerId,
        deps,
        () => startFinished,
      );
      if (spec.proxyAuth && stopped && callbackError === undefined) {
        // `docker start --attach` also returns when the user detaches (Ctrl-P
        // Ctrl-Q). The container survives a detach, but this run cannot leave
        // it behind — its auth proxy dies with this process — so say it is
        // being stopped instead of leaving the user guessing.
        console.log(
          `Detached from ${spec.name}; it was stopped because its auth proxy is per-run.`,
        );
      }
    } else if (!spec.proxyAuth) {
      // A non-proxy headless run normally exits its container. If Docker
      // returns while the owned job is still active (e.g. an abnormal attach
      // detach), stop it; if start never left `created`, remove that owned
      // object.
      const state = await inspectOwnedContainerState(
        containerId,
        deps.dockerExec,
      );
      if (state === 'created') {
        // `docker start` printed this already, but not to us.
        const { stdout } = await deps.dockerExec([
          'inspect',
          '--format',
          '{{.State.Error}}',
          containerId,
        ]);
        const hint = limitsHint(spec.resources, stdout);
        if (hint) {
          console.error(hint);
        }
        await removeOwnedContainer(containerId, deps);
      } else if (
        state === 'running' ||
        state === 'paused' ||
        state === 'restarting'
      ) {
        if (spec.tty && callbackError === undefined) {
          console.log(`Detached from ${spec.name}; stopping it.`);
        }
        await stopOwnedContainer(containerId, deps, () => startFinished);
      }
    }
  } catch (error) {
    // Cleanup failed: keep the registration so a forced exit can still try to
    // remove this container, and surface the failure below.
    cleanupError = error;
  }
  if (cleanupError === undefined) {
    ownedContainerIds.delete(containerId);
  } else {
    throw cleanupError;
  }
  if (callbackError !== undefined) {
    throw callbackError;
  }
  return exitCode;
}

const START_CANCELLATION_WAIT_MS = 30_000;
// How long the program may take to finish after a Ctrl+C.
const INTERRUPT_WAIT_MS = 5000;

async function stopOwnedContainer(
  containerId: string,
  deps: RunnerDeps,
  startFinished: () => boolean,
  interrupt = false,
  deadline = Date.now() + START_CANCELLATION_WAIT_MS,
): Promise<boolean> {
  const state = await inspectOwnedContainerState(containerId, deps.dockerExec);
  // `removing` is already on its way out: asking Docker to stop it fails, and
  // that failure would replace the run's real exit code.
  if (
    state === 'not_found' ||
    state === 'exited' ||
    state === 'dead' ||
    state === 'removing'
  ) {
    return false;
  }
  if (state === 'created') {
    if (startFinished()) {
      await removeOwnedContainer(containerId, deps);
      return false;
    }
    if (Date.now() >= deadline) {
      // A Docker start process may still be racing this cancellation. Removing
      // this invocation's ID makes a late start fail rather than launch a job.
      await removeOwnedContainer(containerId, deps);
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    return stopOwnedContainer(
      containerId,
      deps,
      startFinished,
      interrupt,
      deadline,
    );
  }
  if (interrupt) {
    await deps.dockerExec(['kill', '--signal', 'INT', containerId]);
    await deps
      .dockerExec(['wait', containerId], undefined, {
        timeoutMs: INTERRUPT_WAIT_MS,
      })
      .catch(() => {});
  }
  const stopped = await deps.dockerExec(['stop', '-t', '5', containerId]);
  if (stopped.exitCode !== 0 && !isGoneOrGoing(stopped.stderr)) {
    throw new Error(
      `Failed to stop owned container '${containerId}': ${stopped.stderr}`,
    );
  }
  const finalState = await inspectOwnedContainerState(
    containerId,
    deps.dockerExec,
  );
  if (
    finalState === 'running' ||
    finalState === 'paused' ||
    finalState === 'restarting'
  ) {
    throw new Error(
      `Owned container '${containerId}' is still active after stop`,
    );
  }
  return true;
}

async function removeOwnedContainer(
  containerId: string,
  deps: RunnerDeps,
): Promise<void> {
  const removed = await deps.dockerExec(['rm', '-f', containerId]);
  if (removed.exitCode !== 0 && !isGoneOrGoing(removed.stderr)) {
    throw new Error(
      `Failed to remove owned container '${containerId}': ${removed.stderr}`,
    );
  }
}

async function inspectOwnedContainerState(
  name: string,
  dockerExecFn: DockerExecFn,
): Promise<ContainerLifecycle> {
  const result = await dockerExecFn([
    'inspect',
    '--format',
    '{{.State.Status}}',
    name,
  ]);
  if (result.exitCode !== 0) {
    if (isNoSuchContainer(result.stderr)) {
      return 'not_found';
    }
    throw new Error(
      `Failed to inspect owned container '${name}': ${result.stderr}`,
    );
  }
  const status = result.stdout.trim();
  const lifecycle = CONTAINER_LIFECYCLES.find(
    (candidate) => candidate === status,
  );
  if (lifecycle) {
    return lifecycle;
  }
  throw new Error(
    `Unexpected lifecycle state for owned container '${name}': ${status}`,
  );
}

// Lifecycle status from `docker inspect`. 'not_found' when the container does
// not exist. All other values map directly to Docker's `.State.Status`.
const CONTAINER_LIFECYCLES = [
  'created',
  'restarting',
  'running',
  'paused',
  'exited',
  'dead',
  'removing',
  'not_found',
] as const;
export type ContainerLifecycle = (typeof CONTAINER_LIFECYCLES)[number];

async function containerState(
  name: string,
  dockerExecFn: DockerExecFn,
): Promise<ContainerLifecycle> {
  const { exitCode, stderr, stdout } = await dockerExecFn([
    'inspect',
    '--format',
    '{{.State.Status}}',
    name,
  ]);
  if (exitCode !== 0) {
    if (isNoSuchContainer(stderr)) {
      return 'not_found';
    }
    // "Daemon unreachable" must not look like "no container".
    throw new Error(
      `Could not inspect container '${name}': ${stderr || `exit ${exitCode}`}`,
    );
  }
  const status = stdout.trim();
  return CONTAINER_LIFECYCLES.find((l) => l === status) ?? 'not_found';
}

// Clear the way for a fresh `docker run` under this name. `rm -f` handles every
// removable state in one call — including paused, restarting, and dead, which a
// plain `rm` rejects. Two concurrent-lifecycle outcomes are tolerated rather
// than fatal: the container already vanished (`ccpod down` won the race), or its
// removal is still in progress. ccpod containers carry no restart policy, so the
// implicit SIGKILL from `rm -f` is safe here.
async function removeForFreshRun(
  name: string,
  state: ContainerLifecycle,
  deps: RunnerDeps,
): Promise<void> {
  if (state === 'not_found') {
    return;
  }
  const { exitCode, stderr } = await deps.dockerExec(['rm', '-f', name]);
  if (exitCode !== 0 && !isGoneOrGoing(stderr)) {
    throw new Error(`Failed to remove container '${name}': ${stderr}`);
  }
}

/** Identifies the options a container is created with, secrets included. */
function specHash(spec: ContainerSpec): string {
  return createHash('sha256')
    .update(JSON.stringify([buildBaseArgs(spec), spec.secretEnv]))
    .digest('hex')
    .slice(0, 16);
}

async function warnIfSpecChanged(
  spec: ContainerSpec,
  deps: RunnerDeps,
): Promise<void> {
  const { exitCode, stdout } = await deps.dockerExec([
    'inspect',
    '--format',
    `{{index .Config.Labels "${LABEL_SPEC}"}}`,
    spec.name,
  ]);
  const running = stdout.trim();
  // Containers from an older ccpod have no such label.
  if (exitCode === 0 && running !== '' && running !== specHash(spec)) {
    console.warn(
      "Warning: the running container was started with different options or config; this run's changes are not applied. Run 'ccpod down' first to apply them.",
    );
  }
}

function buildRunArgs(
  spec: ContainerSpec,
  portBindings = spec.portBindings,
): string[] {
  const args = buildBaseArgs({ ...spec, portBindings });
  // Of the wanted options, so that reattaching does not warn about a left-out
  // port.
  args.splice(1, 0, '--label', `${LABEL_SPEC}=${specHash(spec)}`);
  return args;
}

function buildBaseArgs(spec: ContainerSpec): string[] {
  const args: string[] = ['run'];

  if (spec.tty) {
    args.push('-it');
  } else if (spec.openStdin) {
    args.push('-i');
  }

  if (spec.autoRemove) {
    args.push('--rm');
  }

  args.push('--name', spec.name, '-w', spec.workingDir);

  for (const e of spec.env) {
    args.push('-e', e);
  }
  // Bare `-e KEY` — docker reads the value from its own environment (injected
  // via dockerSpawn's extraEnv), keeping secrets out of the command line.
  for (const key of Object.keys(spec.secretEnv)) {
    args.push('-e', key);
  }
  args.push(...mountArgs(spec.binds));

  for (const [key, val] of Object.entries(spec.labels)) {
    args.push('--label', `${key}=${val}`);
  }

  for (const [containerPort, bindings] of Object.entries(spec.portBindings)) {
    const port = containerPort.replace('/tcp', '');
    for (const hb of bindings) {
      args.push(
        '-p',
        hb.HostIp
          ? `${hb.HostIp}:${hb.HostPort}:${port}`
          : `${hb.HostPort}:${port}`,
      );
    }
  }

  args.push(...privilegeArgs(spec), ...limitArgs(spec.resources));

  // Proxy auth mode: ensure host.docker.internal resolves inside the
  // container. Docker Desktop and OrbStack provide it automatically, but
  // Linux Docker Engine and Podman require --add-host.
  if (spec.proxyAuth) {
    args.push('--add-host=host.docker.internal:host-gateway');
  }

  if (spec.networkMode && spec.networkMode !== 'bridge') {
    args.push('--network', spec.networkMode);
  }

  for (const [path, opts] of Object.entries(spec.tmpfs ?? {})) {
    args.push('--tmpfs', `${path}:${opts}`);
  }

  args.push(spec.image);

  if (spec.cmd && spec.cmd.length > 0) {
    args.push(...spec.cmd);
  }

  return args;
}
