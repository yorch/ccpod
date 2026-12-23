import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import chalk from 'chalk';
import { NETWORK_PREFIX, SIDECAR_PREFIX } from '../constants.ts';
import { getCcpodHome } from '../profile/manager.ts';
import { dockerExec } from '../runtime/docker.ts';
import {
  DOCKER_ID_RE,
  isGoneOrGoing,
  isNoSuchContainer,
} from '../runtime/docker-errors.ts';
import type { ServiceConfig } from '../types/index.ts';
import { printable, printableLine } from '../util/printable.ts';
import { withProcessLock } from '../util/process-lock.ts';
import { VERSION } from '../version.ts';
import {
  LABEL_PROFILE,
  LABEL_PROJECT,
  LABEL_SPEC,
  LABEL_TYPE,
  LABEL_VERSION,
} from './builder.ts';
import { listCcpodContainers } from './list.ts';

const SIDECAR_ROLLBACK_TIMEOUT_MS = 5000;
// Another run may be waiting for several services to become ready.
const SIDECAR_LOCK_WAIT_MS = 10 * 60_000;

// Scoped to the profile as well: services are reachable by name, so two
// profiles that both declare `db` must not share a network.
export function sidecarNetworkName(
  profileName: string,
  projectHash: string,
): string {
  return `${NETWORK_PREFIX}${profileName}-${projectHash}`;
}

function sidecarContainerName(
  profileName: string,
  projectHash: string,
  serviceName: string,
): string {
  return `${SIDECAR_PREFIX}${profileName}-${projectHash}-${serviceName}`;
}

/** `unlisted`: services left out because of `network.allow`, for the message. */
export function validateServiceDependencies(
  services: Record<string, ServiceConfig>,
  unlisted: string[] = [],
): [string, ServiceConfig][] {
  const names = Object.keys(services).sort();
  for (const name of names) {
    const service = services[name];
    if (!service) {
      continue;
    }
    for (const dependency of service.dependsOn ?? []) {
      if (!Object.hasOwn(services, dependency)) {
        throw new Error(
          `Sidecar '${name}' depends on missing service '${dependency}'${
            unlisted.includes(dependency)
              ? `, which is not started because the profile restricts the network and does not list '${dependency}' in network.allow`
              : ''
          }`,
        );
      }
    }
  }

  const ordered: [string, ServiceConfig][] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (name: string) => {
    if (visiting.has(name)) {
      throw new Error(`Sidecar dependency cycle includes '${name}'`);
    }
    if (visited.has(name)) {
      return;
    }
    visiting.add(name);
    const service = services[name];
    if (!service) {
      return;
    }
    for (const dependency of [...(service.dependsOn ?? [])].sort()) {
      visit(dependency);
    }
    visiting.delete(name);
    visited.add(name);
    ordered.push([name, service]);
  };
  for (const name of names) {
    visit(name);
  }
  return ordered;
}

interface SidecarOptions {
  /** Services that this machine's profile.yml declares, not a repo. */
  own?: string[];
  /** The network is restricted: remove sidecars that may not run there. */
  restricted?: boolean;
}

export async function startSidecars(
  services: Record<string, ServiceConfig>,
  networkName: string,
  profileName: string,
  projectHash: string,
  { own = [], restricted = false }: SidecarOptions = {},
): Promise<void> {
  if (Object.keys(services).length === 0 && !restricted) {
    return;
  }

  // Complete graph validation before network inspection/creation (any Docker effects).
  const orderedServices = validateServiceDependencies(services);
  // Two sessions started at once share these containers. The second one waits
  // and then finds them running.
  await withProcessLock(
    networkName,
    async () => {
      if (restricted) {
        await removeForbidden(services, own, profileName, projectHash);
      }
      if (orderedServices.length > 0) {
        await startOrdered(
          orderedServices,
          networkName,
          profileName,
          projectHash,
          own,
        );
      }
    },
    {
      label: 'sidecar start',
      optional: true,
      root: join(getCcpodHome(), 'locks'),
      waitMs: SIDECAR_LOCK_WAIT_MS,
    },
  );
}

/**
 * Sidecars started by an older ccpod, or before the profile restricted its
 * network or changed the list. They have an open network and can connect to the
 * Claude containers, so they must be gone before one starts or is joined. Other
 * sessions of the project lose them too: these may not use them either.
 */
