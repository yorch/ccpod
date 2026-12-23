import deepmerge from 'deepmerge';
import type {
  ProfileConfig,
  ProjectConfig,
  ResolvedConfig,
  ServiceConfig,
} from '../types/index.ts';
import { describeRefusedArgs, filterProjectClaudeArgs } from './claude-args.ts';

const HEX_GROUP_RE = /^[0-9a-fA-F]{1,4}$/;
const ZERO_GROUP_RE = /^0+$/;
const ALLOWED_IPV4_HOSTS = new Set(['127.0.0.1']);
const ALLOWED_HOSTS_MSG = '127.0.0.1 / ::1';

// Parse an IPv6 string into its 8 hexadecimal groups, expanding any `::`
// shorthand. Returns null if the input is not a syntactically valid IPv6
// address (too many groups, multiple `::`, non-hex characters, etc.).
function parseIpv6Groups(ip: string): string[] | null {
  if (!ip.includes(':')) {
    return null;
  }
  const halves = ip.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1) {
    if (head.length !== 8) {
      return null;
    }
  } else if (head.length + tail.length > 7) {
    // `::` must collapse at least one zero group, so the explicit parts can
    // total at most 7.
    return null;
  }
  if (![...head, ...tail].every((g) => HEX_GROUP_RE.test(g))) {
    return null;
  }
  const fillCount = 8 - head.length - tail.length;
  const middle = halves.length === 2 ? new Array(fillCount).fill('0') : [];
  return [...head, ...middle, ...tail];
}

type Ipv6Kind = 'wildcard' | 'loopback' | 'other' | 'invalid';

function classifyIpv6(ip: string): Ipv6Kind {
  const groups = parseIpv6Groups(ip);
  if (groups === null) {
    return 'invalid';
  }
  if (groups.every((g) => ZERO_GROUP_RE.test(g))) {
    return 'wildcard';
  }
  if (
    groups.slice(0, -1).every((g) => ZERO_GROUP_RE.test(g)) &&
    /^0*1$/.test(groups[7] ?? '')
  ) {
    return 'loopback';
  }
  return 'other';
}

/** For services that this machine's user has not written: a project's, a team's. */
export function sanitizeServices<T extends ServiceConfig>(
  services: Record<string, T>,
  owner: 'Project' | 'Shared',
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [name, svc] of Object.entries(services)) {
    const volumes = (svc.volumes ?? []).map((v) => {
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*:/.test(v)) {
        throw new Error(
          `${owner} service '${name}' volume '${v}' is not a named volume. ` +
            (owner === 'Project'
              ? 'Host-path mounts from project config require profile-level ' +
                'allowProjectHostMounts: true.'
              : 'Only a service in profile.yml can mount host paths.'),
        );
      }
      if (/^ccpod-/i.test(v)) {
        throw new Error(
          `${owner} service '${name}' volume '${v}' uses the reserved 'ccpod-' ` +
            'name prefix (it could mount ccpod-managed volumes such as plugin installs). ' +
            'Rename the volume.',
        );
      }
      return v;
    });
    const ports = (svc.ports ?? []).map((p) =>
      sanitizePort(`${owner} service '${name}'`, p),
    );
    out[name] = { ...svc, ports, volumes };
  }
  return out;
}

function warnReplacedServices(
  profileServices: Record<string, ServiceConfig>,
  projectServices: Record<string, ServiceConfig>,
): void {
  for (const [name, project] of Object.entries(projectServices)) {
    if (!Object.hasOwn(profileServices, name)) {
      continue;
    }
    const { env = {}, ...rest } = profileServices[name] as ServiceConfig;
    const lost = [
      ...Object.keys(env)
        .filter((key) => !Object.hasOwn(project.env ?? {}, key))
        .map((key) => `env.${key}`),
      ...(['volumes', 'ports', 'dependsOn'] as const).filter(
        (key) => rest[key]?.length && !project[key]?.length,
      ),
      ...(rest.ready && !project.ready ? ['ready'] : []),
    ];
    if (lost.length > 0) {
      console.warn(
        `Warning: project service '${name}' replaces the profile's service of that name, without its ${lost.join(', ')}. Repeat what it needs in .ccpod.yml.`,
      );
    }
  }
}

