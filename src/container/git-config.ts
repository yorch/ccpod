import { spawnSync } from 'node:child_process';

// ccpod run from a git hook inherits these; they would point git elsewhere.
const LOCATION_ENV = [
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_DIR',
  'GIT_INDEX_FILE',
  'GIT_WORK_TREE',
];

/** One value from the host's git; null when unset or git is unavailable. */
export function readGitConfig(
  scope: string[],
  key: string,
  cwd: string,
): string | null {
  const env = { ...process.env };
  for (const name of LOCATION_ENV) {
    delete env[name];
  }
  const { status, stdout } = spawnSync(
    'git',
    ['config', ...scope, '--null', '--get', key],
    {
      cwd,
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    },
  );
  return status === 0 ? stdout.replace(/\0$/, '') : null;
}

const MAX_IDENTITY_LENGTH = 256;

/**
 * The host's `user.name` and `user.email` as entrypoint variables. `--global`
 * keeps the project's own config out of it: that belongs to the repo, and git
 * in the container reads it anyway. The cwd still matters for the user's own
 * `includeIf "gitdir:..."` sections.
 */
export function resolveGitIdentityEnv(projectDir: string): string[] {
  const env: string[] = [];
  for (const [name, key] of [
    ['CCPOD_GIT_USER_NAME', 'user.name'],
    ['CCPOD_GIT_USER_EMAIL', 'user.email'],
  ] as const) {
    const value = readGitConfig(['--global', '--includes'], key, projectDir)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: git cannot store them in an identity either
      ?.replace(/[\x00-\x1f\x7f]+/g, ' ')
      .trim();
    if (value && value.length <= MAX_IDENTITY_LENGTH) {
      env.push(`${name}=${value}`);
    }
  }
  return env;
}
