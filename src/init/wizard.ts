import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { confirm, input, select } from '@inquirer/prompts';
import chalk from 'chalk';
import { parse } from 'yaml';
import {
  readHostCredentialJsonRaw,
  readHostOAuthCredentials,
} from '../auth/keychain.ts';
import {
  keyFileSchema,
  type ProfileConfigInput,
  profileConfigSchema,
} from '../config/schema.ts';
import { OFFICIAL_IMAGE } from '../constants.ts';
import { downloadOfficialDockerfile } from '../image/downloader.ts';
import {
  ensureCcpodDirs,
  getCredentialsDir,
  getProfileDir,
  listProfiles,
  profileExists,
  retireConfigDir,
} from '../profile/manager.ts';
import { detectRuntime } from '../runtime/detector.ts';
import {
  buildAnnotatedProfileYaml,
  writeValidatedProfile,
} from './profile-yaml.ts';

type DetectedAuth = {
  envKey: string | undefined;
  hostKeychainToken: string | undefined;
  hostCredsFound: boolean;
  profiles: Array<{ name: string; auth: ProfileConfigInput['auth'] }>;
};

function detectAuth(currentProfile: string): DetectedAuth {
  const envKey = process.env.ANTHROPIC_API_KEY
    ? 'ANTHROPIC_API_KEY'
    : undefined;

  // Same host-store read (with the -a fallback) the proxy uses at runtime, so
  // the wizard's detection matches. The raw JSON is kept for the copy path.
  const hostKeychainToken = readHostCredentialJsonRaw();
  const hostCreds = hostKeychainToken ? readHostOAuthCredentials() : undefined;

  const profiles: DetectedAuth['profiles'] = [];
  for (const name of listProfiles()) {
    if (name === currentProfile) {
      continue;
    }
    try {
      const raw = readFileSync(
        join(getProfileDir(name), 'profile.yml'),
        'utf8',
      );
      const parsed = parse(raw) as { auth?: unknown };
      const authResult = profileConfigSchema.shape.auth.safeParse(parsed?.auth);
      if (authResult.success) {
        profiles.push({ auth: authResult.data, name });
      }
    } catch {
      // skip unreadable profiles
    }
  }
  return { envKey, hostCredsFound: !!hostCreds, hostKeychainToken, profiles };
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

  const mode = (await select({
    choices: [
      {
        name: 'Quick — auth only, sensible defaults for everything else',
        value: 'quick',
      },
      {
        name: 'Full — configure network, state, SSH, image, and more',
        value: 'full',
      },
    ],
    message: 'Setup mode',
  })) as 'full' | 'quick';

  const totalSteps = mode === 'quick' ? 3 : 9;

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
  const {
    envKey,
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
  for (const { name, auth } of existingProfiles) {
    const desc =
      auth?.type === 'oauth'
        ? 'OAuth'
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
      name: 'Proxy — share host OAuth session (no credential copy)',
      value: 'proxy',
    },
  );

  const authMethod = await select({
    choices: authChoices,
    message: `[2/${totalSteps}] Auth method`,
  });

  let authConfig: ProfileConfigInput['auth'];
  let credentialSourceProfile: string | undefined;
  let hostKeychainTokenToWrite: string | undefined;
  if (authMethod === 'proxy-keychain' || authMethod === 'proxy') {
    authConfig = { type: 'proxy' };
    console.log(
      chalk.dim(
        `     Proxy mode: ccpod starts a local HTTP proxy that injects your host\n     OAuth token into container requests. No credentials are copied — the\n     container uses a sentinel API key, and the proxy handles refresh centrally.\n     Multiple containers share one OAuth session without refresh-token races.`,
      ),
    );
  } else if (authMethod === 'host-keychain') {
    authConfig = { type: 'oauth' };
    hostKeychainTokenToWrite = hostKeychainToken;
  } else if (authMethod.startsWith('detected:')) {
    authConfig = {
      keyEnv: authMethod.slice('detected:'.length),
      type: 'api-key',
    };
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
      credentialSourceProfile = sourceName;
    }
  } else if (authMethod === 'env') {
    const keyEnv = await input({
      default: 'ANTHROPIC_API_KEY',
      message: '     Env var name',
    });
    authConfig = { keyEnv, type: 'api-key' };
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
    authConfig = { keyFile, type: 'api-key' };
  } else {
    authConfig = { type: 'oauth' };
    console.log(
      chalk.dim(
        `     OAuth tokens will be stored in ~/.ccpod/credentials/${profileName}/`,
      ),
    );
  }

  // Quick mode — defaults for everything else
  if (mode === 'quick') {
    const written = await writeProfile(profileName, totalSteps, {
      auth: authConfig,
      config: buildEmptyConfig(),
      createConfigDir: true,
      image: { use: OFFICIAL_IMAGE },
      network: { allow: [], policy: 'full' },
      ssh: { agentForward: true, mountSshDir: false },
      state: 'ephemeral',
    });
    if (written) {
      copyCredentials(credentialSourceProfile, profileName);
      writeKeychainCredentials(hostKeychainTokenToWrite, profileName);
    }
    return;
  }

  // Full mode — steps 3–7

  // Step 3 — config source
  console.log();
  const configSource = await select({
    choices: [
      { name: 'Start empty', value: 'empty' },
      { name: 'Local directory', value: 'local' },
      { name: 'Git repository', value: 'git' },
    ],
    message: `[3/${totalSteps}] Config source (CLAUDE.md, settings.json, skills, extensions)`,
  });

  let configConfig: ProfileConfigInput['config'];
  let createConfigDir = false;
  if (configSource === 'empty') {
    configConfig = buildEmptyConfig();
    createConfigDir = true;
  } else if (configSource === 'local') {
    const path = await input({
      message: '     Config directory path (absolute or ~/...)',
      validate: (v) =>
        /^(~?\/|~$)/.test(v.trim()) || 'Enter an absolute path or ~/...',
    });
    configConfig = { path: path.trim(), source: 'local' };
  } else {
    const repo = await input({
      message: '     Git repo URL',
      validate: (v) => v.trim() !== '' || 'Repo URL cannot be empty',
    });
    const ref = await input({
      default: 'main',
      message: '     Branch / tag / ref',
    });
    const sync = (await select({
      choices: [
        { name: 'Daily (once per day)', value: 'daily' },
        { name: 'Always (every run)', value: 'always' },
        { name: 'Pin (never update)', value: 'pin' },
      ],
      message: '     Sync strategy',
    })) as 'always' | 'daily' | 'pin';
    configConfig = { ref, repo: repo.trim(), source: 'git', sync };
  }

  // Step 4 — network policy
  console.log();
  const networkPolicy = (await select({
    choices: [
      { name: 'Full — unrestricted outbound', value: 'full' },
      { name: 'Restricted — iptables allow-list', value: 'restricted' },
    ],
    message: `[4/${totalSteps}] Default network policy`,
  })) as 'full' | 'restricted';

  // Step 5 — state persistence
  console.log();
  const state = (await select({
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
  })) as 'ephemeral' | 'persistent';

  // Step 6 — SSH
  console.log();
  console.log(chalk.dim(`[6/${totalSteps}] SSH configuration`));
  const agentForward = await confirm({
    default: true,
    message: '     Forward host SSH agent into container?',
  });
  const mountSshDir = await confirm({
    default: false,
    message: '     Bind-mount ~/.ssh (read-only) for direct key access?',
  });

  // Step 7 — isolation
  console.log();
  const isolation = await confirm({
    default: false,
    message: `[7/${totalSteps}] Isolate profile from project config? (ignore project .ccpod.yml, CLAUDE.md, and .claude/settings.json)`,
  });

  // Step 8 — image
  console.log();
  const imageChoice = (await select({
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
    message: `[8/${totalSteps}] Docker image`,
  })) as 'build' | 'custom' | 'official';

  let imageConfig: NonNullable<ProfileConfigInput['image']>;
  if (imageChoice === 'custom') {
    const imageRef = await input({
      message: '     Image reference',
      validate: (v) => v.trim() !== '' || 'Image reference cannot be empty',
    });
    imageConfig = { use: imageRef.trim() };
  } else if (imageChoice === 'build') {
    imageConfig = {
      dockerfile: '{{profile_dir}}/Dockerfile',
      use: 'build',
    };
  } else {
    imageConfig = { use: OFFICIAL_IMAGE };
  }

  const written = await writeProfile(profileName, totalSteps, {
    auth: authConfig,
    config: configConfig,
    createConfigDir,
    image: imageConfig,
    isolation,
    network: { allow: [], policy: networkPolicy },
    ssh: { agentForward, mountSshDir },
    state,
  });

  if (written) {
    copyCredentials(credentialSourceProfile, profileName);
    writeKeychainCredentials(hostKeychainTokenToWrite, profileName);
  }

  if (written && imageChoice === 'build') {
    const profileDir = getProfileDir(profileName);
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
}

