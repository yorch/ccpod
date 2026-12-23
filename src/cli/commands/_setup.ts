import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import chalk from 'chalk';
import { readHostOAuthCredentials } from '../../auth/keychain.ts';
import {
  dropOutrankingAuthEnv,
  resolveAuth,
  resolveEnvForwarding,
  warnOutrankingSettings,
  withholdApiKey,
} from '../../auth/resolver.ts';
import { planClaudeMd } from '../../config/claude-md.ts';
import {
  getConfigSourceDir,
  loadProfileConfig,
  loadProjectConfig,
} from '../../config/loader.ts';
import { mergeConfigs, mergeSettings } from '../../config/merger.ts';
import { expandPermissionsPreset } from '../../config/permissions.ts';
import { readConfigFile, readProfileSettings } from '../../config/settings.ts';
import {
  describeShared,
  unlistedServices,
  withSharedConfig,
} from '../../config/shared.ts';
import { writeMergedConfig } from '../../config/writer.ts';
import { OFFICIAL_IMAGE } from '../../constants.ts';
import { computeProjectHash } from '../../container/builder.ts';
import { resolveGitIdentityEnv } from '../../container/git-config.ts';
import { resolveGitMount } from '../../container/git-mount.ts';
import {
  sidecarNetworkName,
  startSidecars,
  validateServiceDependencies,
} from '../../container/sidecars.ts';
import { computeLocalImageTag } from '../../image/hash.ts';
import {
  ensureHostnameFilterSupport,
  ensureImage,
  ensureLocalImage,
  supportsPrivateCredentials,
  supportsProxySave,
  warnOutdatedImage,
} from '../../image/manager.ts';
import { runWizard } from '../../init/wizard.ts';
import { extractHttpMcpPorts, parseMcpJson } from '../../mcp/parser.ts';
import { claimPluginsNotice } from '../../plugins/profile-volumes.ts';
import { syncGitConfig } from '../../profile/git-sync.ts';
import {
  getCredentialsDir,
  getProfileDir,
  profileExists,
  resolveProfileDockerfile,
} from '../../profile/manager.ts';
import { recordProject } from '../../profile/project-logins.ts';
import {
  claimStateNotice,
  sharesStateByDefault,
} from '../../profile/state-isolation.ts';
import type { ResolvedConfig } from '../../types/index.ts';
import { ensureProjectProfileTrusted } from '../project-trust.ts';
import { validateProfileArg } from '../validate.ts';
import { assertViaProxyWorks } from '../via-proxy.ts';

interface ContainerSetupArgs {
  /** Warn instead of failing when the profile's token is unusable. */
  allowMissingAuth?: boolean;
  claudeArgs?: string[];
  envArgs?: string[];
  noState?: boolean;
  profile?: string;
  rebuild?: boolean;
  requireAuth?: boolean;
}

interface ContainerSetupResult {
  config: ResolvedConfig;
  networkName: string | undefined;
}