// A sidecar has a network of its own, without the restrictions, so a project
// must not get one by declaring it. Blocking the way to it is not enough: it
// could connect to the Claude container, which answers. So it does not start,
// unless the profile lists its name.
function dropUnlistedServices(
  profile: ProfileConfig,
  projectServices: Record<string, ServiceConfig>,
  strategy: ProjectConfig['merge'],
): Record<string, ServiceConfig> {
  if (profile.network.policy !== 'restricted') {
    return projectServices;
  }
  for (const name of Object.keys(projectServices)) {
    // `pypi.org` would be on the list, but mean the internet host.
    if (name.includes('.')) {
      throw new Error(
        `Project service '${name}' has a name that could be an internet host. The profile restricts the network, so use a name without dots.`,
      );
    }
  }
  const unlisted = unlistedProjectServices(profile, {
    services: projectServices,
  });
  const listed = Object.fromEntries(
    Object.entries(projectServices).filter(
      ([name]) => !unlisted.includes(name),
    ),
  );
  const keepsProfiles =
    strategy !== 'override' || Object.keys(listed).length === 0;
  for (const name of unlisted) {
    console.warn(
      `Warning: the profile restricts the network, so the project's service '${name}' is not started: sidecars have unrestricted network access. ` +
        (keepsProfiles && Object.hasOwn(profile.services, name)
          ? "The profile's own service of that name is used instead. "
          : '') +
        `To allow the project's, add '${name}' to network.allow in the profile.`,
    );
  }
  return listed;
}

/** Services of the project that only `network.allow` keeps from starting. */
export function unlistedProjectServices(
  profile: ProfileConfig,
  project: Pick<ProjectConfig, 'services'> | null,
): string[] {
  return profile.network.policy === 'restricted' &&
    profile.allowProjectServices &&
    !profile.isolation
    ? Object.keys(project?.services ?? {}).filter(
        (name) => !profile.network.allow.includes(name),
      )
    : [];
}

/**
 * Docker's DNS ignores case, so `DB` would also answer for `db`. `services` are
 * the ones that `owner` declares, `others` those they are combined with.
 */
export function assertDistinctServiceNames(
  owner: 'Profile' | 'Project' | 'Shared',
  services: Record<string, unknown>,
  others: Record<string, unknown> = {},
): void {
  const seen = new Map(
    Object.keys(others).map((name) => [name.toLowerCase(), name]),
  );
  for (const name of Object.keys(services)) {
    const other = seen.get(name.toLowerCase());
    if (other !== undefined && other !== name) {
      throw new Error(
        `${owner} service '${name}' differs from the service '${other}' only in upper and lower case, which Docker's DNS ignores. Rename one of them, or use exactly the same name.`,
      );
    }
    seen.set(name.toLowerCase(), name);
  }
}

// For the profile's own services the profile owner has declared both.
function withServiceAccess(
  network: ProfileConfig['network'],
  services: Record<string, ServiceConfig>,
): ProfileConfig['network'] {
  return network.policy === 'restricted'
    ? {
        ...network,
        allow: [...new Set([...network.allow, ...Object.keys(services)])],
      }
    : network;
}

function portError(service: string, spec: string, detail: string): Error {
  return new Error(
    `${service} port '${spec}' ${detail}; ` +
      `its ports may only bind ${ALLOWED_HOSTS_MSG}.`,
  );
}

function sanitizePort(service: string, spec: string): string {
  // Bracketed IPv6 host: [ip]:host:container. Match this first because its
  // colons would otherwise fool a naive split-by-colon.
  const bracketed = spec.match(/^\[([^\]]+)\]:(.+)$/);
  if (bracketed) {
    const ip = bracketed[1] ?? '';
    switch (classifyIpv6(ip)) {
      case 'loopback':
        return spec;
      case 'wildcard':
        throw portError(service, spec, 'binds to all IPv6 interfaces');
      default:
        throw portError(service, spec, `binds to ${ip}`);
    }
  }
  const parts = spec.split(':');
  if (parts.length === 1) {
    throw portError(service, spec, 'would publish on all interfaces');
  }
  if (parts.length > 3) {
    throw portError(service, spec, 'is not a valid port mapping');
  }
  // Each side is `N` or `N-M`; the container side may carry /tcp|/udp|/sctp.
  const inRange = (n: string) => Number(n) >= 1 && Number(n) <= 65535;
  const isPortRange = (n: string | undefined, allowProto: boolean) => {
    const m = (n ?? '').match(
      allowProto
        ? /^(\d+)(?:-(\d+))?(?:\/(?:tcp|udp|sctp))?$/
        : /^(\d+)(?:-(\d+))?$/,
    );
    if (!m) {
      return false;
    }
    const lo = m[1] as string;
    const hi = m[2];
    return inRange(lo) && (hi === undefined || (inRange(hi) && +hi >= +lo));
  };
  const hostIdx = parts.length - 2;
  if (
    !(
      isPortRange(parts[hostIdx], false) &&
      isPortRange(parts[hostIdx + 1], true)
    )
  ) {
    throw portError(service, spec, 'has a non-numeric or out-of-range port');
  }
  if (parts.length === 3) {
    const ip = parts[0] ?? '';
    if (!ALLOWED_IPV4_HOSTS.has(ip)) {
      throw portError(service, spec, `binds to ${ip || '0.0.0.0'}`);
    }
    return spec;
  }
  return `127.0.0.1:${spec}`;
}

