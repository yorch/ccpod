import { join } from 'node:path';
import { confirm, input, select } from '@inquirer/prompts';
import chalk from 'chalk';
import { parse } from 'yaml';
import {
  copyCredentials,
  writeKeychainCredentials,
} from '../auth/credential-copy.ts';
import { detectAuth } from '../auth/detector.ts';
import { DEFAULT_TOKEN_ENV } from '../auth/resolver.ts';
import {
  keyFileSchema,
  type ProfileConfigInput,
  profileConfigSchema,
  tokenFileSchema,
} from '../config/schema.ts';
import { OFFICIAL_IMAGE } from '../constants.ts';
import { downloadOfficialDockerfile } from '../image/downloader.ts';
import {
  ensureCcpodDirs,
  getProfileDir,
  profileExists,
  retireConfigDir,
} from '../profile/manager.ts';
import { detectRuntime } from '../runtime/detector.ts';
import { defaultAllowedHosts } from './allowed-hosts.ts';
import {
  buildAnnotatedProfileYaml,
  writeValidatedProfile,
} from './profile-yaml.ts';

// The `{{profile_dir}}` placeholder (rather than an absolute path) keeps the
// profile valid after `profile export` to another machine or a rename.
const OWN_CONFIG_PATH = '{{profile_dir}}/config';
const PRIVATE_REPOS_URL =
  'https://ccpod.brnby.com/features/ssh/#private-repositories-over-https';

interface AuthChoice {
  auth: ProfileConfigInput['auth'];
  /** Host login to copy into the new profile. */
  hostToken?: string;
  /** Profile whose OAuth credentials to copy into the new one. */
  sourceProfile?: string;
}

