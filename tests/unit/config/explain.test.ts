import { describe, expect, it } from 'bun:test';
import { explainProjectEnvEntry } from '../../../src/auth/resolver.ts';
import {
  explainConfig,
  redactLiteral,
  redactServiceEnv,
} from '../../../src/config/explain.ts';
import type { ProfileConfig, ProjectConfig } from '../../../src/types/index.ts';

const profile = {
  allowProjectClaudeArgs: false,
  allowProjectEnvForward: ['SAFE_FORWARD'],
  allowProjectHostMounts: false,
  allowProjectInit: false,
  allowProjectServices: false,
  config: { source: 'local' as const },
  env: [],
  image: { use: 'image' },
  isolation: false,
  name: 'default',
  network: { allow: [], filter: 'address', policy: 'full' },
  ports: { autoDetectMcp: true, list: [] },
  services: {},
} as ProfileConfig;

const project = {
  env: [
    'PUBLIC=value',
    'SAFE_FORWARD',
    'NO_FORWARD',
    'PATH=host',
    `TOKEN=\${HOST_SECRET}`,
  ],
  init: ['echo hi'],
  network: { policy: 'full' },
  resources: { memory: '1g' },
  security: { privileges: 'docker' },
  services: { db: { env: { PASSWORD: 'service-secret' }, image: 'db' } },
} as ProjectConfig;

describe('config explain', () => {
  it('reports refused project claudeArgs and where the rest comes from', () => {
    const run = (allowProjectClaudeArgs: boolean, claudeArgs: string[]) =>
      explainConfig({ ...profile, allowProjectClaudeArgs }, {
        claudeArgs,
        merge: 'deep',
      } as ProjectConfig);
    const refused = run(false, ['--settings', '{"secret":1}']);
    expect(refused.ignored).toEqual([
      {
        path: 'project.claudeArgs (--settings)',
        reason: 'profile allowProjectClaudeArgs is false',
      },
    ]);
    expect(refused.sources.claudeArgs).toBe('profile');
    expect(run(false, ['--verbose']).sources.claudeArgs).toBe(
      'profile + permitted project flags',
    );
    const allowed = run(true, ['--settings', '{}']);
    expect(allowed.ignored).toEqual([]);
    expect(allowed.sources.claudeArgs).toBe('profile + project');
  });

  it('names project services that a restricted network keeps from starting', () => {
    const run = (allow: string[]) =>
      explainConfig(
        {
          ...profile,
          allowProjectServices: true,
          network: { ...profile.network, allow, policy: 'restricted' },
        },
        { services: { db: { image: 'postgres' } } },
      );
    expect(run([]).ignored.map((i) => i.path)).toEqual(['project.services.db']);
    expect(run([]).sources.services).toBe('profile');
    expect(run(['db']).ignored).toEqual([]);
    expect(run(['db']).sources.services).toContain('project');
  });

  it('reports effective source and ignored reasons without resolving host values', () => {
    expect(explainConfig(profile, project)).toEqual({
      errors: [
        {
          path: 'project.env[4] (TOKEN)',
          reason: 'project env interpolation is not allowed',
        },
      ],
      ignored: [
        { path: 'project.network', reason: 'network policy is profile-owned' },
        { path: 'project.resources', reason: 'resources is profile-owned' },
        { path: 'project.security', reason: 'security is profile-owned' },
        { path: 'project.init', reason: 'profile allowProjectInit is false' },
        {
          path: 'project.services',
          reason: 'profile allowProjectServices is false',
        },
        {
          path: 'project.env[2] (NO_FORWARD)',
          reason:
            'host forwarding is not allowed by profile allowProjectEnvForward',
        },
        { path: 'project.env[3] (PATH)', reason: 'blocked project env key' },
      ],
      sources: {
        allowProject: 'profile',
        auth: 'profile',
        autoDetectMcp: 'profile',
        claudeArgs: 'profile',
        claudeMd: 'profile, and project CLAUDE.md (read by Claude itself)',
        env: 'profile entries, then eligible project entries (values never resolved)',
        git: 'profile',
        image: 'profile',
        init: 'profile',
        isolation: 'profile',
        network: 'profile (project values ignored)',
        permissions: 'profile',
        pluginIsolation: 'profile',
        plugins: 'profile',
        ports: 'profile',
        profile: 'selected profile directory',
        resources: 'profile (project values ignored)',
        security: 'profile (project values ignored)',
        services: 'profile',
        ssh: 'profile',
        state: 'profile',
        stateIsolation: 'profile',
      },
    });
    expect(
      explainProjectEnvEntry('SAFE_FORWARD', profile.allowProjectEnvForward),
    ).toEqual({ eligible: true, kind: 'forward', name: 'SAFE_FORWARD' });
    expect(explainProjectEnvEntry(`TOKEN=\${HOST_SECRET}`)).toEqual({
      disposition: 'rejected',
      eligible: false,
      name: 'TOKEN',
      reason: 'project env interpolation is not allowed',
    });
  });

  it('redacts every env literal regardless of key name, including service env', () => {
    expect(redactLiteral('public-but-literal')).toBe('<redacted>');
    expect(
      redactServiceEnv({
        db: { env: { MODE: 'quiet', PASSWORD: 'secret' }, image: 'db' },
      }),
    ).toEqual({
      db: {
        env: { MODE: '<redacted>', PASSWORD: '<redacted>' },
        image: 'db',
      },
    });
  });

  it('reports an override of init and claudeArgs only with the opt-in', () => {
    const sources = (allowed: boolean, value?: string[]) => {
      const { claudeArgs, init } = explainConfig(
        {
          ...profile,
          allowProjectClaudeArgs: allowed,
          allowProjectInit: allowed,
        },
        { ...project, claudeArgs: value, init: value, merge: 'override' },
      ).sources;
      return [init, claudeArgs];
    };
    expect(sources(false)).toEqual(['profile', 'profile']);
    expect(sources(false, ['x'])).toEqual(['profile', 'profile']);
    expect(sources(true)).toEqual([
      'project (empty override)',
      'project (empty override)',
    ]);
    expect(sources(true, ['x'])).toEqual([
      'project (override)',
      'project (override)',
    ]);
  });

  it('marks isolated project config wholly ignored', () => {
    expect(
      explainConfig({ ...profile, isolation: true }, project).ignored,
    ).toEqual([
      {
        path: '.ccpod.yml',
        reason: 'profile isolation disables project config',
      },
    ]);
  });
});