// Project claudeArgs can lift every other restriction (--settings, --mcp-config,
// --dangerously-skip-permissions, ...), so only harmless flags apply without
// allowProjectClaudeArgs. Without it the profile's own args always stay, also
// under `merge: override`: they may be what restricts claude.
function mergeClaudeArgs(
  profile: ProfileConfig,
  project: ProjectConfig | null,
): string[] {
  const args = project?.claudeArgs ?? [];
  if (profile.allowProjectClaudeArgs) {
    return project?.merge === 'override'
      ? args
      : [...profile.claudeArgs, ...args];
  }
  const { accepted, refused } = filterProjectClaudeArgs(args);
  if (refused.length > 0) {
    console.warn(
      `Warning: project .ccpod.yml passes claudeArgs that are not allowed (${describeRefusedArgs(refused)}) — ignoring them. ` +
        'If you trust the project, set allowProjectClaudeArgs: true in the profile.',
    );
  }
  return [...profile.claudeArgs, ...accepted];
}

export function mergeConfigs(
  profile: ProfileConfig,
  project: ProjectConfig | null,
  overrides: { state?: 'ephemeral' | 'persistent' } = {},
): Omit<ResolvedConfig, 'mergedConfigDir'> {
  // Fields that always come from the profile alone, whatever the project says.
  const base = {
    auth: profile.auth,
    dockerfile: profile.image.dockerfile,
    env: {},
    image: profile.image.dockerfile ? 'build' : profile.image.use,
    pluginIsolation: profile.pluginIsolation,
    plugins: profile.plugins,
    profileName: profile.name,
    resources: profile.resources,
    security: profile.security,
    ssh: profile.ssh,
    state: overrides.state ?? profile.state,
    stateIsolation: profile.stateIsolation,
  };

  assertDistinctServiceNames('Profile', profile.services);
  if (profile.isolation) {
    return {
      ...base,
      autoDetectMcp: profile.ports.autoDetectMcp,
      claudeArgs: profile.claudeArgs,
      init: profile.init,
      network: withServiceAccess(profile.network, profile.services),
      ports: parsePorts(profile.ports.list ?? []),
      services: profile.services,
    };
  }

  const strategy = project?.merge ?? 'deep';

  // network is a profile-owned sandbox control: the policy and allow-list come
  // from the profile only, regardless of merge strategy. Honoring project
  // .ccpod.yml here would let an untrusted repo downgrade `restricted` to
  // `full` or widen the allow-list — the same trust class as init/host mounts.
  if (project?.network && Object.keys(project.network).length > 0) {
    console.warn(
      'Warning: project .ccpod.yml declares network settings, but network ' +
        'policy is controlled by the profile only — ignoring them.',
    );
  }

  // What confines the container is not for the project in it to change.
  for (const key of ['resources', 'security'] as const) {
    if (project?.[key] !== undefined) {
      console.warn(
        `Warning: project .ccpod.yml declares ${key}, which only the profile controls — ignoring it.`,
      );
    }
  }

  const autoDetectMcp =
    project?.ports?.autoDetectMcp ?? profile.ports.autoDetectMcp;
  // Profile ports keep Docker's default bind (0.0.0.0 — the profile owner's
  // choice); project ports are pinned to loopback, matching sidecar ports.
  const ports = [
    ...parsePorts(profile.ports.list ?? []),
    ...parsePorts(project?.ports?.list ?? [], '127.0.0.1'),
  ];

  // Project-declared sidecar services are untrusted by default: a cloned repo
  // could start arbitrary container images on the same bridge network as the
  // credential-bearing main container. The profile must opt in with
  // allowProjectServices: true. When opted out, project services are ignored
  // with a warning (matching the allowProjectInit / allowProjectHostMounts
  // pattern). When opted in, volumes and ports are still sanitized unless
  // allowProjectHostMounts is also set.
  let projectServices: Record<string, ServiceConfig> = {};
  if (project?.services && Object.keys(project.services).length > 0) {
    if (!profile.allowProjectServices) {
      console.warn(
        'Warning: project .ccpod.yml declares services, but the active ' +
          'profile does not set allowProjectServices: true — ignoring them.',
      );
    } else {
      assertDistinctServiceNames('Project', project.services, profile.services);
      projectServices = profile.allowProjectHostMounts
        ? (project.services ?? {})
        : sanitizeServices(project.services ?? {}, 'Project');
      projectServices = dropUnlistedServices(
        profile,
        projectServices,
        strategy,
      );
    }
  }
  if (strategy === 'deep') {
    warnReplacedServices(profile.services, projectServices);
  }
  // A project service replaces the profile's of that name as a whole. Merging
  // fields would let a project run its own code (another image, a BASH_ENV, a
  // volume over the entrypoint's scripts) with the secrets and host mounts the
  // profile gave that service.
  // Use the gated projectServices for the override decision too: if
  // allowProjectServices is false, projectServices is {} and the override
  // should NOT discard profile-declared services (only an explicit project
  // opt-in should replace them).
  const services =
    strategy === 'override' && Object.keys(projectServices).length > 0
      ? projectServices
      : { ...profile.services, ...projectServices };

  const claudeArgs = mergeClaudeArgs(profile, project);

  const projectInit = profile.allowProjectInit ? (project?.init ?? []) : [];
  if (!profile.allowProjectInit && project?.init && project.init.length > 0) {
    console.warn(
      'Warning: project .ccpod.yml declares init commands, but the active ' +
        'profile does not set allowProjectInit: true — ignoring them.',
    );
  }
  // Without the opt-in a project must not remove the profile's commands either.
  const init =
    strategy === 'override' && profile.allowProjectInit
      ? projectInit
      : [...profile.init, ...projectInit];

  return {
    ...base,
    autoDetectMcp,
    claudeArgs,
    init,
    network: withServiceAccess(profile.network, services),
    ports,
    services,
  };
}