async function removeForbidden(
  services: Record<string, ServiceConfig>,
  own: string[],
  profileName: string,
  projectHash: string,
): Promise<void> {
  // Not by type: a service can be called `main`.
  const prefix = sidecarContainerName(profileName, projectHash, '');
  const running = await listCcpodContainers({
    all: true,
    profile: profileName,
    project: projectHash,
  });
  for (const { id, name } of running) {
    if (!name.startsWith(prefix)) {
      continue;
    }
    const service = name.slice(prefix.length);
    let reason = 'the profile restricts the network and does not allow it';
    if (Object.hasOwn(services, service)) {
      // A repo's service that got here is on the list. In place of the
      // profile's own one, a repo's may still run from before.
      if (!own.includes(service)) {
        continue;
      }
      const existing = await inspectSidecar(id);
      const [hash, origin] = existing?.spec.split('.') ?? [];
      // One of the profile, changed since: startSidecar keeps it and says so.
      if (
        !existing ||
        origin === ORIGIN_OWN ||
        hash === specHash(services[service])
      ) {
        continue;
      }
      reason = `it is not the '${service}' of the profile, or cannot be told from one that a project declared`;
    }
    await dockerExec(['stop', '-t', '5', id]);
    const removed = await dockerExec(['rm', '-f', id]);
    if (removed.exitCode !== 0 && !isGoneOrGoing(removed.stderr)) {
      throw new Error(
        `Could not remove the sidecar '${service}' (${name}), which must not run because ${reason}: ${removed.stderr || `exit ${removed.exitCode}`}`,
      );
    }
    console.warn(`Warning: removed the sidecar '${service}': ${reason}.`);
  }
}

// After the hash in the label, which an image cannot set.
const ORIGIN_OWN = 'own';
const ORIGIN_REPO = 'repo';

function specHash(svc: ServiceConfig | undefined): string {
  return createHash('sha256')
    .update(JSON.stringify([svc?.image, svc?.env, svc?.volumes, svc?.ports]))
    .digest('hex')
    .slice(0, 16);
}

async function startOrdered(
  orderedServices: [string, ServiceConfig][],
  networkName: string,
  profileName: string,
  projectHash: string,
  own: string[],
): Promise<void> {
  const createdNetwork = await ensureNetwork(networkName);

  const createdIds: string[] = [];
  try {
    for (const [serviceName, svc] of orderedServices) {
      const containerName = sidecarContainerName(
        profileName,
        projectHash,
        serviceName,
      );
      const createdId = await startSidecar(
        containerName,
        svc,
        networkName,
        profileName,
        projectHash,
        serviceName,
        own.includes(serviceName) ? ORIGIN_OWN : ORIGIN_REPO,
      );
      if (createdId) {
        createdIds.push(createdId);
      }
    }
  } catch (err) {
    const failedCreateId = (err as Error & { createdId?: string }).createdId;
    if (failedCreateId) {
      createdIds.push(failedCreateId);
    }
    for (const id of createdIds.reverse()) {
      await dockerExec(['rm', '-f', id], undefined, {
        timeoutMs: SIDECAR_ROLLBACK_TIMEOUT_MS,
      }).catch(() => {});
    }
    // Only a network made just now: nothing else can be on it yet.
    if (createdNetwork) {
      await dockerExec(['network', 'rm', networkName], undefined, {
        timeoutMs: SIDECAR_ROLLBACK_TIMEOUT_MS,
      }).catch(() => {});
    }
    throw err;
  }
}

export async function removeSidecarNetwork(networkName: string): Promise<void> {
  const { exitCode, stderr } = await dockerExec(['network', 'rm', networkName]);
  if (exitCode !== 0 && !/no such network|network .* not found/i.test(stderr)) {
    console.warn(
      `Warning: failed to remove network ${networkName}: ${printable(stderr)}`,
    );
  }
}

/** Returns whether this call created the network. */
async function ensureNetwork(name: string): Promise<boolean> {
  const { exitCode } = await dockerExec(['network', 'inspect', name]);
  if (exitCode === 0) {
    return false;
  }
  const { exitCode: createCode, stderr } = await dockerExec([
    'network',
    'create',
    name,
  ]);
  if (createCode === 0) {
    return true;
  }
  const { exitCode: recheck } = await dockerExec(['network', 'inspect', name]);
  if (recheck === 0) {
    return false;
  }
  throw new Error(`Failed to create network ${name}: ${stderr}`);
}

type ContainerStatus = {
  health: string;
  healthcheck: boolean;
  id: string;
  /** Undefined when Docker did not report them. */
  networks: string[] | undefined;
  spec: string;
  state: string;
};