async function promptAuth(
  profileName: string,
  step: string,
): Promise<AuthChoice> {
  const {
    envKey,
    envToken,
    hostKeychainToken,
    hostCredsFound,
    profiles: existingProfiles,
  } = detectAuth(profileName);

  const authChoices: { name: string; value: string }[] = [];
  if (hostCredsFound) {
    authChoices.push({
      name: 'Proxy — share host OAuth session (no credential copy, no refresh race)',
      value: 'proxy-keychain',
    });
  }
  if (hostKeychainToken) {
    authChoices.push({
      name: 'Use host Claude Code OAuth (macOS Keychain) — copies credentials (may conflict)',
      value: 'host-keychain',
    });
  }
  if (envKey) {
    authChoices.push({
      name: `API key — ${envKey} (detected in env)`,
      value: `detected:${envKey}`,
    });
  }
  if (envToken) {
    authChoices.push({
      name: `Long-lived token — ${DEFAULT_TOKEN_ENV} (detected in env)`,
      value: 'detected-token',
    });
  }
  for (const { name, auth } of existingProfiles) {
    const desc =
      auth?.type === 'oauth'
        ? 'OAuth'
        : auth?.type === 'oauth-token'
          ? 'long-lived token'
          : auth?.type === 'proxy'
            ? 'proxy'
            : auth?.keyFile
              ? `keyFile: ${auth.keyFile}`
              : `keyEnv: ${auth?.keyEnv ?? 'ANTHROPIC_API_KEY'}`;
    authChoices.push({
      name: `Copy auth from profile '${name}' (${desc})`,
      value: `profile:${name}`,
    });
  }
  authChoices.push(
    { name: 'API key — environment variable', value: 'env' },
    { name: 'API key — file on disk', value: 'file' },
    { name: 'OAuth (browser login via claude)', value: 'oauth' },
    {
      name: "Long-lived token from 'claude setup-token' — environment variable",
      value: 'token-env',
    },
    {
      name: "Long-lived token from 'claude setup-token' — file on disk",
      value: 'token-file',
    },
    {
      name: 'Proxy — share host OAuth session (no credential copy)',
      value: 'proxy',
    },
  );

  const authMethod = await select({
    choices: authChoices,
    message: `${step} Auth method`,
  });

  let authConfig: ProfileConfigInput['auth'];
  let sourceProfile: string | undefined;
  let hostToken: string | undefined;
  if (authMethod === 'proxy-keychain' || authMethod === 'proxy') {
    authConfig = { type: 'proxy' };
    console.log(
      chalk.dim(
        `     Proxy mode: ccpod starts a local HTTP proxy that injects your host\n     OAuth token into container requests. No credentials are copied — the\n     container uses a sentinel API key, and the proxy handles refresh centrally.\n     Multiple containers share one OAuth session without refresh-token races.`,
      ),
    );
  } else if (authMethod === 'host-keychain') {
    authConfig = { type: 'oauth' };
    hostToken = hostKeychainToken;
  } else if (authMethod.startsWith('detected:')) {
    authConfig = await apiKeyAuth({
      keyEnv: authMethod.slice('detected:'.length),
    });
  } else if (authMethod.startsWith('profile:')) {
    const sourceName = authMethod.slice('profile:'.length);
    const found = existingProfiles.find((p) => p.name === sourceName);
    if (!found) {
      console.warn(
        chalk.yellow(
          `     Profile '${sourceName}' not found; using default API key config.`,
        ),
      );
    }
    authConfig = found?.auth ?? {
      keyEnv: 'ANTHROPIC_API_KEY',
      type: 'api-key',
    };
    if (found?.auth?.type === 'oauth') {
      sourceProfile = sourceName;
    }
  } else if (authMethod === 'env') {
    const keyEnv = await input({
      default: 'ANTHROPIC_API_KEY',
      message: '     Env var name',
    });
    authConfig = await apiKeyAuth({ keyEnv });
    if (!process.env[keyEnv]) {
      console.log(
        chalk.yellow(
          `     ${keyEnv} is not set in this shell; export it before 'ccpod run'.`,
        ),
      );
    }
  } else if (authMethod === 'file') {
    const keyFile = await input({
      default: `~/.ccpod/credentials/${profileName}/api_key`,
      message: '     Key file path',
      validate: (v) => {
        const parsed = keyFileSchema.safeParse(v);
        return parsed.success || (parsed.error.issues[0]?.message ?? false);
      },
    });
    authConfig = await apiKeyAuth({ keyFile });
  } else if (authMethod === 'detected-token') {
    authConfig = { tokenEnv: DEFAULT_TOKEN_ENV, type: 'oauth-token' };
  } else if (authMethod === 'token-env') {
    const tokenEnv = await input({
      default: DEFAULT_TOKEN_ENV,
      message: '     Env var name',
    });
    authConfig = { tokenEnv, type: 'oauth-token' };
    if (!process.env[tokenEnv]) {
      console.log(
        chalk.yellow(
          `     ${tokenEnv} is not set in this shell; run 'claude setup-token' and export the result before 'ccpod run'.`,
        ),
      );
    }
  } else if (authMethod === 'token-file') {
    const tokenFile = await input({
      default: `~/.ccpod/credentials/${profileName}/oauth_token`,
      message: '     Token file path',
      validate: (v) => {
        const parsed = tokenFileSchema.safeParse(v);
        return parsed.success || (parsed.error.issues[0]?.message ?? false);
      },
    });
    authConfig = { tokenFile, type: 'oauth-token' };
    console.log(
      chalk.dim(
        `     Run 'claude setup-token' and save the token to ${tokenFile} (chmod 600).`,
      ),
    );
  } else {
    authConfig = { type: 'oauth' };
    console.log(
      chalk.dim(
        `     OAuth tokens will be stored in ~/.ccpod/credentials/${profileName}/`,
      ),
    );
  }

  return { auth: authConfig, hostToken, sourceProfile };
}

async function apiKeyAuth(source: {
  keyEnv?: string;
  keyFile?: string;
}): Promise<ProfileConfigInput['auth']> {
  const viaProxy = await select({
    choices: [
      {
        description:
          'Any code in the container can read it. You can detach from a session and come back.',
        name: 'Pass it to the container',
        value: false,
      },
      {
        description:
          'A local proxy adds it to the requests. Code in the container can use it during a session, but cannot take it. You cannot detach from a session. Good for code you do not trust.',
        name: 'Keep it on this machine',
        value: true,
      },
    ],
    message: '     Where should the key be?',
  });
  return { ...source, type: 'api-key', ...(viaProxy ? { viaProxy } : {}) };
}

