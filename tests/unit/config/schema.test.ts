import { describe, expect, it } from 'bun:test';
import {
  profileConfigSchema,
  projectConfigSchema,
} from '../../../src/config/schema.ts';

describe('profileConfigSchema', () => {
  it('parses minimal valid profile', () => {
    const result = profileConfigSchema.safeParse({
      config: { path: '/tmp/config', source: 'local' },
      name: 'test',
    });
    expect(result.success).toBe(true);
  });

  it('applies defaults', () => {
    const result = profileConfigSchema.parse({
      config: { source: 'local' },
      name: 'test',
    });
    expect(result.state).toBe('ephemeral');
    expect(result.stateIsolation).toBe('per-profile');
    expect(result.pluginIsolation).toBe('per-project');
    expect(result.security).toEqual({ privileges: 'minimal' });
    expect(result.resources).toEqual({ pids: 4096 });
    expect(result.ssh.agentForward).toBe(true);
    expect(result.network.policy).toBe('full');
    expect(result.network.filter).toBe('address');
    expect(result.ports.autoDetectMcp).toBe(true);
  });

  it('checks network.filter: hostname', () => {
    const issues = (network: object) =>
      profileConfigSchema
        .safeParse({ config: { source: 'local' }, name: 'test', network })
        .error?.issues.map((i) => i.path.join('.')) ?? [];
    const allow = ['*.example.com', 'example.com:8443', '10.0.0.0/8'];
    expect(issues({ allow, filter: 'hostname', policy: 'restricted' })).toEqual(
      [],
    );
    expect(issues({ filter: 'hostname' })).toEqual(['network.filter']);
    expect(
      issues({
        allow: ['ok.com', 'https://example.com'],
        filter: 'hostname',
        policy: 'restricted',
      }),
    ).toEqual(['network.allow.1']);
    // Not checked for the default filter, which existing profiles use.
    expect(issues({ allow: ['a b'], policy: 'restricted' })).toEqual([]);
  });

  it('accepts stateIsolation: per-project', () => {
    const result = profileConfigSchema.parse({
      config: { source: 'local' },
      name: 'test',
      stateIsolation: 'per-project',
    });
    expect(result.stateIsolation).toBe('per-project');
  });

  it('rejects invalid stateIsolation value', () => {
    const result = profileConfigSchema.safeParse({
      config: { source: 'local' },
      name: 'test',
      stateIsolation: 'per-namespace',
    });
    expect(result.success).toBe(false);
  });

  it('rejects unknown source', () => {
    const result = profileConfigSchema.safeParse({
      config: { source: 'ftp' },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });

  it('requires a repo when config source is git', () => {
    const result = profileConfigSchema.safeParse({
      config: { source: 'git' },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });
});

describe('resources', () => {
  const parse = (resources: unknown) =>
    profileConfigSchema.safeParse({
      config: { source: 'local' },
      name: 'test',
      resources,
    });

  it('accepts what Docker does, with a unit', () => {
    for (const memory of ['512m', '4g', '4GB', '1.5g', '0.5g']) {
      expect(parse({ memory }).success).toBe(true);
    }
    expect(parse({ cpus: 0.5, pids: 500 }).success).toBe(true);
  });

  it('limits only processes by default, and lets a profile turn that off', () => {
    expect(parse(undefined).data?.resources).toEqual({ pids: 4096 });
    expect(parse({ cpus: 1 }).data?.resources).toEqual({ cpus: 1, pids: 4096 });
    expect(parse({ pids: 'unlimited' }).data?.resources.pids).toBe('unlimited');
  });

  it('rejects values that Docker reads as something else or as unlimited', () => {
    for (const bad of [
      { memory: 4 },
      { memory: '4' },
      { memory: '0g' },
      { memory: '0.0m' },
      { memory: '4g --privileged' },
      { cpus: 0 },
      { cpus: '2' },
      { pids: 0 },
      { pids: -1 },
      { pids: 100.5 },
    ]) {
      expect(parse(bad).success).toBe(false);
    }
    expect(parse({ memory: 4 }).error?.issues[0]?.message).toContain(
      'such as 512m or 4g',
    );
  });
});

describe('serviceConfigSchema fields', () => {
  it('keeps dependency fields and defaults readiness timeout to 60 seconds', () => {
    const result = profileConfigSchema.parse({
      config: { source: 'local' },
      name: 'test',
      services: {
        api: { dependsOn: ['db'], image: 'api:latest', ready: {} },
        db: { image: 'db:latest' },
      },
    });
    expect(result.services.api.dependsOn).toEqual(['db']);
    expect(result.services.api.ready?.timeoutSeconds).toBe(60);
    expect(result.services.db.ready).toBeUndefined();
  });

  it('bounds readiness timeout to integer seconds from 1 through 3600', () => {
    for (const timeoutSeconds of [0, 3601, 1.5]) {
      expect(
        profileConfigSchema.safeParse({
          config: { source: 'local' },
          name: 'test',
          services: { db: { image: 'db', ready: { timeoutSeconds } } },
        }).success,
      ).toBe(false);
    }
    expect(
      profileConfigSchema.safeParse({
        config: { source: 'local' },
        name: 'test',
        services: { db: { image: 'db', ready: { timeoutSeconds: 3600 } } },
      }).success,
    ).toBe(true);
  });
});

describe('projectConfigSchema', () => {
  it('parses empty project config', () => {
    const result = projectConfigSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it('defaults merge to deep', () => {
    const result = projectConfigSchema.parse({});
    expect(result.merge).toBe('deep');
  });
});

describe('profileConfigSchema git ref/repo validation', () => {
  it('rejects ref starting with "-"', () => {
    const result = profileConfigSchema.safeParse({
      config: {
        ref: '--upload-pack=touch /tmp/pwn',
        repo: 'https://example.com/r.git',
        source: 'git',
      },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });

  it('rejects ref containing ".."', () => {
    const result = profileConfigSchema.safeParse({
      config: {
        ref: '../etc',
        repo: 'https://example.com/r.git',
        source: 'git',
      },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });

  it('rejects ref with shell metacharacters', () => {
    const result = profileConfigSchema.safeParse({
      config: {
        ref: 'main; rm -rf /',
        repo: 'https://example.com/r.git',
        source: 'git',
      },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });

  it('rejects repo starting with "-"', () => {
    const result = profileConfigSchema.safeParse({
      config: {
        ref: 'main',
        repo: '-oProxyCommand=touch /tmp/pwn',
        source: 'git',
      },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });

  it('rejects repo with unsupported scheme', () => {
    const result = profileConfigSchema.safeParse({
      config: {
        ref: 'main',
        repo: 'file:///etc/passwd',
        source: 'git',
      },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });

  it('accepts https, ssh, git, and scp-style URLs', () => {
    for (const repo of [
      'https://github.com/foo/bar.git',
      'http://example.com/r.git',
      'ssh://git@example.com/foo.git',
      'git://example.com/foo.git',
      'git@github.com:foo/bar.git',
    ]) {
      const result = profileConfigSchema.safeParse({
        config: { ref: 'main', repo, source: 'git' },
        name: 'test',
      });
      expect(result.success).toBe(true);
    }
  });
});

describe('profileConfigSchema auth.keyFile', () => {
  it('accepts ~/.ccpod/credentials/... paths', () => {
    const result = profileConfigSchema.safeParse({
      auth: {
        keyEnv: 'ANTHROPIC_API_KEY',
        keyFile: '~/.ccpod/credentials/default/api_key',
        type: 'api-key',
      },
      config: { source: 'local' },
      name: 'test',
    });
    expect(result.success).toBe(true);
  });

  it('rejects keyFile outside ~/.ccpod', () => {
    const result = profileConfigSchema.safeParse({
      auth: {
        keyEnv: 'ANTHROPIC_API_KEY',
        keyFile: '/etc/shadow',
        type: 'api-key',
      },
      config: { source: 'local' },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });

  it('rejects keyFile with a directory whose name only shares the ~/.ccpod prefix', () => {
    const result = profileConfigSchema.safeParse({
      auth: {
        keyEnv: 'ANTHROPIC_API_KEY',
        keyFile: '~/.ccpod-evil/key',
        type: 'api-key',
      },
      config: { source: 'local' },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });

  it('rejects keyFile containing ".."', () => {
    const result = profileConfigSchema.safeParse({
      auth: {
        keyEnv: 'ANTHROPIC_API_KEY',
        keyFile: '~/.ccpod/credentials/../../etc/passwd',
        type: 'api-key',
      },
      config: { source: 'local' },
      name: 'test',
    });
    expect(result.success).toBe(false);
  });
});

describe('service validation', () => {
  const base = { config: { source: 'local' }, name: 'test' };
  it('rejects an image starting with a dash', () => {
    expect(
      profileConfigSchema.safeParse({
        ...base,
        services: { db: { image: '--privileged' } },
      }).success,
    ).toBe(false);
  });
  it('rejects bad service names', () => {
    for (const k of ['-x', 'a b', '../x', '']) {
      expect(
        profileConfigSchema.safeParse({
          ...base,
          services: { [k]: { image: 'alpine' } },
        }).success,
      ).toBe(false);
    }
    expect(
      profileConfigSchema.safeParse({
        ...base,
        services: { 'db.1_x-y': { image: 'alpine' } },
      }).success,
    ).toBe(true);
  });
});
