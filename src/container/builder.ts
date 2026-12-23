import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { relative, sep } from 'node:path';
import { secretFilePath, usesAuthProxy } from '../auth/resolver.ts';
import {
  CONTAINER_CONFIG_DIR,
  CONTAINER_CREDENTIALS_DIR,
  CONTAINER_LEGACY_CREDENTIALS_DIR,
  CONTAINER_PLUGINS_DIR,
  CONTAINER_STATE_DIR,
  CONTAINER_WORKSPACE,
} from '../constants.ts';
import { pluginsVolumeName, type VolumeSpec } from '../plugins/volume.ts';
import { getCredentialsDir, getStateDir } from '../profile/manager.ts';
import type { ResolvedConfig } from '../types/index.ts';
import { VERSION } from '../version.ts';
import { hostBind } from './mounts.ts';
import { sshAccess } from './ssh.ts';

export const LABEL_PROFILE = 'ccpod.profile';
export const LABEL_PROJECT = 'ccpod.project';
/** Name given with `--session` (absent on the default session). */
export const LABEL_SESSION = 'ccpod.session';
export const LABEL_TYPE = 'ccpod.type';
export const LABEL_VERSION = 'ccpod.version';
export const LABEL_WORKDIR = 'ccpod.workdir';
/** Hash of the options a container was created with. */
export const LABEL_SPEC = 'ccpod.spec';

export interface ProxyInjection {
  baseUrl: string;
  sentinelKey: string;
}

// Without these a restricted session cannot reach the API or sign in at all.
// https://code.claude.com/docs/en/network-config
const ANTHROPIC_HOSTS: Record<ResolvedConfig['auth']['type'], string[]> = {
  // The first start does not get past a connectivity check of both.
  'api-key': ['api.anthropic.com', 'platform.claude.com'],
  oauth: ['api.anthropic.com', 'claude.ai', 'platform.claude.com'],
  // Never refreshed, so no login hosts.
  'oauth-token': ['api.anthropic.com'],
  // The host-side proxy talks to the API; the container only needs the proxy.
  // The same goes for `viaProxy`.
  proxy: [],
};

export type ContainerMode = 'claude' | 'shell';

export interface BuildSpecOptions {
  // Shell mode only: command to run instead of an interactive /bin/bash.
  cmd?: string[];
  /** Where to start inside the project (default: its root). */
  cwd?: string;
  mode?: ContainerMode;
  /** Remove the container when it exits. */
  oneOff?: boolean;
  proxy?: ProxyInjection;
  /** Claude mode: container to create. Shell mode: container to join. */
  session?: string;
  /** Keep stdin open (default: only with a TTY). */
  stdin?: boolean;
}

export interface ContainerSpec {
  autoRemove?: boolean;
  /** `-v` or `--mount` values, see mounts.ts. */
  binds: string[];
  capAdd?: string[];
  cmd?: string[];
  env: string[];
  // Shell mode only: name of the main (claude) container to `docker exec`
  // into when it is already running, instead of starting a separate one.
  execTarget?: string;
  image: string;
  labels: Record<string, string>;
  name: string;
  networkMode: string;
  openStdin: boolean;
  /** Created, with its labels, before the container. */
  pluginsVolume?: VolumeSpec;
  portBindings: Record<string, Array<{ HostPort: string; HostIp?: string }>>;
  // The container depends on the auth proxy of this ccpod process: it has a
  // sentinel API key + ANTHROPIC_BASE_URL instead of the credential.
  proxyAuth?: boolean;
  // Secret env vars (resolved credential + user-forwarded values). Passed to
  // the container as bare `-e KEY` flags and supplied to docker via its own
  // environment, so the values never land in the run command line.
  secretEnv: Record<string, string>;
  // Extra `--security-opt` values (e.g. `no-new-privileges` under restricted).
  securityOpt?: string[];
  tmpfs?: Record<string, string>;
  tty: boolean;
  workingDir: string;
}

/** Short random suffix for the name of a one-off container. */
export function randomSuffix(): string {
  return randomBytes(4).toString('hex');
}

function realProjectPath(projectDir: string): string {
  try {
    return realpathSync(projectDir);
  } catch {
    // Path may not exist yet (or be inaccessible); fall back to the raw string.
    return projectDir;
  }
}