// Only these keys are needed for auth/identity — everything else (mcpServers,
// projects, recentFiles, etc.) belongs to the host and must not leak into containers.
// anonymousId is omitted intentionally: it's a telemetry identifier; containers
// should get a fresh one rather than inheriting the host's analytics identity.
const CLAUDE_JSON_KEEP_KEYS = [
  'oauthAccount',
  'userID',
  'hasCompletedOnboarding',
  'lastOnboardingVersion',
  'migrationVersion',
] as const;

function sanitizeClaudeJson(src: string): string {
  try {
    const parsed = JSON.parse(readFileSync(src, 'utf8')) as Record<
      string,
      unknown
    >;
    const filtered: Record<string, unknown> = {};
    for (const key of CLAUDE_JSON_KEEP_KEYS) {
      if (key in parsed) {
        filtered[key] = parsed[key];
      }
    }
    return JSON.stringify(filtered);
  } catch {
    return '{}';
  }
}

/** True when `path` exists and is a symlink (never follows it). */
function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Read a credential source file, refusing symlinks. The credentials dirs are
 * mounted read-write into containers, so a container (or an untrusted repo
 * running inside one) can plant a symlink there pointing at any host file.
 */
function readCredentialSource(path: string): string | undefined {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) {
      console.warn(
        chalk.yellow(`warning: not copying ${path}: not a regular file`),
      );
      return undefined;
    }
  } catch {
    return undefined; // absent
  }
  return readFileSync(path, 'utf8');
}