export async function setupContainer(
  args: ContainerSetupArgs,
  cwd: string,
): Promise<ContainerSetupResult> {
  validateProfileArg(args.profile);
  const projectConfig = loadProjectConfig(cwd);
  const explicitProfile = args.profile ?? projectConfig?.profile;
  const profileName = explicitProfile ?? 'default';

  if (!profileExists(profileName)) {
    if (!explicitProfile) {
      if (!process.stdin.isTTY || args.requireAuth) {
        throw new Error(
          "No default profile found. Run 'ccpod init' interactively first.",
        );
      }
      console.log(
        chalk.dim('No default profile found. Starting setup wizard...\n'),
      );
      await runWizard('default');
    } else {
      throw new Error(
        `Profile '${profileName}' not found. Run 'ccpod init --profile ${profileName}'.`,
      );
    }
  }

  // The project (untrusted) picked this profile rather than the user via
  // --profile: require remembered approval before honoring it.
  if (!args.profile && projectConfig?.profile && profileName !== 'default') {
    await ensureProjectProfileTrusted(cwd, profileName);
  }

  const profileDir = getProfileDir(profileName);
  const localProfile = loadProfileConfig(profileDir);
  const { ref, repo, source, sync } = localProfile.config;
  if (source === 'git' && repo) {
    await syncGitConfig(profileDir, repo, ref ?? 'main', sync ?? 'daily');
  }
  // Only now: the sync may have changed the file.
  const { profile, shared } = withSharedConfig(localProfile, profileDir, {
    brief: true,
  });
  if (shared) {
    console.log(
      chalk.dim(
        `Shared config (${shared.path}) adds: ${describeShared(shared)}`,
      ),
    );
  }

  const stateOverride = args.noState ? ('ephemeral' as const) : undefined;
  const partial = mergeConfigs(profile, projectConfig, {
    state: stateOverride,
  });
  validateServiceDependencies(
    partial.services,
    unlistedServices(profile, projectConfig, shared),
  );
  const restricted = partial.network.policy === 'restricted';
  if (
    (restricted || profile.security?.privileges !== 'docker') &&
    partial.init.some((command) => /\bsudo\b/.test(command))
  ) {
    console.warn(
      `Warning: an init command uses sudo, which only works with 'security.privileges: docker' and 'network.policy: full' in ${join(profileDir, 'profile.yml')}.`,
    );
  }
  if (
    process.stderr.isTTY &&
    partial.state === 'persistent' &&
    sharesStateByDefault(profileName, profile) &&
    claimStateNotice(profileName)
  ) {
    console.error(
      chalk.yellow(
        `Note: profile '${profileName}' shares one conversation history between all its projects. To keep them apart, run 'ccpod state isolate'${args.profile ? ` --profile ${profileName}` : ''}; to keep it shared, do nothing. For a marketplace you added yourself, put 'claude plugin marketplace add <source>' under 'init:'. (Shown once.)`,
      ),
    );
  }

  const mcpJson =
    partial.autoDetectMcp && !profile.isolation ? parseMcpJson(cwd) : null;
  // .mcp.json comes from the (untrusted) project checkout, so its auto-detected
  // ports are pinned to loopback — same treatment as project .ccpod.yml ports.
  const mcpPorts = mcpJson
    ? extractHttpMcpPorts(mcpJson).map((port) => ({
        container: port,
        host: port,
        hostIp: '127.0.0.1',
      }))
    : [];

  let authEnv: Record<string, string> = {};
  try {
    authEnv = resolveAuth(profile.auth);
  } catch (err) {
    if (!args.allowMissingAuth) {
      throw err;
    }
    // With viaProxy, withAuthProxy says the same if the key is needed at all.
    if (!profile.auth.viaProxy) {
      console.warn(`Warning: ${err instanceof Error ? err.message : err}`);
    }
  }

  if (args.requireAuth) {
    await assertHeadlessAuth(profile.auth, profileName, authEnv);
  }

  const env = {
    ...withholdApiKey(
      profile.auth,
      dropOutrankingAuthEnv(
        profile.auth,
        resolveEnvForwarding(
          profile.env,
          profile.isolation ? [] : (projectConfig?.env ?? []),
          args.envArgs ?? [],
          profile.allowProjectEnvForward,
        ),
      ),
    ),
    ...authEnv,
  };

  const configSourceDir = getConfigSourceDir(profile, profileDir);
  if (!existsSync(configSourceDir)) {
    console.warn(
      `Warning: profile config directory ${configSourceDir} does not exist; running without the profile's CLAUDE.md, settings.json and skills.`,
    );
  }

  const claudeMd = planClaudeMd({
    claudeArgs: partial.claudeArgs,
    isolation: profile.isolation,
    mode: projectConfig?.config?.claudeMd,
    profileMd: readConfigFile(profile, configSourceDir, 'CLAUDE.md'),
    projectDir: cwd,
  });

  // The project's .claude/ is not merged in: Claude reads it from /workspace
  // itself. Copying it to user level would apply its env, hooks and permissions
  // before Claude has asked whether to trust the folder.
  const mergedSettings = mergeSettings(
    expandPermissionsPreset(profile.permissions),
    readProfileSettings(profile, configSourceDir),
  );
  warnOutrankingSettings(profile.auth, mergedSettings);
  // Before anything is started: withAuthProxy comes much later.
  assertViaProxyWorks(profile.auth, {
    configSourceDir,
    env,
    projectDir: cwd,
    services: partial.services,
    settings: mergedSettings,
  });
  const mergedConfigDir = writeMergedConfig(
    configSourceDir,
    claudeMd.userLevel,
    mergedSettings,
    partial.init,
  );

  console.log(chalk.dim('Checking image...'));
  const image = await resolveImage(partial, profileName, args.rebuild ?? false);
  if (partial.network.filter === 'hostname') {
    await ensureHostnameFilterSupport(image);
  }
  // Proxy mode mounts no logins.
  const privateCredentials = profile.auth.viaProxy
    ? await supportsProxySave(image)
    : profile.auth.type !== 'proxy' &&
      (await supportsPrivateCredentials(image));
  // One warning about the same image is enough.
  if (image === OFFICIAL_IMAGE && profile.auth.type === 'proxy') {
    await warnOutdatedImage(image);
  }
  if (restricted) {
    console.log(
      chalk.dim(
        `Network: only the hosts in network.allow are reachable (${join(profileDir, 'profile.yml')}).`,
      ),
    );
  }
  // Only now, as Docker is known to answer.
  if (
    process.stderr.isTTY &&
    (await claimPluginsNotice(profileName, profile))
  ) {
    console.error(
      chalk.yellow(
        `Note: each project now has its own installed plugins. Those under 'plugins:' in profile '${profileName}' are installed again by themselves; add the ones you installed by hand there, or install them again in the projects that need them. (Shown once.)`,
      ),
    );
  }

  const gitMount = resolveGitMount(
    cwd,
    profile.git.worktree ?? !profile.isolation,
  );
  const gitIdentity = profile.git.identity ? resolveGitIdentityEnv(cwd) : [];

  const config: ResolvedConfig = {
    ...partial,
    claudeArgs: [
      // Claude reads /workspace/.claude and /workspace/CLAUDE.md by itself.
      ...(profile.isolation ? ['--setting-sources', 'user'] : []),
      ...partial.claudeArgs,
      ...(args.claudeArgs ?? []),
    ],
    env,
    git: {
      binds: gitMount?.binds ?? [],
      env: [...(gitMount?.env ?? []), ...gitIdentity],
    },
    image,
    mergedConfigDir,
    ports: dedupePorts([...partial.ports, ...mcpPorts]),
    privateCredentials,
  };

  recordProject(profileName, cwd);
  const hash = computeProjectHash(cwd);
  let networkName: string | undefined;

  if (Object.keys(config.services).length > 0) {
    networkName = sidecarNetworkName(profileName, hash);
    console.log(chalk.bold('Starting sidecars...'));
  }
  // Without services too: some that may not run (any more) can still be up.
  await startSidecars(
    config.services,
    sidecarNetworkName(profileName, hash),
    profileName,
    hash,
    {
      // Merging keeps the objects, so these are the ones nobody replaced.
      own: Object.keys(config.services).filter(
        (name) => config.services[name] === localProfile.services[name],
      ),
      restricted,
    },
  );

  return { config, networkName };
}

