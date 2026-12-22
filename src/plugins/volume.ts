import { PLUGINS_VOLUME_PREFIX } from '../constants.ts';
import { dockerExec } from '../runtime/docker.ts';

export interface VolumeSpec {
  labels: Record<string, string>;
  name: string;
}

/**
 * The volume of one project, or without `projectHash` the one that all projects
 * of the profile share. A profile name cannot have a dot, so no profile's volume
 * can be taken for a project volume of another one.
 */
export function pluginsVolumeName(
  profileName: string,
  projectHash?: string,
): string {
  return `${PLUGINS_VOLUME_PREFIX}${profileName}${projectHash ? `.${projectHash}` : ''}`;
}

/**
 * `docker run` would create a missing volume by itself, but without labels.
 * Another session may create it at the same moment: Docker then returns the
 * existing one, Podman fails.
 */
export async function ensureVolume(
  volume: VolumeSpec,
  exec: typeof dockerExec = dockerExec,
): Promise<void> {
  const { exitCode, stderr } = await exec([
    'volume',
    'create',
    ...Object.entries(volume.labels).flatMap(([key, value]) => [
      '--label',
      `${key}=${value}`,
    ]),
    volume.name,
  ]);
  if (exitCode !== 0 && !/already exists/i.test(stderr)) {
    throw new Error(`docker volume create failed: ${stderr}`);
  }
}

export async function volumeExists(name: string): Promise<boolean> {
  const { exitCode, stderr } = await dockerExec(['volume', 'inspect', name]);
  if (exitCode === 0) {
    return true;
  }
  if (/no such volume/i.test(stderr)) {
    return false;
  }
  throw new Error(`docker volume inspect failed: ${stderr}`);
}

export async function removeVolume(name: string): Promise<void> {
  const { exitCode, stderr } = await dockerExec(['volume', 'rm', name]);
  if (exitCode !== 0) {
    throw new Error(
      `docker volume rm failed: ${stderr}${
        /in use|being used/i.test(stderr)
          ? "\nA container still uses it, maybe a stopped one. Run 'ccpod down' in its project, or 'ccpod prune' to remove all stopped ccpod containers."
          : ''
      }`,
    );
  }
}

export async function listVolumeEntries(
  volumeName: string,
  mountPath: string,
): Promise<string[]> {
  const { exitCode, stderr, stdout } = await dockerExec([
    'run',
    '--rm',
    '-v',
    `${volumeName}:${mountPath}:ro`,
    'alpine',
    'sh',
    '-c',
    `ls -1 "${mountPath}" 2>/dev/null || true`,
  ]);
  if (exitCode !== 0) {
    throw new Error(`docker run failed: ${stderr}`);
  }
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && l !== '.' && l !== '..');
}