export function computeProjectHash(projectDir: string): string {
  // Normalize before hashing so the same project always maps to the same
  // container name: resolve symlinks (realpath) and fold case on macOS, whose
  // default filesystem is case-insensitive. Without this, `/Users/me/Proj` and
  // `/users/me/proj`, or a path reached through a symlink, would hash
  // differently and spawn duplicate containers for one project.
  let normalized = realProjectPath(projectDir);
  if (process.platform === 'darwin') {
    normalized = normalized.toLowerCase();
  }
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function containerWorkdir(projectDir: string, cwd: string): string {
  let rel: string;
  try {
    rel = relative(realpathSync(projectDir), realpathSync(cwd));
  } catch {
    rel = '';
  }
  return rel === '' || rel.split(sep)[0] === '..'
    ? CONTAINER_WORKSPACE
    : `${CONTAINER_WORKSPACE}/${rel}`;
}

// Root on the host is not remapped (claude refuses to run as root), so `node`
// needs some other uid that can write to the project: its owner's.
function hostIds(projectDir: string): { gid: number; uid: number } | null {
  if (process.platform !== 'linux') {
    return null;
  }
  const uid = process.getuid?.() ?? 0;
  if (uid !== 0) {
    return { gid: process.getgid?.() ?? uid, uid };
  }
  try {
    const owner = statSync(projectDir);
    if (owner.uid !== 0) {
      return { gid: owner.gid, uid: owner.uid };
    }
    console.warn(
      `Warning: running as root with a root-owned project. Claude Code runs as a non-root user in the container and cannot write to ${projectDir}. Run ccpod as a regular user, or chown the project to one.`,
    );
  } catch {
    // The project is about to fail to mount anyway.
  }
  return null;
}

/** The path of an existing key file relative to `dir`, if it is in there. */
function keyFileBelow(dir: string, keyFile?: string): string | undefined {
  if (!keyFile) {
    return undefined;
  }
  const path = secretFilePath(keyFile);
  const rel = relative(dir, path);
  return existsSync(path) && rel !== '' && rel.split(sep)[0] !== '..'
    ? rel
    : undefined;
}

// Defense-in-depth: the resolver already blocks CCPOD_* and DOCKER_* from
// project env. A CCPOD_* could override the control vars ccpod sets itself
// (docker's last `-e` wins), and a DOCKER_* (e.g. DOCKER_HOST) would redirect
// the docker CLI if it ever reached its environment.
export function stripControlEnv(
  env: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !/^(CCPOD|DOCKER)_/i.test(key)),
  );
}

// The entrypoint starts the egress proxy on this port. Set here as well so that
// `docker exec` sessions get the variables.
const EGRESS_PROXY_URL = 'http://127.0.0.1:3118';

function hostnameFilterEnv(
  config: ResolvedConfig,
  allowed: string[],
  secretEnv: Record<string, string>,
): string[] {
  // Sidecars are on the container's own network, and rarely speak HTTP: they
  // are allowed by address. CCPOD_ALLOWED_HOSTS has only them, so an image that
  // knows nothing of this filter blocks the other hosts.
  const services = Object.keys(config.services);
  const direct = allowed.filter((host) => services.includes(host));
  const names = allowed.filter((host) => !services.includes(host));
  const noProxy = ['localhost', '127.0.0.1', '::1', ...services];
  if (usesAuthProxy(config.auth)) {
    noProxy.push('host.docker.internal');
  }
  const proxyEnv: Record<string, string> = {
    HTTP_PROXY: EGRESS_PROXY_URL,
    HTTPS_PROXY: EGRESS_PROXY_URL,
    NO_PROXY: noProxy.join(','),
  };
  const overridden = Object.keys(secretEnv).filter(
    (key) => key.toUpperCase() in proxyEnv,
  );
  for (const key of overridden) {
    delete secretEnv[key];
  }
  if (overridden.length > 0) {
    console.warn(
      `Warning: network.filter: hostname sets its own proxy; ignoring ${overridden.join(', ')}.`,
    );
  }
  return [
    'CCPOD_NETWORK_FILTER=hostname',
    `CCPOD_ALLOWED_HOSTNAMES=${names.join(',')}`,
    ...(direct.length > 0 ? [`CCPOD_ALLOWED_HOSTS=${direct.join(',')}`] : []),
    ...Object.entries(proxyEnv).flatMap(([key, value]) => [
      `${key}=${value}`,
      `${key.toLowerCase()}=${value}`,
    ]),
    // Node.js itself (fetch, http) needs to be told to use them.
    ...('NODE_USE_ENV_PROXY' in secretEnv ? [] : ['NODE_USE_ENV_PROXY=1']),
  ];
}

