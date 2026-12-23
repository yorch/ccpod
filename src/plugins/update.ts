import { resolveEnvForwarding, withholdApiKey } from '../auth/resolver.ts';
import { CONTAINER_PLUGINS_DIR } from '../constants.ts';
import { stripControlEnv } from '../container/builder.ts';
import { mountArgs } from '../container/mounts.ts';
import { containerPrivileges, privilegeArgs } from '../container/privileges.ts';
import { sshAccess } from '../container/ssh.ts';
import { dockerExec, dockerSpawn } from '../runtime/docker.ts';
import type { ProfileConfig } from '../types/index.ts';

/** Ids (`name@marketplace`) of the plugins installed in a plugins volume. */
export async function installedPlugins(
  volume: string,
  image: string,
): Promise<string[]> {
  const { exitCode, stderr, stdout } = await dockerExec([
    'run',
    '--rm',
    '--entrypoint',
    'sh',
    '-v',
    `${volume}:/plugins:ro`,
    image,
    '-c',
    '[ ! -f /plugins/installed_plugins.json ] || cat /plugins/installed_plugins.json',
  ]);
  if (exitCode !== 0) {
    throw new Error(`Could not read the plugins volume: ${stderr}`);
  }
  return parseInstalledPlugins(stdout);
}

export function parseInstalledPlugins(json: string): string[] {
  if (json.trim() === '') {
    return [];
  }
  const { plugins } = JSON.parse(json) as {
    plugins?: Record<string, unknown>;
  };
  // They become arguments of `claude`.
  return Object.keys(plugins ?? {}).filter((id) => !id.startsWith('-'));
}

// `claude plugin update` compares with the marketplace as last fetched, so
// without the refresh it finds nothing new.
const UPDATE_SCRIPT = `
failed=0
claude plugin marketplace update || failed=1
for plugin; do claude plugin update "$plugin" || failed=1; done
exit $failed`;

/**
 * Update plugins in a throwaway container: it gets the profile's env and SSH
 * access, which private marketplaces may need, but no project and no login.
 * Returns the exit code.
 */
export function updatePlugins(
  volume: string,
  image: string,
  profile: ProfileConfig,
  plugins: string[],
): Promise<number> {
  const env = stripControlEnv(
    withholdApiKey(profile.auth, resolveEnvForwarding(profile.env, [], [])),
  );
  const ssh = sshAccess(profile.ssh);
  // As in buildContainerSpec, or the files would belong to another uid than the
  // one a running session has.
  const uid = process.platform === 'linux' ? process.getuid?.() : undefined;
  return dockerSpawn(
    [
      'run',
      '--rm',
      ...privilegeArgs(containerPrivileges(profile.security?.privileges)),
      ...mountArgs([`${volume}:${CONTAINER_PLUGINS_DIR}`, ...ssh.binds]),
      ...ssh.env.flatMap((entry) => ['-e', entry]),
      ...(uid
        ? [
            '-e',
            `CCPOD_HOST_UID=${uid}`,
            '-e',
            `CCPOD_HOST_GID=${process.getgid?.() ?? uid}`,
          ]
        : []),
      ...Object.keys(env).flatMap((key) => ['-e', key]),
      image,
      'sh',
      '-c',
      UPDATE_SCRIPT,
      'sh',
      ...plugins,
    ],
    env,
  );
}