async function promptConfigSource(
  step: string,
): Promise<ProfileConfigInput['config']> {
  const configSource = await select({
    choices: [
      { name: 'Start empty', value: 'empty' },
      { name: 'Local directory', value: 'local' },
      { name: 'Git repository', value: 'git' },
    ],
    message: `${step} Config source (CLAUDE.md, settings.json, skills, extensions)`,
  });

  if (configSource === 'empty') {
    return buildEmptyConfig();
  }
  if (configSource === 'local') {
    const path = await input({
      message: '     Config directory path (absolute or ~/...)',
      validate: (v) =>
        /^(~?\/|~$)/.test(v.trim()) || 'Enter an absolute path or ~/...',
    });
    return { path: path.trim(), source: 'local' };
  }
  const repo = await input({
    message: '     Git repo URL',
    validate: (v) => v.trim() !== '' || 'Repo URL cannot be empty',
  });
  const ref = await input({
    default: 'main',
    message: '     Branch / tag / ref',
  });
  const sync = await select({
    choices: [
      { name: 'Daily (once per day)', value: 'daily' },
      { name: 'Always (every run)', value: 'always' },
      { name: 'Pin (never update)', value: 'pin' },
    ],
    message: '     Sync strategy',
  });
  return { ref, repo: repo.trim(), source: 'git', sync };
}

async function promptNetwork(
  step: string,
  auth: ProfileConfigInput['auth'],
  full: boolean,
): Promise<NonNullable<ProfileConfigInput['network']>> {
  const choice = await select({
    choices: [
      {
        description:
          'Hosts that are not listed in profile.yml are blocked, including web pages Claude tries to fetch. You can edit the list.',
        name: 'Filtered — package registries, GitHub, GitLab and what Claude needs (recommended)',
        value: 'hostname',
      },
      ...(full
        ? [
            {
              description:
                'The same list, but as IP addresses looked up at the start. Also passes SSH and other protocols, and other sites on the same addresses.',
              name: 'Restricted by address — for tools that cannot use an HTTP proxy',
              value: 'address',
            },
          ]
        : []),
      {
        description:
          'Claude, and any code it runs, can send your project and its credentials anywhere.',
        name: 'Full — every host',
        value: 'full',
      },
    ],
    message: `${step} Network access`,
  });
  return choice === 'hostname' || choice === 'address'
    ? {
        allow: defaultAllowedHosts(auth),
        filter: choice,
        policy: 'restricted',
      }
    : { allow: [], policy: 'full' };
}

async function promptImage(
  step: string,
): Promise<NonNullable<ProfileConfigInput['image']>> {
  const imageChoice = await select({
    choices: [
      {
        description: 'Pre-built, always up-to-date. Best for most users.',
        name: `Official image (${OFFICIAL_IMAGE})`,
        value: 'official',
      },
      {
        description:
          'Use any image from a registry (e.g. your own fork or a private image).',
        name: 'Custom image reference',
        value: 'custom',
      },
      {
        description:
          'Add tools, pin versions, or install packages. Requires a local build step.',
        name: 'Build your own — download Dockerfile for local customization',
        value: 'build',
      },
    ],
    message: `${step} Docker image`,
  });

  if (imageChoice === 'custom') {
    const imageRef = await input({
      message: '     Image reference',
      validate: (v) => v.trim() !== '' || 'Image reference cannot be empty',
    });
    return { use: imageRef.trim() };
  }
  if (imageChoice === 'build') {
    return { dockerfile: '{{profile_dir}}/Dockerfile', use: 'build' };
  }
  return { use: OFFICIAL_IMAGE };
}