/**
 * Write a credential file without following a symlink at the destination: a
 * planted link is removed first, and O_NOFOLLOW guards the final open.
 */
function writeCredentialDest(dest: string, data: string): void {
  if (isSymlink(dest)) {
    rmSync(dest, { force: true });
  }
  const fd = openSync(
    dest,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
  chmodSync(dest, 0o600);
}

export function copyCredentials(
  sourceProfile: string | undefined,
  destProfile: string,
): void {
  if (!sourceProfile) {
    return;
  }
  const srcDir = getCredentialsDir(sourceProfile);
  const destDir = getCredentialsDir(destProfile);
  try {
    const data = readCredentialSource(join(srcDir, '.credentials.json'));
    if (data !== undefined) {
      writeCredentialDest(join(destDir, '.credentials.json'), data);
    }
  } catch {
    // skip if unreadable/unwritable
  }
  const claudeJsonSrc = join(srcDir, '.claude.json');
  if (existsSync(claudeJsonSrc)) {
    try {
      if (isSymlink(claudeJsonSrc)) {
        console.warn(
          chalk.yellow(`warning: not copying ${claudeJsonSrc}: is a symlink`),
        );
      } else {
        writeCredentialDest(
          join(destDir, '.claude.json'),
          sanitizeClaudeJson(claudeJsonSrc),
        );
      }
    } catch {
      // skip if unreadable
    }
  }
}

export function writeKeychainCredentials(
  token: string | undefined,
  destProfile: string,
): void {
  if (!token) {
    return;
  }
  const destDir = getCredentialsDir(destProfile);
  writeCredentialDest(join(destDir, '.credentials.json'), token);
  const hostClaudeJson = join(homedir(), '.claude.json');
  if (existsSync(hostClaudeJson)) {
    try {
      writeCredentialDest(
        join(destDir, '.claude.json'),
        sanitizeClaudeJson(hostClaudeJson),
      );
    } catch {
      // skip if unreadable
    }
  }
}

// The `{{profile_dir}}` placeholder (rather than an absolute path) keeps the
// profile valid after `profile export` to another machine or a rename.
function buildEmptyConfig(): ProfileConfigInput['config'] {
  return { path: '{{profile_dir}}/config', source: 'local' };
}

async function writeProfile(
  profileName: string,
  totalSteps: number,
  opts: {
    auth: ProfileConfigInput['auth'];
    config: ProfileConfigInput['config'];
    createConfigDir?: boolean;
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
  if (opts.config?.source === 'git') {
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
    opts.createConfigDir ? join(profileDir, 'config') : undefined,
  );

  console.log(chalk.green(`\n✓ Profile '${profileName}' created.`));
  console.log(chalk.dim(`  ${join(profileDir, 'profile.yml')}`));
  console.log(chalk.dim("\nRun 'ccpod run' to launch Claude Code.\n"));
  return true;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