export function buildContainerSpec(
  config: ResolvedConfig,
  projectDir: string,
  tty: boolean,
  networkName?: string,
  opts: BuildSpecOptions = {},
): ContainerSpec {
  const mode = opts.mode ?? 'claude';
  const hash = computeProjectHash(projectDir);
  const defaultName = `ccpod-${config.profileName}-${hash}`;
  const mainName = opts.session
    ? `${defaultName}-s-${opts.session}`
    : defaultName;
  const credentialsDir = getCredentialsDir(config.profileName);
  const isProxyAuth = usesAuthProxy(config.auth);
  // With an API key, only the key stays outside: MCP servers, their logins and
  // preferences are saved as usual. Older images cannot do that.
  const savesSession = config.auth.viaProxy
    ? config.privateCredentials === true
    : !isProxyAuth;

  const binds = [
    hostBind(projectDir, CONTAINER_WORKSPACE, 'rw'),
    hostBind(config.mergedConfigDir, CONTAINER_CONFIG_DIR, 'ro'),
  ];

  // Proxy mode doesn't use a credential file — the sentinel API key and
  // ANTHROPIC_BASE_URL are injected as env vars. Skip the credentials mount
  // so no OAuth tokens enter the container.
  if (savesSession) {
    const target = config.privateCredentials
      ? CONTAINER_CREDENTIALS_DIR
      : CONTAINER_LEGACY_CREDENTIALS_DIR;
    binds.push(hostBind(credentialsDir, target, 'rw'));
    // The key file is usually in that directory. Not even root in the container
    // needs it.
    const hidden = config.auth.viaProxy
      ? keyFileBelow(credentialsDir, config.auth.keyFile)
      : undefined;
    if (hidden) {
      binds.push(hostBind('/dev/null', `${target}/${hidden}`, 'ro'));
    }
  }

  const ssh = sshAccess(config.ssh);
  binds.push(...ssh.binds);

  // Container code can write to it, and plugins run with the login of the
  // session that loads them, so projects share one only if the profile says so.
  const ownPlugins = config.pluginIsolation === 'per-project';
  const pluginsVolume: VolumeSpec = {
    labels: {
      [LABEL_PROFILE]: config.profileName,
      ...(ownPlugins
        ? {
            [LABEL_PROJECT]: hash,
            // Not the link it was reached through, which may go away before the
            // project does (`ccpod prune` looks for this path).
            [LABEL_WORKDIR]: realProjectPath(projectDir),
          }
        : {}),
    },
    name: pluginsVolumeName(config.profileName, ownPlugins ? hash : undefined),
  };
  binds.push(`${pluginsVolume.name}:${CONTAINER_PLUGINS_DIR}`);
  if (config.state === 'persistent') {
    const projectHash =
      config.stateIsolation === 'per-project' ? hash : undefined;
    binds.push(
      hostBind(
        getStateDir(
          config.profileName,
          projectHash,
          projectHash ? projectDir : undefined,
        ),
        CONTAINER_STATE_DIR,
        'rw',
      ),
    );
  }

  binds.push(...(config.git?.binds ?? []));

  const tmpfs: Record<string, string> = {};
  if (config.state === 'ephemeral') {
    tmpfs[CONTAINER_STATE_DIR] = 'rw,noexec,nosuid,size=256m';
  }

  const portBindings: Record<
    string,
    Array<{ HostPort: string; HostIp?: string }>
  > = {};
  for (const { host, container, hostIp } of config.ports) {
    // Several mappings can target one container port (profile + project +
    // .mcp.json); Docker accepts a list of bindings per port.
    const bindings = portBindings[`${container}/tcp`] ?? [];
    bindings.push(
      hostIp
        ? { HostIp: hostIp, HostPort: String(host) }
        : { HostPort: String(host) },
    );
    portBindings[`${container}/tcp`] = bindings;
  }

  // Resolved credentials + forwarded env are secrets — carried in secretEnv
  // and transported through a private temporary env-file for Docker run/create,
  // never as values in argv or the Docker client's process environment.
  // ccpod's own control vars below are not secret and stay as plain flags.
  const secretEnv = stripControlEnv(config.env);
  // Proxy injection happens here (after the CCPOD_*/DOCKER_* strip above) so
  // callers never have to mutate a built spec. The container runs claude in
  // API-key mode with the sentinel key; the proxy swaps in the real credential.
  if (opts.proxy) {
    secretEnv.ANTHROPIC_BASE_URL = opts.proxy.baseUrl;
    secretEnv.ANTHROPIC_API_KEY = opts.proxy.sentinelKey;
  }
  const env: string[] = [];
  env.push(`CCPOD_STATE=${config.state}`);
  if (mode === 'shell') {
    env.push('CCPOD_SHELL_MODE=1');
  }
  // Native Linux bind mounts keep host ownership. Have the entrypoint run the
  // `node` user as the host uid/gid so the project, state and config files stay
  // yours (no chown of host dirs to a foreign uid). Docker Desktop / OrbStack on
  // macOS translate ownership themselves, so nothing is needed there.
  const ids = hostIds(projectDir);
  if (ids) {
    env.push(`CCPOD_HOST_UID=${ids.uid}`);
    env.push(`CCPOD_HOST_GID=${ids.gid}`);
  }
  // Every project is mounted at /workspace, so the entrypoint needs this to
  // tell one project's Claude trust decisions from another's.
  env.push(`CCPOD_PROJECT_HASH=${hash}`);

  env.push(...(config.git?.env ?? []));

  if (isProxyAuth) {
    env.push('CCPOD_PROXY_AUTH=1');
    if (savesSession) {
      env.push('CCPOD_PROXY_SAVE=1');
    }
  }
  if (config.auth.type === 'oauth-token') {
    env.push('CCPOD_TOKEN_AUTH=1');
  }

  if (config.plugins.length > 0) {
    env.push(`CCPOD_PLUGINS_TO_INSTALL=${config.plugins.join(',')}`);
  }

  const capAdd: string[] = [];
  const securityOpt: string[] = [];
  if (config.network.policy === 'restricted') {
    capAdd.push('NET_ADMIN');
    // The firewall is set up by root before dropping to `node`; forbid any
    // later privilege gain (setuid binaries) from undoing that boundary.
    securityOpt.push('no-new-privileges');
    env.push('CCPOD_NETWORK_POLICY=restricted');
    // Proxy mode also needs the host-side auth proxy, but only on its one
    // port — the entrypoint derives that from ANTHROPIC_BASE_URL (see
    // CCPOD_PROXY_AUTH) instead of whitelisting the whole host gateway here.
    const allowed = [
      ...new Set([
        ...(isProxyAuth ? [] : ANTHROPIC_HOSTS[config.auth.type]),
        ...config.network.allow,
      ]),
    ];
    if (config.network.filter === 'hostname') {
      env.push(...hostnameFilterEnv(config, allowed, secretEnv));
    } else if (allowed.length > 0) {
      env.push(`CCPOD_ALLOWED_HOSTS=${allowed.join(',')}`);
    }
  }

  env.push(...ssh.env);

  return {
    // A shell container serves one command, so it would only pile up.
    ...(opts.oneOff || mode === 'shell' ? { autoRemove: true } : {}),
    binds,
    env,
    image: config.image,
    labels: {
      [LABEL_PROFILE]: config.profileName,
      [LABEL_PROJECT]: hash,
      ...(opts.session && mode === 'claude'
        ? { [LABEL_SESSION]: opts.session }
        : {}),
      [LABEL_TYPE]: mode === 'shell' ? 'shell' : 'main',
      [LABEL_VERSION]: VERSION,
      [LABEL_WORKDIR]: projectDir,
    },
    ...(capAdd.length > 0 ? { capAdd } : {}),
    ...(securityOpt.length > 0 ? { securityOpt } : {}),
    // Unique: sharing one would end the second command with the first.
    name:
      mode === 'shell' ? `${defaultName}-shell-${randomSuffix()}` : mainName,
    networkMode: networkName ?? 'bridge',
    openStdin: opts.stdin ?? tty,
    pluginsVolume,
    // A shell container must not publish the main container's ports, or it
    // would block a later `ccpod run` with "port is already allocated".
    portBindings: mode === 'shell' ? {} : portBindings,
    ...(isProxyAuth ? { proxyAuth: true } : {}),
    secretEnv,
    tty,
    workingDir: containerWorkdir(projectDir, opts.cwd ?? projectDir),
    ...(Object.keys(tmpfs).length > 0 ? { tmpfs } : {}),
    ...(mode === 'shell'
      ? {
          cmd: opts.cmd ?? ['/bin/bash'],
          execTarget: mainName,
        }
      : config.claudeArgs.length > 0
        ? { cmd: ['claude', ...config.claudeArgs] }
        : {}),
  };
}