async function downloadDockerfile(profileDir: string): Promise<void> {
  console.log();
  console.log(chalk.dim('Downloading Dockerfile and entrypoint.sh...'));
  try {
    await downloadOfficialDockerfile(profileDir);
    console.log(
      chalk.green(`✓ Dockerfile saved to ${join(profileDir, 'Dockerfile')}`),
    );
    console.log(
      chalk.green(
        `✓ entrypoint.sh saved to ${join(profileDir, 'entrypoint.sh')}`,
      ),
    );
    console.log(
      chalk.dim(
        `\nEdit ${join(profileDir, 'Dockerfile')}, then run: ccpod image build --apply`,
      ),
    );
  } catch (err) {
    console.log(
      chalk.yellow(
        `⚠ Download failed: ${err}. Run 'ccpod image init' manually.`,
      ),
    );
  }
}

export async function runWizard(profileName = 'default'): Promise<void> {
  console.log(chalk.bold('\nccpod setup wizard\n'));

  if (profileExists(profileName)) {
    console.log(chalk.yellow(`Profile '${profileName}' already exists.`));
    const proceed = await confirm({
      default: false,
      message: 'Continue and overwrite it?',
    });
    if (!proceed) {
      console.log('Aborted.');
      return;
    }
    console.log();
  }

  const mode = await select({
    choices: [
      {
        name: 'Quick — auth and network access, sensible defaults for everything else',
        value: 'quick',
      },
      {
        name: 'Full — configure network, state, SSH, image, and more',
        value: 'full',
      },
    ],
    message: 'Setup mode',
  });

  const totalSteps = mode === 'quick' ? 4 : 9;

  // Step 1 — runtime detection (auto)
  console.log();
  console.log(chalk.dim('Detecting container runtime...'));
  try {
    const runtime = detectRuntime();
    console.log(
      chalk.green(`✓ [1/${totalSteps}] ${capitalize(runtime.name)} detected`) +
        chalk.dim(` (${runtime.socketPath})`),
    );
  } catch {
    console.log(
      chalk.yellow(
        `⚠ [1/${totalSteps}] No runtime detected — install Docker, OrbStack, Colima, or Podman before running containers.`,
      ),
    );
  }

  // Step 2 — auth
  console.log();
  const { auth, hostToken, sourceProfile } = await promptAuth(
    profileName,
    `[2/${totalSteps}]`,
  );

  // Quick mode — defaults for everything else
  if (mode === 'quick') {
    console.log();
    const network = await promptNetwork(`[3/${totalSteps}]`, auth, false);
    console.log(
      chalk.dim(
        `     Your SSH keys stay out of the container. For private repositories, use a\n     token: ${PRIVATE_REPOS_URL}\n     or set ssh.agentForward: true${network.filter === 'hostname' ? ' and network.filter: address' : ''} in the profile.`,
      ),
    );
    const written = await writeProfile(profileName, totalSteps, {
      auth,
      config: buildEmptyConfig(),
      image: { use: OFFICIAL_IMAGE },
      network,
      ssh: { agentForward: false, mountSshDir: false },
      state: 'ephemeral',
    });
    if (written) {
      copyCredentials(sourceProfile, profileName);
      writeKeychainCredentials(hostToken, profileName);
    }
    return;
  }

  // Full mode

  // Step 3 — config source
  console.log();
  const config = await promptConfigSource(`[3/${totalSteps}]`);

  // Step 4 — network policy
  console.log();
  const network = await promptNetwork(`[4/${totalSteps}]`, auth, true);

  // Step 5 — state persistence
  console.log();
  const state = await select({
    choices: [
      {
        name: 'Ephemeral — history lost when container is removed',
        value: 'ephemeral',
      },
      {
        name: 'Persistent — history survives container removal (~/.ccpod/state)',
        value: 'persistent',
      },
    ],
    message: `[5/${totalSteps}] Session state`,
  });

  // Step 6 — SSH
  console.log();
  console.log(chalk.dim(`[6/${totalSteps}] SSH configuration`));
  const agentForward = await confirm({
    default: false,
    message: '     Forward host SSH agent into container?',
  });
  const mountSshDir = await confirm({
    default: false,
    message: '     Bind-mount ~/.ssh (read-only) for direct key access?',
  });
  if ((agentForward || mountSshDir) && network.filter === 'hostname') {
    console.log(
      chalk.yellow(
        '     The network filter only passes HTTP(S), so git over SSH will not work.\n     Set network.filter: address in the profile if you need it.',
      ),
    );
  } else if (!agentForward && !mountSshDir) {
    console.log(
      chalk.dim(`     Private repositories need a token: ${PRIVATE_REPOS_URL}`),
    );
  }

  // Step 7 — isolation
  console.log();
  const isolation = await confirm({
    default: false,
    message: `[7/${totalSteps}] Isolate profile from project config? (ignore project .ccpod.yml, CLAUDE.md, and .claude/settings.json)`,
  });

  // Step 8 — image
  console.log();
  const image = await promptImage(`[8/${totalSteps}]`);
  if (
    network.filter === 'hostname' &&
    !image.dockerfile &&
    image.use !== OFFICIAL_IMAGE
  ) {
    console.log(
      chalk.dim(
        `     The network filter needs an image built from ${OFFICIAL_IMAGE}.\n     With another one, set network.filter: address in the profile.`,
      ),
    );
  }

  const written = await writeProfile(profileName, totalSteps, {
    auth,
    config,
    image,
    isolation,
    network,
    ssh: { agentForward, mountSshDir },
    state,
  });

  if (written) {
    copyCredentials(sourceProfile, profileName);
    writeKeychainCredentials(hostToken, profileName);
  }

  if (written && image.dockerfile) {
    await downloadDockerfile(getProfileDir(profileName));
  }
}

