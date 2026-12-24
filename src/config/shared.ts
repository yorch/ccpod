import { join } from 'node:path';
import type { ProfileConfig, ProjectConfig } from '../types/index.ts';
import { printableLine } from '../util/printable.ts';
import { describeRefusedArgs, filterProjectClaudeArgs } from './claude-args.ts';
import { getConfigSourceDir } from './loader.ts';
import {
  assertDistinctServiceNames,
  sanitizeServices,
  unlistedProjectServices,
} from './merger.ts';
import { parseSharedFile } from './parse.ts';
import { readProjectFileIfExists } from './project-files.ts';
import type { SharedConfig } from './schema.ts';

/** In the root of the profile's config source, next to settings.json. */
export const SHARED_FILE = 'ccpod-shared.yml';

const FIELDS = [
  'plugins',
  'services',
  'init',
  'claudeArgs',
  'permissions',
] as const;

export interface SharedReport {
  /** What the file contributes, after everything it may not do is removed. */
  added: Required<Omit<SharedConfig, 'permissions'>> &
    Pick<SharedConfig, 'permissions'>;
  /** Kept out by this machine's profile, or not allowed in a shared file. */
  ignored: { path: string; reason: string; warn: boolean }[];
  path: string;
  unknownKeys: string[];
  /** Services that only `network.allow` keeps from starting. */
  unlisted: string[];
}

/**
 * Adds what the team's shared file sets to the profile. The local profile.yml
 * wins: its services and permissions stay, and its list entries come last.
 *
 * Who can push to the config repo already runs code in the container, through
 * the hooks in settings.json. The file must not give them more than that: not
 * the host, not a host variable, not a way around `network: restricted`.
 */
export function applySharedConfig(
  profile: ProfileConfig,
  profileDir: string,
): { profile: ProfileConfig; shared?: SharedReport } {
  if (!profile.config.shared) {
    return { profile };
  }
  const sourceDir = getConfigSourceDir(profile, profileDir);
  const path = join(sourceDir, SHARED_FILE);
  const text = readProjectFileIfExists(sourceDir, path);
  if (text === null) {
    return { profile };
  }
  try {
    return applyText(profile, path, text);
  } catch (err) {
    throw new Error(
      `${err instanceof Error ? err.message : err}\nTo go on without this file, set 'shared: false' under 'config:' in profile.yml.`,
    );
  }
}

function applyText(
  profile: ProfileConfig,
  path: string,
  text: string,
): { profile: ProfileConfig; shared: SharedReport } {
  const { config: file, unknownKeys } = parseSharedFile(path, text);
  const ignored: SharedReport['ignored'] = [];
  const restricted = profile.network.policy === 'restricted';

  // Both run before the entrypoint closes the network, with the project and the
  // login in reach. A plugin install counts too: git runs in it, with the `env`
  // of the synced settings.json (GIT_SSH_COMMAND).
  const beforeFilter = <T>(field: 'init' | 'plugins', list: T[] = []): T[] => {
    if (list.length === 0 || !restricted || profile.config.allowSharedSetup) {
      return list;
    }
    ignored.push({
      path: field,
      reason: `would run before the restricted network is in place; copy what you need to profile.yml, or set 'allowSharedSetup: true' under 'config:' there`,
      warn: true,
    });
    return [];
  };
  const init = beforeFilter('init', file.init);
  const plugins = beforeFilter('plugins', file.plugins);

  assertDistinctServiceNames('Shared', file.services ?? {}, profile.services);
  const services: ProfileConfig['services'] = {};
  const unlisted: string[] = [];
  const declared = sanitizeServices(file.services ?? {}, 'Shared');
  for (const [name, service] of Object.entries(declared)) {
    if (name.includes('.')) {
      throw new Error(
        `Shared service '${name}' has a name that could be an internet host. Use a name without dots.`,
      );
    }
    if (Object.hasOwn(profile.services, name)) {
      ignored.push({
        path: `services.${name}`,
        reason: 'profile.yml has a service of that name',
        warn: false,
      });
    } else if (restricted && !profile.network.allow.includes(name)) {
      // Like a project's, see dropUnlistedServices.
      unlisted.push(name);
      ignored.push({
        path: `services.${name}`,
        reason: `sidecars have an unrestricted network; to start it, add '${name}' to network.allow in profile.yml`,
        warn: true,
      });
    } else {
      services[name] = {
        ...service,
        // Like Compose, so that it cannot mount the data of other containers.
        volumes: (service.volumes ?? []).map(
          (volume) => `ccpod-shared-${profile.name}.${volume}`,
        ),
      };
    }
  }

  const args = filterProjectClaudeArgs(file.claudeArgs ?? []);
  if (args.refused.length > 0) {
    ignored.push({
      path: `claudeArgs (${describeRefusedArgs(args.refused)})`,
      reason:
        'only --model, --effort, --fallback-model and --verbose can be shared; use settings.json, or profile.yml',
      warn: true,
    });
  }

  if (file.permissions && profile.permissions) {
    ignored.push({
      path: 'permissions',
      reason: 'profile.yml sets it',
      warn: false,
    });
  }
  const permissions = profile.permissions ? undefined : file.permissions;

  return {
    profile: {
      ...profile,
      // Claude uses the last value of a flag that is given twice.
      claudeArgs: [...args.accepted, ...profile.claudeArgs],
      init: [...init, ...profile.init],
      permissions: profile.permissions ?? permissions,
      plugins: [...new Set([...plugins, ...profile.plugins])],
      services: { ...services, ...profile.services },
    },
    shared: {
      added: {
        claudeArgs: args.accepted,
        init,
        permissions,
        plugins,
        services,
      },
      ignored,
      path,
      unknownKeys: unknownKeys.map(printableLine),
      unlisted,
    },
  };
}

