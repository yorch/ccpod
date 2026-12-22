import { PLUGINS_VOLUME_PREFIX } from '../constants.ts';
import { dockerExec } from '../runtime/docker.ts';

export function pluginsVolumeName(profileName: string): string {
  return `${PLUGINS_VOLUME_PREFIX}${profileName}`;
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
    throw new Error(`docker volume rm failed: ${stderr}`);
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