function buildEmptyConfig(): ProfileConfigInput['config'] {
  return { path: OWN_CONFIG_PATH, source: 'local' };
}

async function writeProfile(
  profileName: string,
  totalSteps: number,
  opts: {
    auth: ProfileConfigInput['auth'];
    config: ProfileConfigInput['config'];
    image: NonNullable<ProfileConfigInput['image']>;
    isolation?: boolean;
    network: NonNullable<ProfileConfigInput['network']>;
    ssh: NonNullable<ProfileConfigInput['ssh']>;
    state: 'ephemeral' | 'persistent';
  },
): Promise<boolean> {
  const profileDir = getProfileDir(profileName);

  console.log();
  const ok = await confirm({
    default: true,
    message: `[${totalSteps}/${totalSteps}] Write profile '${profileName}' to ${profileDir}?`,
  });
  if (!ok) {
    console.log('Aborted.');
    return false;
  }

  const profile: ProfileConfigInput = {
    auth: opts.auth,
    claudeArgs: [],
    config: opts.config,
    env: [],
    image: opts.image,
    init: [],
    isolation: opts.isolation ?? false,
    name: profileName,
    network: opts.network,
    plugins: [],
    ports: { autoDetectMcp: true, list: [] },
    services: {},
    ssh: opts.ssh,
    state: opts.state,
    // Every project is mounted at /workspace, so with shared state `--continue`
    // in one project would resume (and send) another project's conversation.
    stateIsolation: 'per-project',
  };

  const profileYaml = buildAnnotatedProfileYaml(profile);
  // Validate the exact serialized artifact before creating directories or
  // overwriting an existing profile.
  profileConfigSchema.parse(parse(profileYaml));

  ensureCcpodDirs();
  if (opts.config.source === 'git') {
    // git-sync refuses a config/ that is not a checkout, which is what an
    // earlier non-git setup of this profile leaves behind.
    const backup = retireConfigDir(profileDir);
    if (backup) {
      console.log(chalk.dim(`Previous local config kept at ${backup}`));
    }
  }
  writeValidatedProfile(
    profileDir,
    profile,
    opts.config.path === OWN_CONFIG_PATH
      ? join(profileDir, 'config')
      : undefined,
  );

  console.log(chalk.green(`\n✓ Profile '${profileName}' created.`));
  console.log(chalk.dim(`  ${join(profileDir, 'profile.yml')}`));
  console.log(chalk.dim("\nRun 'ccpod run' to launch Claude Code.\n"));
  return true;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