async function inspectSidecar(
  containerRef: string,
  timeoutMs?: number,
): Promise<ContainerStatus | undefined> {
  const { exitCode, stderr, stdout } = await dockerExec(
    [
      'inspect',
      '--format',
      // `.ID`, not `.Id`: Docker falls back to the raw JSON for unknown fields
      // and there a missing Health is an error, not an empty value.
      '{{.ID}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{if .Config.Healthcheck}}yes{{end}}|{{index .Config.Labels "ccpod.spec"}}|{{range $name, $_ := .NetworkSettings.Networks}}{{$name}},{{end}}',
      containerRef,
    ],
    undefined,
    timeoutMs === undefined ? {} : { timeoutMs },
  );
  if (exitCode !== 0) {
    if (isNoSuchContainer(stderr)) {
      return undefined;
    }
    throw new Error(
      `Could not inspect sidecar container '${containerRef}': ${stderr || `exit ${exitCode}`}`,
    );
  }
  const [id, state, health = '', healthcheck = '', spec = '', networks] = stdout
    .trim()
    .split('|');
  return {
    health,
    healthcheck: healthcheck === 'yes',
    id: id ?? '',
    networks: networks?.split(',').filter(Boolean),
    spec,
    state: state ?? '',
  };
}

// Returns the newly-created Docker ID, or undefined when a running container is reused.
async function startSidecar(
  containerName: string,
  svc: ServiceConfig,
  networkName: string,
  profileName: string,
  projectHash: string,
  serviceName: string,
  origin: string,
): Promise<string | undefined> {
  const timeoutSeconds = svc.ready?.timeoutSeconds ?? 60;
  const readinessDeadline = Date.now() + timeoutSeconds * 1000;
  const spec = specHash(svc);
  const existing = await inspectSidecar(
    containerName,
    svc.ready
      ? remainingTimeout(readinessDeadline, serviceName, timeoutSeconds)
      : undefined,
  );
  if (existing?.state === 'running') {
    console.log(`  Sidecar already running: ${chalk.cyan(serviceName)}`);
    // Started by an older version, whose networks were named differently.
    if (existing.networks && !existing.networks.includes(networkName)) {
      const connected = await dockerExec([
        'network',
        'connect',
        '--alias',
        serviceName,
        networkName,
        existing.id,
      ]);
      if (connected.exitCode !== 0) {
        throw new Error(
          `Sidecar '${serviceName}' is not on the network ${networkName}: ${connected.stderr}. Run 'ccpod down' and try again.`,
        );
      }
    }
    // Not recreated behind the user's back: another session may be using it.
    if (existing.spec !== '' && existing.spec.split('.')[0] !== spec) {
      console.warn(
        `Warning: the config of sidecar '${serviceName}' changed since it was started. Run 'ccpod down' first to apply it.`,
      );
    }
    if (svc.ready) {
      await waitUntilReady(
        existing.id,
        serviceName,
        readinessDeadline,
        timeoutSeconds,
      );
    }
    return undefined;
  }
  if (existing) {
    const removed = await dockerExec(
      ['rm', '-f', existing.id || containerName],
      undefined,
      svc.ready
        ? {
            timeoutMs: remainingTimeout(
              readinessDeadline,
              serviceName,
              timeoutSeconds,
            ),
          }
        : {},
    );
    if (removed.exitCode !== 0 && !isGoneOrGoing(removed.stderr)) {
      throw new Error(
        `Failed to remove the old sidecar '${serviceName}': ${removed.stderr}`,
      );
    }
  }

  const args = [
    'create',
    '--name',
    containerName,
    '--network',
    networkName,
    '--network-alias',
    serviceName,
    '--label',
    `${LABEL_SPEC}=${spec}.${origin}`,
    '--label',
    `${LABEL_PROFILE}=${profileName}`,
    '--label',
    `${LABEL_PROJECT}=${projectHash}`,
    '--label',
    `${LABEL_TYPE}=${serviceName}`,
    '--label',
    `${LABEL_VERSION}=${VERSION}`,
  ];
  const sidecarEnv: Record<string, string> = {};
  for (const [rawK, v] of Object.entries(svc.env ?? {})) {
    const k = rawK.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
      console.warn(
        `Warning: sidecar '${serviceName}' env key '${printableLine(rawK)}' is not a valid identifier — ignoring it.`,
      );
      continue;
    }
    const upper = k.toUpperCase();
    if (upper.startsWith('CCPOD_') || upper.startsWith('DOCKER_')) {
      console.warn(
        `Warning: sidecar '${serviceName}' env key '${k}' is not allowed (would affect ccpod controls or redirect the docker client) — ignoring it.`,
      );
      continue;
    }
    args.push('-e', k);
    sidecarEnv[k] = v;
  }
  for (const vol of svc.volumes ?? []) {
    args.push('-v', vol);
  }
  for (const port of svc.ports ?? []) {
    args.push('-p', port);
  }
  const attemptId = randomUUID();
  const cidDir = mkdtempSync(join(tmpdir(), 'ccpod-sidecar-cid-'));
  const cidFile = join(cidDir, 'container-id');
  args.push(
    '--label',
    `ccpod.sidecar-attempt=${attemptId}`,
    '--cidfile',
    cidFile,
    svc.image,
  );

  try {
    let createResult: { exitCode: number; stderr: string; stdout: string };
    try {
      createResult = await dockerExec(args, sidecarEnv, {
        ...(svc.ready
          ? {
              timeoutMs: remainingTimeout(
                readinessDeadline,
                serviceName,
                timeoutSeconds,
              ),
            }
          : {}),
      });
    } catch (err) {
      const createdId = await recoverCreatedSidecarId(cidFile, attemptId);
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
        ...(createdId ? { createdId } : {}),
      });
    }

    const id = createResult.stdout.trim() || readContainerId(cidFile);
    if (createResult.exitCode !== 0 || !id) {
      const createdId = await recoverCreatedSidecarId(cidFile, attemptId);
      const error = new Error(
        `Failed to create sidecar '${serviceName}': ${createResult.stderr || `exit ${createResult.exitCode}`}`,
      ) as Error & { createdId?: string };
      if (createdId) {
        error.createdId = createdId;
      }
      throw error;
    }

    let startResult: { exitCode: number; stderr: string };
    try {
      startResult = await dockerExec(['start', id], undefined, {
        ...(svc.ready
          ? {
              timeoutMs: remainingTimeout(
                readinessDeadline,
                serviceName,
                timeoutSeconds,
              ),
            }
          : {}),
      });
    } catch (err) {
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
        createdId: id,
      });
    }
    if (startResult.exitCode !== 0) {
      // The create ID is owned even when starting fails; roll back by ID, never by name.
      throw Object.assign(
        new Error(
          `Failed to start sidecar '${serviceName}': ${startResult.stderr || `exit ${startResult.exitCode}`}`,
        ),
        { createdId: id },
      );
    }
    console.log(`  Started sidecar: ${chalk.cyan(serviceName)}`);
    if (svc.ready) {
      try {
        await waitUntilReady(
          id,
          serviceName,
          readinessDeadline,
          timeoutSeconds,
        );
      } catch (err) {
        throw Object.assign(
          err instanceof Error ? err : new Error(String(err)),
          {
            createdId: id,
          },
        );
      }
    }
    return id;
  } finally {
    rmSync(cidDir, { force: true, recursive: true });
  }
}

