import { dockerExec } from '../runtime/docker.ts';
import {
  LABEL_PROFILE,
  LABEL_PROJECT,
  LABEL_SESSION,
  LABEL_TYPE,
  LABEL_WORKDIR,
} from './builder.ts';

export interface CcpodContainer {
  exitCode?: number | null;
  health?: string | null;
  id: string;
  image: string;
  name: string;
  profile: string;
  project: string;
  running: boolean;
  /** Name given with `run --session`; absent for the default session. */
  session?: string;
  /** Docker lifecycle state: running, paused, restarting, exited, created, dead, removing. */
  state: string;
  status: string;
  type: string;
  workdir: string;
}

export interface ListFilter {
  /** Include stopped containers (default: running only). */
  all?: boolean;
  /** Inspect lifecycle details (failures produce null detail fields). */
  details?: boolean;
  profile?: string;
  project?: string;
  service?: string;
  session?: string;
}

/** The container has (or is about to have) live processes. */
export function isActiveState(state: string): boolean {
  return state === 'running' || state === 'paused' || state === 'restarting';
}

// Tab can't appear in a container id/name/state/image or a ccpod label value,
// unlike ',' or '|' (workdir paths may contain either).
const SEP = '\t';
const format = (label: (name: string) => string) =>
  [
    '{{.ID}}',
    '{{.Names}}',
    '{{.State}}',
    '{{.Image}}',
    '{{.Status}}',
    label(LABEL_PROFILE),
    label(LABEL_PROJECT),
    label(LABEL_WORKDIR),
    label(LABEL_TYPE),
    label(LABEL_SESSION),
  ].join(SEP);
const FORMAT = format((name) => `{{.Label "${name}"}}`);
// Podman's `ps` has a map of labels instead of `.Label`.
const PODMAN_FORMAT = format((name) => `{{index .Labels "${name}"}}`);

/**
 * List ccpod-labelled containers. Throws when docker itself fails — callers
 * such as `down`, `state clear` and `prune` make destructive decisions from
 * the result, and "docker unreachable" must not look like "nothing running".
 */
export async function listCcpodContainers(
  filter: ListFilter = {},
  exec: typeof dockerExec = dockerExec,
): Promise<CcpodContainer[]> {
  const args = ['ps'];
  if (filter.all) {
    args.push('-a');
  }
  args.push('--filter', `label=${LABEL_PROFILE}`);
  if (filter.profile) {
    args.push('--filter', `label=${LABEL_PROFILE}=${filter.profile}`);
  }
  if (filter.project) {
    args.push('--filter', `label=${LABEL_PROJECT}=${filter.project}`);
  }
  if (filter.service) {
    args.push('--filter', `label=${LABEL_TYPE}=${filter.service}`);
  }
  if (filter.session) {
    args.push('--filter', `label=${LABEL_SESSION}=${filter.session}`);
  }

  let result = await exec([...args, '--format', FORMAT]);
  if (result.exitCode !== 0 && result.stderr.includes('field Label in type')) {
    result = await exec([...args, '--format', PODMAN_FORMAT]);
  }
  const { exitCode, stderr, stdout } = result;
  if (exitCode !== 0) {
    throw new Error(`docker ps failed: ${stderr || 'unknown error'}`);
  }

  const containers: CcpodContainer[] = stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [
        id = '',
        name = '',
        state = '',
        image = '',
        status = '',
        profile = '',
        project = '',
        workdir = '',
        type = '',
        session = '',
      ] = line.split(SEP);
      return {
        id,
        image,
        name: name.replace(/^\//, ''),
        profile,
        project,
        running: state === 'running',
        ...(session ? { session } : {}),
        state,
        status,
        type,
        workdir,
      } satisfies CcpodContainer;
    })
    .filter((container) => container.id !== '');

  if (filter.details) {
    await Promise.all(
      containers.map(async (container) => {
        const result = await exec([
          'inspect',
          '--format',
          '{{.State.ExitCode}}\t{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}',
          container.id,
        ]).catch(() => null);
        if (result?.exitCode !== 0) {
          container.exitCode = null;
          container.health = null;
          return;
        }
        const [exit, health] = result.stdout.split(SEP);
        container.exitCode = /^-?\d+$/.test(exit ?? '') ? Number(exit) : null;
        container.health = health === 'none' ? null : health || null;
      }),
    );
  }
  return containers;
}