// Headless runs have no interactive prompt to recover from missing auth, so
// fail early with an actionable message instead of mid-run.
async function assertHeadlessAuth(
  auth: ResolvedConfig['auth'],
  profileName: string,
  authEnv: Record<string, string>,
): Promise<void> {
  if (
    auth.type === 'api-key' &&
    !auth.viaProxy && // resolveAuth has checked it
    Object.keys(authEnv).length === 0
  ) {
    throw new Error(
      `Headless mode requires auth. Set ${auth.keyEnv ?? 'ANTHROPIC_API_KEY'} or configure keyFile.`,
    );
  }
  if (auth.type === 'oauth') {
    // The entrypoint copies ~/.claude/.credentials.json out of the credentials
    // bind mount at startup.
    const credPath = join(getCredentialsDir(profileName), '.credentials.json');
    if (!existsSync(credPath)) {
      throw new Error(
        `Headless mode with auth.type=oauth requires a prior interactive login. Run 'ccpod run' once to sign in, then re-run headlessly.`,
      );
    }
  }
  if (auth.type === 'proxy' && !readHostOAuthCredentials()) {
    // Proxy mode reads OAuth credentials from the host Keychain/file at start.
    throw new Error(
      `Headless mode with auth.type=proxy requires host OAuth credentials. Run 'claude /login' on the host first.`,
    );
  }
}

// Returns the image reference to run: the configured image, or a locally
// built tag when the profile points at a Dockerfile.
export async function resolveImage(
  partial: Pick<ResolvedConfig, 'image' | 'dockerfile'>,
  profileName: string,
  rebuild: boolean,
): Promise<string> {
  if (partial.image !== 'build') {
    await ensureImage(partial.image, rebuild);
    return partial.image;
  }
  const dockerfileAbs = resolveProfileDockerfile(
    partial.dockerfile ?? 'Dockerfile',
    profileName,
  );
  const contextDir = dirname(dockerfileAbs);
  const tag = computeLocalImageTag(profileName, dockerfileAbs, contextDir);
  await ensureLocalImage(tag, dockerfileAbs, contextDir, rebuild);
  return tag;
}

// The profile's own choice comes first in the list and wins: Docker cannot
// publish one host port twice.
function dedupePorts(ports: ResolvedConfig['ports']): ResolvedConfig['ports'] {
  const byHost = new Map<number, ResolvedConfig['ports'][number]>();
  for (const port of ports) {
    const taken = byHost.get(port.host);
    if (!taken) {
      byHost.set(port.host, port);
    } else if (taken.container !== port.container) {
      console.warn(
        `Warning: host port ${port.host} is already mapped to container port ${taken.container}; ignoring the mapping to ${port.container}.`,
      );
    }
  }
  return [...byHost.values()];
}