/** `applySharedConfig`, with a warning for everything the file cannot do.
 * `brief`: one line without the reasons, for commands that run every day. */
export function withSharedConfig(
  profile: ProfileConfig,
  profileDir: string,
  { brief = false } = {},
): { profile: ProfileConfig; shared?: SharedReport } {
  const result = applySharedConfig(profile, profileDir);
  const { shared } = result;
  const warnings = brief
    ? briefWarning(profile, shared)
    : sharedWarnings(shared);
  for (const warning of warnings) {
    console.warn(`Warning: ${shared?.path}: ${warning}.`);
  }
  return result;
}

function briefWarning(
  { name }: ProfileConfig,
  shared: SharedReport | undefined,
): string[] {
  const items = [
    // Only the key of "unknown key 'x' (did you mean 'y'?)".
    ...(shared?.unknownKeys ?? []).map((m) => m.match(/'[^']*'/)?.[0] ?? m),
    ...(shared?.ignored ?? []).filter((i) => i.warn).map((i) => i.path),
  ];
  return items.length === 0
    ? []
    : [
        `ignoring ${items.join(', ')}. For the reasons, run 'ccpod config show --explain --profile ${name}'`,
      ];
}

/** Services of the shared file or the project that `network.allow` lacks. */
export function unlistedServices(
  profile: ProfileConfig,
  project: ProjectConfig | null,
  shared: SharedReport | undefined,
): string[] {
  return [
    ...(shared?.unlisted ?? []),
    ...unlistedProjectServices(profile, project),
  ];
}

export function sharedWarnings(shared: SharedReport | undefined): string[] {
  return [
    ...(shared?.unknownKeys ?? []).map((message) => `ignoring ${message}`),
    ...(shared?.ignored ?? [])
      .filter((item) => item.warn)
      .map((item) => `ignoring ${item.path}: ${item.reason}`),
  ];
}

/** Fields of the profile that got something from the shared file. */
export function sharedFields(
  shared: SharedReport | undefined,
): (typeof FIELDS)[number][] {
  return FIELDS.filter((field) => {
    const value = shared?.added[field];
    return typeof value === 'object'
      ? Object.keys(value).length > 0
      : value !== undefined;
  });
}

/** One line for the user: "plugins a, b; sidecar db (postgres:17)". */
export function describeShared(shared: SharedReport): string {
  const { claudeArgs, init, permissions, plugins, services } = shared.added;
  const text: Record<(typeof FIELDS)[number], string> = {
    claudeArgs: `claude ${claudeArgs.join(' ')}`,
    init: `${init.length} init command(s)`,
    permissions: `permissions ${permissions}`,
    plugins: `plugins ${plugins.join(', ')}`,
    services: `sidecars ${Object.entries(services)
      .map(([name, service]) => `${name} (${service.image})`)
      .join(', ')}`,
  };
  return (
    printableLine(
      sharedFields(shared)
        .map((field) => text[field])
        .join('; '),
    ) || 'nothing'
  );
}
