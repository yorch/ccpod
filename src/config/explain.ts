import { explainProjectEnvEntry } from '../auth/resolver.ts';
import type { ProfileConfig, ProjectConfig } from '../types/index.ts';
import { describeRefusedArgs, filterProjectClaudeArgs } from './claude-args.ts';
import {
  describeShared,
  SHARED_FILE,
  type SharedReport,
  sharedFields,
} from './shared.ts';

export function redactLiteral(_value: string): string {
  return '<redacted>';
}

export function redactServiceEnv<T extends Record<string, unknown>>(
  services: T,
): T {
  return Object.fromEntries(
    Object.entries(services).map(([name, service]) => {
      if (!service || typeof service !== 'object') {
        return [name, service];
      }
      const value = service as Record<string, unknown>;
      const env = value.env;
      return [
        name,
        {
          ...value,
          ...(env && typeof env === 'object'
            ? {
                env: Object.fromEntries(
                  Object.entries(env).map(([key, literal]) => [
                    key,
                    typeof literal === 'string'
                      ? redactLiteral(literal)
                      : literal,
                  ]),
                ),
              }
            : {}),
        },
      ];
    }),
  ) as T;
}

function explainClaudeArgsSource(
  profile: ProfileConfig,
  project: ProjectConfig | null,
): string {
  if (!project || profile.isolation) {
    return 'profile';
  }
  const args = project.claudeArgs ?? [];
  if (!profile.allowProjectClaudeArgs) {
    return filterProjectClaudeArgs(args).accepted.length > 0
      ? 'profile + permitted project flags'
      : 'profile';
  }
  if (project.merge === 'override') {
    return project.claudeArgs
      ? 'project (override)'
      : 'project (empty override)';
  }
  return project.claudeArgs ? 'profile + project' : 'profile';
}

/** `profile` is the effective one, with what `shared` added to it. */
export function explainConfig(
  profile: ProfileConfig,
  project: ProjectConfig | null,
  shared?: SharedReport,
) {
  const projectApplied = !profile.isolation && project !== null;
  const ignored: Array<{ path: string; reason: string }> = [];
  const errors: Array<{ path: string; reason: string }> = [];
  const services = Object.keys(project?.services ?? {});
  const unlisted = services.filter(
    (name) =>
      profile.network.policy === 'restricted' &&
      !profile.network.allow.includes(name),
  );
  if (profile.isolation && project) {
    ignored.push({
      path: '.ccpod.yml',
      reason: 'profile isolation disables project config',
    });
  } else if (project) {
    if (project.network && Object.keys(project.network).length) {
      ignored.push({
        path: 'project.network',
        reason: 'network policy is profile-owned',
      });
    }
    for (const key of ['resources', 'security'] as const) {
      if (project[key] !== undefined) {
        ignored.push({
          path: `project.${key}`,
          reason: `${key} is profile-owned`,
        });
      }
    }
    const refusedArgs = profile.allowProjectClaudeArgs
      ? []
      : filterProjectClaudeArgs(project.claudeArgs ?? []).refused;
    if (refusedArgs.length > 0) {
      ignored.push({
        path: `project.claudeArgs (${describeRefusedArgs(refusedArgs)})`,
        reason: 'profile allowProjectClaudeArgs is false',
      });
    }
    if (project.init?.length && !profile.allowProjectInit) {
      ignored.push({
        path: 'project.init',
        reason: 'profile allowProjectInit is false',
      });
    }
    if (
      project.services &&
      Object.keys(project.services).length &&
      !profile.allowProjectServices
    ) {
      ignored.push({
        path: 'project.services',
        reason: 'profile allowProjectServices is false',
      });
    }
    if (profile.allowProjectServices) {
      for (const name of unlisted) {
        ignored.push({
          path: `project.services.${name}`,
          reason: 'network is restricted and network.allow does not list it',
        });
      }
    }
    for (const [index, entry] of (project.env ?? []).entries()) {
      const decision = explainProjectEnvEntry(
        entry,
        profile.allowProjectEnvForward,
      );
      if (!decision.eligible) {
        const item = {
          path: `project.env[${index}] (${decision.name})`,
          reason: decision.reason,
        };
        if (decision.disposition === 'rejected') {
          errors.push(item);
        } else {
          ignored.push(item);
        }
      }
    }
  }

  const projectServicesApply =
    projectApplied &&
    profile.allowProjectServices &&
    services.length > unlisted.length;
  const sources = {
    allowProject: 'profile',
    auth: 'profile',
    autoDetectMcp:
      projectApplied && project?.ports?.autoDetectMcp !== undefined
        ? 'project'
        : 'profile',
    claudeArgs: explainClaudeArgsSource(profile, project),
    claudeMd: profile.isolation
      ? 'profile'
      : project?.config?.claudeMd === 'override'
        ? 'project CLAUDE.md (override) if there is one, else profile'
        : 'profile, and project CLAUDE.md (read by Claude itself)',
    env: 'profile entries, then eligible project entries (values never resolved)',
    git: 'profile',
    image: 'profile',
    init: !(projectApplied && profile.allowProjectInit)
      ? 'profile'
      : project?.merge === 'override'
        ? project.init?.length
          ? 'project (override)'
          : 'project (empty override)'
        : project?.init?.length
          ? 'profile + project'
          : 'profile',
    isolation: 'profile',
    network: 'profile (project values ignored)',
    permissions: 'profile',
    pluginIsolation: 'profile',
    plugins: 'profile',
    ports:
      projectApplied && project?.ports?.list?.length
        ? 'profile + loopback-only project ports'
        : 'profile',
    profile: 'selected profile directory',
    resources: 'profile (project values ignored)',
    security: 'profile (project values ignored)',
    services: projectServicesApply
      ? project?.merge === 'override'
        ? 'project (override)'
        : 'profile + permitted project services'
      : 'profile',
    ssh: 'profile',
    state: 'profile',
    stateIsolation: 'profile',
  };
  for (const field of sharedFields(shared)) {
    sources[field] =
      field === 'permissions'
        ? SHARED_FILE
        : sources[field].replace(/^profile/, `profile + ${SHARED_FILE}`);
  }
  if (!shared) {
    return { errors, ignored, sources };
  }
  for (const message of shared.unknownKeys) {
    ignored.push({ path: SHARED_FILE, reason: message });
  }
  for (const { path, reason } of shared.ignored) {
    ignored.push({ path: `${SHARED_FILE}: ${path}`, reason });
  }
  return {
    errors,
    ignored,
    shared: { adds: describeShared(shared), file: shared.path },
    sources,
  };
}
