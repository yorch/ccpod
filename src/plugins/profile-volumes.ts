import { PLUGINS_VOLUME_PREFIX } from '../constants.ts';
import { computeProjectHash, LABEL_WORKDIR } from '../container/builder.ts';
import { claimNotice } from '../profile/manager.ts';
import { dockerExec } from '../runtime/docker.ts';
import type { ProfileConfig } from '../types/index.ts';
import { pluginsVolumeName, volumeExists } from './volume.ts';

const VOLUME_NAME_RE = new RegExp(
  `^${PLUGINS_VOLUME_PREFIX}([a-zA-Z0-9_-]{1,64})(?:\\.([a-f0-9]{16}))?$`,
);

export interface PluginsVolume {
  name: string;
  profile: string;
  /** Absent for the volume shared by all projects of the profile. */
  projectHash?: string;
  /** Absent if the volume was not created by ccpod itself (e.g. restored). */
  projectPath?: string;
}

/** The volume that sessions of this project use. */
export function projectVolumeName(
  profileName: string,
  profile: Pick<ProfileConfig, 'pluginIsolation'>,
  projectDir: string,
): string {
  return pluginsVolumeName(
    profileName,
    profile.pluginIsolation === 'per-project'
      ? computeProjectHash(projectDir)
      : undefined,
  );
}

/** Whether sessions of the profile, as configured now, can use the volume. */
export function isVolumeInUse(
  volume: PluginsVolume,
  profile: Pick<ProfileConfig, 'pluginIsolation'>,
): boolean {
  return (
    (volume.projectHash !== undefined) ===
    (profile.pluginIsolation === 'per-project')
  );
}

/**
 * All plugins volumes, or those of one profile. Throws when Docker fails:
 * callers delete things based on the result.
 */
export async function listPluginsVolumes(
  profile?: string,
): Promise<PluginsVolume[]> {
  const list = await dockerExec([
    'volume',
    'ls',
    '--filter',
    `name=${PLUGINS_VOLUME_PREFIX}`,
    '--format',
    '{{.Name}}',
  ]);
  if (list.exitCode !== 0) {
    throw new Error(`docker volume ls failed: ${list.stderr}`);
  }
  const volumes: PluginsVolume[] = [];
  for (const line of list.stdout.split('\n')) {
    const match = VOLUME_NAME_RE.exec(line.trim());
    if (!match?.[1] || (profile && match[1] !== profile)) {
      continue;
    }
    volumes.push({
      name: match[0],
      profile: match[1],
      ...(match[2] ? { projectHash: match[2] } : {}),
    });
  }
  const perProject = volumes.filter((v) => v.projectHash);
  if (perProject.length > 0) {
    // JSON, because a path can hold any separator, and because Docker and
    // Podman disagree on label templates.
    const inspect = await dockerExec([
      'volume',
      'inspect',
      ...perProject.map((v) => v.name),
    ]);
    // It fails if one of them was removed just now, but prints the others.
    if (inspect.exitCode !== 0 && !/no such volume/i.test(inspect.stderr)) {
      throw new Error(`docker volume inspect failed: ${inspect.stderr}`);
    }
    const details = JSON.parse(inspect.stdout.trim() || '[]') as {
      Labels?: Record<string, string> | null;
      Name: string;
    }[];
    for (const volume of perProject) {
      const path = details.find((d) => d.Name === volume.name)?.Labels?.[
        LABEL_WORKDIR
      ];
      if (path) {
        volume.projectPath = path;
      }
    }
  }
  return volumes;
}

/**
 * True once per profile, if it has the shared volume of an older ccpod that its
 * sessions no longer use.
 */
export async function claimPluginsNotice(
  profileName: string,
  profile: Pick<ProfileConfig, 'pluginIsolation'>,
): Promise<boolean> {
  return (
    profile.pluginIsolation === 'per-project' &&
    claimNotice(profileName, '.ccpod-plugins-notice') &&
    (await volumeExists(pluginsVolumeName(profileName)).catch(() => false))
  );
}