function readinessTimeoutError(
  serviceName: string,
  timeoutSeconds: number,
): Error {
  return new Error(
    `Timed out waiting for sidecar '${serviceName}' readiness after ${timeoutSeconds}s`,
  );
}

function remainingTimeout(
  deadline: number,
  serviceName: string,
  timeoutSeconds: number,
): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw readinessTimeoutError(serviceName, timeoutSeconds);
  }
  return Math.max(1, Math.ceil(remaining));
}

function readContainerId(path: string): string | undefined {
  try {
    const id = readFileSync(path, 'utf8').trim();
    return DOCKER_ID_RE.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

async function recoverCreatedSidecarId(
  cidFile: string,
  attemptId: string,
): Promise<string | undefined> {
  const fromFile = readContainerId(cidFile);
  if (fromFile) {
    return fromFile;
  }
  try {
    const { exitCode, stdout } = await dockerExec(
      ['ps', '-aq', '--filter', `label=ccpod.sidecar-attempt=${attemptId}`],
      undefined,
      { timeoutMs: 1000 },
    );
    const ids = stdout
      .trim()
      .split(/\s+/)
      .filter((id) => DOCKER_ID_RE.test(id));
    return exitCode === 0 && ids.length === 1 ? ids[0] : undefined;
  } catch {
    // Never guess by container name after an ambiguous create result.
    return undefined;
  }
}

async function waitUntilReady(
  containerId: string,
  serviceName: string,
  deadline: number,
  timeoutSeconds: number,
): Promise<void> {
  while (true) {
    if (Date.now() >= deadline) {
      throw readinessTimeoutError(serviceName, timeoutSeconds);
    }
    let status: ContainerStatus | undefined;
    try {
      status = await inspectSidecar(
        containerId,
        remainingTimeout(deadline, serviceName, timeoutSeconds),
      );
    } catch (err) {
      if (Date.now() >= deadline) {
        throw readinessTimeoutError(serviceName, timeoutSeconds);
      }
      throw err;
    }
    if (Date.now() >= deadline) {
      throw readinessTimeoutError(serviceName, timeoutSeconds);
    }
    if (!status) {
      throw new Error(
        `Sidecar '${serviceName}' disappeared while waiting for readiness`,
      );
    }
    if (status.state !== 'running') {
      throw new Error(
        `Sidecar '${serviceName}' exited while waiting for readiness (state: ${status.state})`,
      );
    }
    if (!status.healthcheck) {
      throw new Error(
        `Sidecar '${serviceName}' has no configured image healthcheck`,
      );
    }
    if (status.health === 'healthy') {
      return;
    }
    if (status.health === 'unhealthy') {
      throw new Error(`Sidecar '${serviceName}' became unhealthy`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