function parsePorts(
  list: string[],
  hostIp?: string,
): Array<{ host: number; container: number; hostIp?: string }> {
  return list.map((entry) => {
    const parts = entry.split(':');
    if (parts.length > 2) {
      throw new Error(
        `Invalid port mapping "${entry}": expected "host:container" (or a single port)`,
      );
    }
    const [hostStr = entry, containerStr = hostStr] = parts;
    const host = Number(hostStr);
    const container = Number(containerStr);
    const valid = (n: number) => Number.isInteger(n) && n >= 1 && n <= 65535;
    if (!valid(host) || !valid(container)) {
      throw new Error(
        `Invalid port mapping "${entry}": expected "host:container" with integers in 1-65535`,
      );
    }
    return hostIp ? { container, host, hostIp } : { container, host };
  });
}

export function mergeClaudes(
  profileContent: string,
  projectContent: string,
  mode: 'append' | 'override',
): string {
  // With only one side present there is nothing to override or append to:
  // return it as-is (override with no project file must not wipe the profile's
  // instructions, and append must not leave a dangling separator).
  if (!projectContent) {
    return profileContent;
  }
  if (!profileContent || mode === 'override') {
    return projectContent;
  }
  return `${profileContent}\n\n---\n\n${projectContent}`;
}

// Array values that are all strings (allow lists etc.) are unioned and
// de-duplicated; anything else is concatenated.
function mergeArrays(dest: unknown[], src: unknown[]): unknown[] {
  const combined = [...dest, ...src];
  return combined.every((item) => typeof item === 'string')
    ? [...new Set(combined as string[])]
    : combined;
}

/**
 * Deep-merge Claude settings layers, later layers winning on conflicts
 * (permissions preset < profile settings.json < project settings.json).
 */
export function mergeSettings(...layers: object[]): object {
  return layers.reduce<object>(
    (acc, layer) =>
      deepmerge(acc, dropNullValues(layer), { arrayMerge: mergeArrays }),
    {},
  );
}

// A null would replace the whole lower layer: `{"permissions": null}` in a
// project must not erase the profile's deny rules.
function dropNullValues(layer: object): object {
  return Object.fromEntries(
    Object.entries(layer).filter(([, value]) => value !== null),
  );
}
