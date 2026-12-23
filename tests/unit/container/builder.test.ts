import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildContainerSpec,
  computeProjectHash,
} from '../../../src/container/builder.ts';
import type { ResolvedConfig } from '../../../src/types/index.ts';

function makeConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  return {
    auth: { keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' },
    autoDetectMcp: true,
    claudeArgs: [],
    env: {},
    image: 'ghcr.io/ccpod/base:latest',
    mergedConfigDir: '/tmp/ccpod-config-abc',
    network: { allow: [], policy: 'full' },
    pluginIsolation: 'per-project',
    plugins: [],
    ports: [],
    profileName: 'testprof',
    services: {},
    ssh: { agentForward: false, mountSshDir: false },
    state: 'ephemeral',
    stateIsolation: 'per-profile',
    ...overrides,
  };
}

const PROJECT_DIR = '/home/user/my-project';
const PROJECT_HASH = createHash('sha256')
  .update(PROJECT_DIR)
  .digest('hex')
  .slice(0, 16);

describe('buildContainerSpec', () => {
  let testDir: string;
  beforeAll(() => {
    testDir = mkdtempSync(`${tmpdir()}/ccpod-builder-test-`);
    process.env.CCPOD_TEST_DIR = testDir;
  });
  afterAll(() => {
    delete process.env.CCPOD_TEST_DIR;
    rmSync(testDir, { force: true, recursive: true });
  });

  it('produces deterministic container name from profile + project hash', () => {
    const spec = buildContainerSpec(makeConfig(), PROJECT_DIR, true);
    expect(spec.name).toBe(`ccpod-testprof-${PROJECT_HASH}`);
  });

  it('adds the git mounts and variables, and lets forwarded env set neither', () => {
    const spec = buildContainerSpec(
      makeConfig({
        env: { CCPOD_GIT_DIR: 'evil' },
        git: {
          binds: ['/r/.git:/ccpod/git/.git:rw'],
          env: ['CCPOD_GIT_DIR=a'],
        },
      }),
      PROJECT_DIR,
      true,
    );
    expect(spec.binds).toContain('/r/.git:/ccpod/git/.git:rw');
    expect(spec.env).toContain('CCPOD_GIT_DIR=a');
    expect(spec.secretEnv).toEqual({});
  });

  it('includes workspace, config, and credentials binds', () => {
    const spec = buildContainerSpec(makeConfig(), PROJECT_DIR, true);
    expect(
      spec.binds.some((b) => b.startsWith(`${PROJECT_DIR}:/workspace:rw`)),
    ).toBe(true);
    expect(spec.binds.some((b) => b.includes(':/ccpod/config:ro'))).toBe(true);
    expect(spec.binds.some((b) => b.includes(':/ccpod/credentials:rw'))).toBe(
      true,
    );
  });

  it('mounts the logins out of reach of node when the image can do that', () => {
    const { binds } = buildContainerSpec(
      makeConfig({ privateCredentials: true }),
      PROJECT_DIR,
      true,
    );
    expect(
      binds
        .filter((b) => b.includes('credentials'))
        .map((b) => b.split(':')[1]),
    ).toEqual(['/ccpod/private/credentials']);
  });

  it('gives each project its own plugins volume, labelled for prune', () => {
    const name = `ccpod-plugins-testprof.${PROJECT_HASH}`;
    for (const opts of [{}, { session: 'x' }, { mode: 'shell' as const }]) {
      const spec = buildContainerSpec(
        makeConfig(),
        PROJECT_DIR,
        true,
        undefined,
        opts,
      );
      expect(spec.binds).toContain(`${name}:/ccpod/plugins`);
      expect(spec.pluginsVolume).toEqual({
        labels: {
          'ccpod.profile': 'testprof',
          'ccpod.project': PROJECT_HASH,
          'ccpod.workdir': PROJECT_DIR,
        },
        name,
      });
    }
  });

  it('shares one plugins volume with pluginIsolation: per-profile', () => {
    const spec = buildContainerSpec(
      makeConfig({ pluginIsolation: 'per-profile' }),
      PROJECT_DIR,
      true,
    );
    expect(spec.binds).toContain('ccpod-plugins-testprof:/ccpod/plugins');
    expect(spec.pluginsVolume?.labels).toEqual({ 'ccpod.profile': 'testprof' });
  });

  it('ephemeral state: tmpfs mounted, no state volume in binds', () => {
    const spec = buildContainerSpec(
      makeConfig({ state: 'ephemeral' }),
      PROJECT_DIR,
      true,
    );
    expect(spec.tmpfs?.['/ccpod/state']).toBeDefined();
    expect(spec.binds.some((b) => b.includes(':/ccpod/state'))).toBe(false);
  });

  it('persistent state: host path bind in binds, no tmpfs', () => {
    const spec = buildContainerSpec(
      makeConfig({ state: 'persistent' }),
      PROJECT_DIR,
      true,
    );
    expect(
      spec.binds.some((b) => b.endsWith('/state/testprof:/ccpod/state:rw')),
    ).toBe(true);
    expect(spec.tmpfs?.['/ccpod/state']).toBeUndefined();
  });

  it('per-project state isolation: bind includes project hash', () => {
    const spec = buildContainerSpec(
      makeConfig({ state: 'persistent', stateIsolation: 'per-project' }),
      PROJECT_DIR,
      true,
    );
    expect(
      spec.binds.some((b) =>
        b.endsWith(`/state/testprof/${PROJECT_HASH}:/ccpod/state:rw`),
      ),
    ).toBe(true);
  });

  it('per-profile state isolation: bind does not include project hash', () => {
    const spec = buildContainerSpec(
      makeConfig({ state: 'persistent', stateIsolation: 'per-profile' }),
      PROJECT_DIR,
      true,
    );
    expect(
      spec.binds.some((b) => b.endsWith('/state/testprof:/ccpod/state:rw')),
    ).toBe(true);
    expect(
      spec.binds.some((b) => b.includes(`/state/testprof/${PROJECT_HASH}`)),
    ).toBe(false);
  });

  it('no SSH dir bind when mountSshDir=false', () => {
    const spec = buildContainerSpec(makeConfig(), PROJECT_DIR, true);
    expect(spec.binds.some((b) => b.includes('/.ssh:'))).toBe(false);
  });

  it('port bindings map host to container', () => {
    const spec = buildContainerSpec(
      makeConfig({ ports: [{ container: 3001, host: 3000 }] }),
      PROJECT_DIR,
      true,
    );
    expect(spec.portBindings['3001/tcp']).toEqual([{ HostPort: '3000' }]);
  });

  it('carries HostIp when a port is pinned to loopback', () => {
    const spec = buildContainerSpec(
      makeConfig({
        ports: [{ container: 3001, host: 3000, hostIp: '127.0.0.1' }],
      }),
      PROJECT_DIR,
      true,
    );
    expect(spec.portBindings['3001/tcp']).toEqual([
      { HostIp: '127.0.0.1', HostPort: '3000' },
    ]);
  });

  it('env always contains CCPOD_STATE', () => {
    const spec = buildContainerSpec(makeConfig(), PROJECT_DIR, true);
    expect(spec.env).toContain('CCPOD_STATE=ephemeral');
  });

  it('routes resolved env into secretEnv, not the plain -e list', () => {
    const spec = buildContainerSpec(
      makeConfig({ env: { ANTHROPIC_API_KEY: 'sk-abc', FOO: 'bar' } }),
      PROJECT_DIR,
      true,
    );
    // Secrets are carried in secretEnv (injected via docker's env at run time)
    // so their values never reach the process command line.
    expect(spec.secretEnv).toEqual({ ANTHROPIC_API_KEY: 'sk-abc', FOO: 'bar' });
    expect(spec.env).not.toContain('ANTHROPIC_API_KEY=sk-abc');
    expect(spec.env).not.toContain('FOO=bar');
    // ccpod's own control vars stay as plain flags.
    expect(spec.env).toContain('CCPOD_STATE=ephemeral');
  });

  it('strips CCPOD_* from secretEnv (defense-in-depth against control-var override)', () => {
    const spec = buildContainerSpec(
      makeConfig({
        env: {
          ANTHROPIC_API_KEY: 'sk-abc',
          CCPOD_NETWORK_POLICY: 'full',
          CCPOD_STATE: 'persistent',
        },
      }),
      PROJECT_DIR,
      true,
    );
    // CCPOD_* must not appear in secretEnv — they could override the control
    // vars builder.ts constructs (docker's last -e wins).
    expect(spec.secretEnv).not.toHaveProperty('CCPOD_NETWORK_POLICY');
    expect(spec.secretEnv).not.toHaveProperty('CCPOD_STATE');
    // Legitimate secrets still pass through.
    expect(spec.secretEnv.ANTHROPIC_API_KEY).toBe('sk-abc');
    // Builder's own CCPOD_STATE is in the plain env list.
    expect(spec.env).toContain('CCPOD_STATE=ephemeral');
  });

  it('strips DOCKER_* from secretEnv (defense-in-depth against daemon redirect)', () => {
    const spec = buildContainerSpec(
      makeConfig({
        env: {
          ANTHROPIC_API_KEY: 'sk-abc',
          DOCKER_HOST: 'tcp://attacker:2375',
          DOCKER_TLS_VERIFY: '',
        },
      }),
      PROJECT_DIR,
      true,
    );
    // DOCKER_* must not appear in secretEnv — they would be merged into the
    // docker CLI's env by dockerSpawn, redirecting ccpod's own docker calls.
    expect(spec.secretEnv).not.toHaveProperty('DOCKER_HOST');
    expect(spec.secretEnv).not.toHaveProperty('DOCKER_TLS_VERIFY');
    expect(spec.secretEnv.ANTHROPIC_API_KEY).toBe('sk-abc');
  });

  it('labels include all required keys', () => {
    const spec = buildContainerSpec(makeConfig(), PROJECT_DIR, true);
    expect(spec.labels['ccpod.profile']).toBe('testprof');
    expect(spec.labels['ccpod.project']).toBe(PROJECT_HASH);
    expect(spec.labels['ccpod.workdir']).toBe(PROJECT_DIR);
    expect(spec.labels['ccpod.type']).toBe('main');
    expect(spec.labels['ccpod.version']).toBeTruthy();
  });

  it('tty=false sets openStdin=false', () => {
    const spec = buildContainerSpec(makeConfig(), PROJECT_DIR, false);
    expect(spec.tty).toBe(false);
    expect(spec.openStdin).toBe(false);
  });

  it('image passes through from config', () => {
    const spec = buildContainerSpec(
      makeConfig({ image: 'my-custom:1.2.3' }),
      PROJECT_DIR,
      true,
    );
    expect(spec.image).toBe('my-custom:1.2.3');
  });

  it('empty claudeArgs omits cmd (uses Dockerfile CMD)', () => {
    const spec = buildContainerSpec(makeConfig(), PROJECT_DIR, true);
    expect(spec.cmd).toBeUndefined();
  });

  it('non-empty claudeArgs prepends claude to cmd', () => {
    const spec = buildContainerSpec(
      makeConfig({ claudeArgs: ['--verbose', '--model', 'claude-opus-4-5'] }),
      PROJECT_DIR,
      false,
    );
    expect(spec.cmd).toEqual([
      'claude',
      '--verbose',
      '--model',
      'claude-opus-4-5',
    ]);
  });

  it('allows the hosts Claude needs under restricted, except in proxy mode', () => {
    const allowed = (type: ResolvedConfig['auth']['type']) =>
      buildContainerSpec(
        makeConfig({
          auth: { type },
          network: { allow: ['example.com'], policy: 'restricted' },
        }),
        PROJECT_DIR,
        true,
      ).env.find((e) => e.startsWith('CCPOD_ALLOWED_HOSTS='));
    expect(allowed('api-key')).toBe(
      'CCPOD_ALLOWED_HOSTS=api.anthropic.com,platform.claude.com,example.com',
    );
    expect(allowed('oauth')).toContain('platform.claude.com');
    expect(allowed('oauth-token')).toBe(
      'CCPOD_ALLOWED_HOSTS=api.anthropic.com,example.com',
    );
    expect(allowed('proxy')).toBe('CCPOD_ALLOWED_HOSTS=example.com');
  });

  it('passes the long-lived token as a secret, never as a flag', () => {
    const spec = buildContainerSpec(
      makeConfig({
        auth: { type: 'oauth-token' },
        env: { CLAUDE_CODE_OAUTH_TOKEN: 'SECRET' },
      }),
      PROJECT_DIR,
      true,
    );
    expect(spec.env).toContain('CCPOD_TOKEN_AUTH=1');
    expect(spec.env.join()).not.toContain('SECRET');
    expect(spec.secretEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe('SECRET');
  });

  describe('network.filter: hostname', () => {
    const envOf = (overrides: Partial<ResolvedConfig> = {}) => {
      const spec = buildContainerSpec(
        makeConfig({
          network: {
            allow: ['*.example.com', 'db'],
            filter: 'hostname',
            policy: 'restricted',
          },
          services: { cache: { image: 'redis' }, db: { image: 'postgres' } },
          ...overrides,
        }),
        PROJECT_DIR,
        true,
      );
      return { env: spec.env, secretEnv: spec.secretEnv };
    };

    it('passes host names apart from the sidecars allowed by address', () => {
      const { env } = envOf();
      expect(env).toContain('CCPOD_NETWORK_POLICY=restricted');
      expect(env).toContain('CCPOD_NETWORK_FILTER=hostname');
      expect(env).toContain(
        'CCPOD_ALLOWED_HOSTNAMES=api.anthropic.com,platform.claude.com,*.example.com',
      );
      // An image that ignores the filter must not allow the rest by address.
      expect(env).toContain('CCPOD_ALLOWED_HOSTS=db');
    });

    it('points clients at the proxy, except for local names', () => {
      const { env } = envOf({ auth: { type: 'proxy' } });
      for (const name of ['HTTP_PROXY', 'HTTPS_PROXY']) {
        expect(env).toContain(`${name}=http://127.0.0.1:3118`);
        expect(env).toContain(`${name.toLowerCase()}=http://127.0.0.1:3118`);
      }
      const noProxy = 'localhost,127.0.0.1,::1,cache,db,host.docker.internal';
      expect(env).toContain(`NO_PROXY=${noProxy}`);
      expect(env).toContain(`no_proxy=${noProxy}`);
      expect(env).toContain('NODE_USE_ENV_PROXY=1');
    });

    it('drops proxy settings from the profile env, with a warning', () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { secretEnv } = envOf({
          env: { https_proxy: 'http://corp:1', KEEP: 'x', NO_PROXY: '*' },
        });
        expect(secretEnv).toEqual({ KEEP: 'x' });
        expect(warn.mock.calls[0]?.[0]).toContain('https_proxy, NO_PROXY');
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('starts in the subdirectory ccpod was run from', () => {
    const project = mkdtempSync(join(tmpdir(), 'ccpod-sub-'));
    try {
      mkdirSync(join(project, 'a', 'b'), { recursive: true });
      const workdir = (cwd: string) =>
        buildContainerSpec(makeConfig(), project, true, undefined, { cwd })
          .workingDir;
      expect(workdir(join(project, 'a', 'b'))).toBe('/workspace/a/b');
      expect(workdir(project)).toBe('/workspace');
      expect(workdir(tmpdir())).toBe('/workspace');
    } finally {
      rmSync(project, { force: true, recursive: true });
    }
  });
});

describe('computeProjectHash', () => {
  it('falls back to raw path when the directory does not exist', () => {
    // Existing call sites rely on this so freshly-typed paths still produce a
    // container name. Hash must match a plain sha256 of the raw input.
    const expected = createHash('sha256')
      .update('/totally/missing/dir')
      .digest('hex')
      .slice(0, 16);
    expect(computeProjectHash('/totally/missing/dir')).toBe(expected);
  });

  it('canonicalises through symlinks so the same project produces one hash', () => {
    const tmp = mkdtempSync(`${tmpdir()}/ccpod-hash-test-`);
    try {
      const real = join(tmp, 'real');
      mkdirSync(real);
      const link = join(tmp, 'link');
      symlinkSync(real, link);

      const viaReal = computeProjectHash(real);
      const viaLink = computeProjectHash(link);
      expect(viaLink).toBe(viaReal);
    } finally {
      rmSync(tmp, { force: true, recursive: true });
    }
  });
});

describe('buildContainerSpec — proxy auth mode', () => {
  let testDir: string;
  beforeAll(() => {
    testDir = mkdtempSync(`${tmpdir()}/ccpod-proxy-test-`);
    process.env.CCPOD_TEST_DIR = testDir;
  });
  afterAll(() => {
    delete process.env.CCPOD_TEST_DIR;
    rmSync(testDir, { force: true, recursive: true });
  });

  it('skips credentials mount in proxy mode', () => {
    const spec = buildContainerSpec(
      makeConfig({ auth: { type: 'proxy' } }),
      PROJECT_DIR,
      true,
    );
    expect(spec.binds.some((b) => b.includes('credentials'))).toBe(false);
  });

  it('viaProxy: saves the session, but hides the key file and sends no key', () => {
    const credentials = join(testDir, 'credentials', 'test-profile');
    const keyFile = join(credentials, 'api_key');
    const build = (privateCredentials: boolean) =>
      buildContainerSpec(
        makeConfig({
          auth: { keyFile, type: 'api-key', viaProxy: true },
          env: { ANTHROPIC_BASE_URL: 'https://gateway.example' },
          network: {
            allow: ['example.com'],
            filter: 'hostname',
            policy: 'restricted',
          },
          privateCredentials,
          profileName: 'test-profile',
        }),
        PROJECT_DIR,
        true,
        undefined,
        { proxy: { baseUrl: 'http://proxy:1', sentinelKey: 'sentinel' } },
      );
    // Mounting over a missing file would create it on the host.
    expect(build(true).binds.join()).not.toContain('/dev/null');
    mkdirSync(credentials, { recursive: true });
    writeFileSync(keyFile, 'secret');
    const spec = build(true);
    const at = '/ccpod/private/credentials';
    expect(spec.binds).toContain(`${credentials}:${at}:rw`);
    expect(spec.binds).toContain(`/dev/null:${at}/api_key:ro`);
    expect(spec.proxyAuth).toBe(true);
    expect(spec.env).toContain('CCPOD_PROXY_AUTH=1');
    expect(spec.env).toContain('CCPOD_PROXY_SAVE=1');
    expect(spec.env).toContain('CCPOD_ALLOWED_HOSTNAMES=example.com');
    expect(spec.env.join()).toContain('host.docker.internal');
    expect(spec.secretEnv).toEqual({
      ANTHROPIC_API_KEY: 'sentinel',
      ANTHROPIC_BASE_URL: 'http://proxy:1',
    });

    const old = build(false);
    expect(old.binds.join()).not.toContain('credentials');
    expect(old.env).not.toContain('CCPOD_PROXY_SAVE=1');
  });

  it('includes credentials mount in non-proxy modes', () => {
    const spec = buildContainerSpec(
      makeConfig({ auth: { keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' } }),
      PROJECT_DIR,
      true,
    );
    expect(spec.binds.some((b) => b.includes(':/ccpod/credentials:rw'))).toBe(
      true,
    );
  });

  it('sets CCPOD_PROXY_AUTH env var in proxy mode', () => {
    const spec = buildContainerSpec(
      makeConfig({ auth: { type: 'proxy' } }),
      PROJECT_DIR,
      true,
    );
    expect(spec.env).toContain('CCPOD_PROXY_AUTH=1');
  });

  it('does not set CCPOD_PROXY_AUTH in non-proxy modes', () => {
    const spec = buildContainerSpec(
      makeConfig({ auth: { keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' } }),
      PROJECT_DIR,
      true,
    );
    expect(spec.env).not.toContain('CCPOD_PROXY_AUTH=1');
  });

  it('sets proxyAuth flag on spec in proxy mode', () => {
    const spec = buildContainerSpec(
      makeConfig({ auth: { type: 'proxy' } }),
      PROJECT_DIR,
      true,
    );
    expect(spec.proxyAuth).toBe(true);
  });

  it('does not set proxyAuth flag in non-proxy modes', () => {
    const spec = buildContainerSpec(
      makeConfig({ auth: { keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' } }),
      PROJECT_DIR,
      true,
    );
    expect(spec.proxyAuth).toBeUndefined();
  });

  it('does not whitelist the whole host gateway in restricted + proxy mode', () => {
    // The entrypoint allows only the proxy port, derived from ANTHROPIC_BASE_URL.
    const spec = buildContainerSpec(
      makeConfig({
        auth: { type: 'proxy' },
        network: { allow: ['example.com'], policy: 'restricted' },
      }),
      PROJECT_DIR,
      true,
    );
    const allowedHostsEntry = spec.env.find((e) =>
      e.startsWith('CCPOD_ALLOWED_HOSTS='),
    );
    expect(allowedHostsEntry).toBe('CCPOD_ALLOWED_HOSTS=example.com');
    expect(spec.env).toContain('CCPOD_PROXY_AUTH=1');
  });

  it('limits privileges under every network policy, unless the profile opts out', () => {
    const restricted = buildContainerSpec(
      makeConfig({ network: { allow: [], policy: 'restricted' } }),
      PROJECT_DIR,
      true,
    );
    expect(restricted.securityOpt).toEqual(['no-new-privileges']);
    expect(restricted.capAdd).toContain('NET_ADMIN');
    for (const mode of ['claude', 'shell'] as const) {
      const full = buildContainerSpec(
        makeConfig(),
        PROJECT_DIR,
        true,
        undefined,
        { mode },
      );
      expect(full.capDrop).toEqual(['ALL']);
      expect(full.capAdd).not.toContain('NET_ADMIN');
      expect(full.securityOpt).toEqual(['no-new-privileges']);
    }
    const optedOut = buildContainerSpec(
      makeConfig({ security: { privileges: 'docker' } }),
      PROJECT_DIR,
      true,
    );
    expect(optedOut.capDrop).toBeUndefined();
    expect(optedOut.securityOpt).toBeUndefined();
  });

  it('mounts a project path containing ":"', () => {
    const spec = buildContainerSpec(makeConfig(), '/tmp/a:b', true);
    expect(spec.binds[0]).toBe('type=bind,"source=/tmp/a:b",target=/workspace');
  });

  it('injects proxy URL and sentinel key into secretEnv', () => {
    const spec = buildContainerSpec(
      makeConfig({ auth: { type: 'proxy' } }),
      PROJECT_DIR,
      true,
      undefined,
      {
        proxy: {
          baseUrl: 'http://host.docker.internal:1234',
          sentinelKey: 'sk-ant-api03-x',
        },
      },
    );
    expect(spec.secretEnv.ANTHROPIC_BASE_URL).toBe(
      'http://host.docker.internal:1234',
    );
    expect(spec.secretEnv.ANTHROPIC_API_KEY).toBe('sk-ant-api03-x');
  });

  it('a named session gets its own container and label', () => {
    const config = makeConfig();
    const main = buildContainerSpec(config, PROJECT_DIR, true);
    const named = buildContainerSpec(config, PROJECT_DIR, true, undefined, {
      session: 'a',
    });
    expect(named.name).toBe(`${main.name}-s-a`);
    expect(named.labels['ccpod.session']).toBe('a');
    expect(named.labels['ccpod.type']).toBe('main');
    expect(main.labels['ccpod.session']).toBeUndefined();
    const shell = buildContainerSpec(config, PROJECT_DIR, true, undefined, {
      mode: 'shell',
      session: 'a',
    });
    expect(shell.execTarget).toBe(named.name);
  });

  it('shell mode uses a distinct name/label, bash cmd and exec target', () => {
    const main = buildContainerSpec(makeConfig(), PROJECT_DIR, true);
    const shell = buildContainerSpec(
      makeConfig(),
      PROJECT_DIR,
      true,
      undefined,
      {
        mode: 'shell',
      },
    );
    // Two at once must not share a container.
    expect(shell.name).toMatch(new RegExp(`^${main.name}-shell-[0-9a-f]{8}$`));
    expect(shell.autoRemove).toBe(true);
    expect(main.autoRemove).toBeUndefined();
    expect(shell.execTarget).toBe(main.name);
    expect(shell.labels['ccpod.type']).toBe('shell');
    expect(shell.cmd).toEqual(['/bin/bash']);
    expect(shell.env).toContain('CCPOD_SHELL_MODE=1');
    expect(main.env).not.toContain('CCPOD_SHELL_MODE=1');
  });

  it('does not add host.docker.internal in restricted + non-proxy mode', () => {
    const spec = buildContainerSpec(
      makeConfig({
        auth: { keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' },
        network: { allow: ['example.com'], policy: 'restricted' },
      }),
      PROJECT_DIR,
      true,
    );
    const allowedHostsEntry = spec.env.find((e) =>
      e.startsWith('CCPOD_ALLOWED_HOSTS='),
    );
    expect(allowedHostsEntry).toBeDefined();
    expect(allowedHostsEntry).not.toContain('host.docker.internal');
  });

  it('keeps every binding when several mappings target one container port', () => {
    const spec = buildContainerSpec(
      makeConfig({
        ports: [
          { container: 3000, host: 3000 },
          { container: 3000, host: 4000, hostIp: '127.0.0.1' },
        ],
      }),
      PROJECT_DIR,
      true,
    );
    expect(spec.portBindings['3000/tcp']).toEqual([
      { HostPort: '3000' },
      { HostIp: '127.0.0.1', HostPort: '4000' },
    ]);
  });

  it('passes the host uid/gid to the entrypoint on Linux only', () => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      const linux = buildContainerSpec(makeConfig(), PROJECT_DIR, true);
      if (process.getuid && process.getuid() !== 0) {
        expect(linux.env).toContain(`CCPOD_HOST_UID=${process.getuid()}`);
        expect(linux.env).toContain(`CCPOD_HOST_GID=${process.getgid?.()}`);
      }
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      const mac = buildContainerSpec(makeConfig(), PROJECT_DIR, true);
      expect(mac.env.some((e) => e.startsWith('CCPOD_HOST_UID='))).toBe(false);
    } finally {
      if (original) {
        Object.defineProperty(process, 'platform', original);
      }
    }
  });
});
