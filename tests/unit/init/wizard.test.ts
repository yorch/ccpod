import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as yamlParse } from 'yaml';
import {
  type ProfileConfigInput,
  profileConfigSchema,
} from '../../../src/config/schema.ts';
import { defaultAllowedHosts } from '../../../src/init/allowed-hosts.ts';
import {
  buildAnnotatedProfileYaml,
  writeValidatedProfile,
  yamlQuote,
} from '../../../src/init/profile-yaml.ts';

const baseProfile: ProfileConfigInput = {
  auth: { keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' },
  config: {
    path: '/home/user/.ccpod/profiles/default/config',
    source: 'local',
  },
  env: [],
  image: { use: 'ghcr.io/yorch/ccpod:latest' },
  init: [],
  name: 'default',
  network: { allow: [], policy: 'full' },
  plugins: [],
  ports: { autoDetectMcp: true, list: [] },
  services: {},
  ssh: { agentForward: true, mountSshDir: false },
  state: 'ephemeral',
};

describe('yamlQuote()', () => {
  it('quotes plain strings as valid YAML scalars', () => {
    expect(yamlQuote('simple')).toBe('"simple"');
    expect(yamlQuote('api-key')).toBe('"api-key"');
    expect(yamlQuote('ANTHROPIC_API_KEY')).toBe('"ANTHROPIC_API_KEY"');
  });

  it('quotes strings with spaces', () => {
    expect(yamlQuote('path with spaces')).toBe('"path with spaces"');
  });

  it('quotes strings with YAML special chars', () => {
    expect(yamlQuote('ghcr.io/yorch/ccpod:latest')).toBe(
      '"ghcr.io/yorch/ccpod:latest"',
    );
    expect(yamlQuote('key: value')).toBe('"key: value"');
    expect(yamlQuote('[array]')).toBe('"[array]"');
  });

  it('escapes embedded double quotes', () => {
    expect(yamlQuote('say "hello"')).toBe('"say \\"hello\\""');
  });

  it('escapes backslashes when quoting is triggered', () => {
    // space triggers quoting; backslash in value must be double-escaped
    expect(yamlQuote('C:\\path with spaces')).toBe('"C:\\\\path with spaces"');
    // colon triggers quoting; backslash must be escaped before quote-escaping
    expect(yamlQuote('key: C:\\value')).toBe('"key: C:\\\\value"');
  });

  it('quotes strings starting with YAML indicator characters', () => {
    expect(yamlQuote('!important')).toBe('"!important"');
    expect(yamlQuote('*alias')).toBe('"*alias"');
    expect(yamlQuote('-flag')).toBe('"-flag"');
  });

  it('round-trips multiline and YAML-typed scalar text', () => {
    for (const value of [
      'true',
      'null',
      '001',
      'a\\nb',
      '#comment',
      'TOKEN #comment',
      'TOKEN\\nauth: { keyEnv: INJECTED }',
    ]) {
      expect(yamlParse(`value: ${yamlQuote(value)}`).value).toBe(value);
    }
  });
});

describe('buildAnnotatedProfileYaml()', () => {
  it('quotes keyEnv as a YAML scalar so comments and newlines cannot inject fields', () => {
    for (const keyEnv of [
      'TOKEN #comment',
      'TOKEN\\nauth: { keyEnv: INJECTED }',
    ]) {
      const yaml = buildAnnotatedProfileYaml({
        ...baseProfile,
        auth: { keyEnv, type: 'api-key' },
      });
      const parsed = yamlParse(yaml);
      expect(parsed.auth.keyEnv).toBe(keyEnv);
      expect(parsed.auth.type).toBe('api-key');
      expect(parsed.auth.injected).toBeUndefined();
      expect(profileConfigSchema.parse(parsed).auth.keyEnv).toBe(keyEnv);
    }
  });

  it('produces valid YAML that round-trips through the parser', () => {
    const yaml = buildAnnotatedProfileYaml(baseProfile);
    expect(() => yamlParse(yaml)).not.toThrow();
    const parsed = yamlParse(yaml);
    expect(parsed.name).toBe('default');
    expect(parsed.auth.type).toBe('api-key');
    expect(parsed.auth.keyEnv).toBe('ANTHROPIC_API_KEY');
    expect(parsed.config.source).toBe('local');
    expect(parsed.state).toBe('ephemeral');
    expect(parsed.network.policy).toBe('full');
    expect(parsed.ports.autoDetectMcp).toBe(true);
    expect(parsed.ssh.agentForward).toBe(true);
    expect(parsed.ssh.mountSshDir).toBe(false);
    expect(parsed.security.privileges).toBe('minimal');
    expect(parsed.resources).toBeUndefined();
  });

  it('includes comments for every section', () => {
    const yaml = buildAnnotatedProfileYaml(baseProfile);
    const lines = yaml.split('\n');
    for (const keyword of [
      'name:',
      'auth:',
      'config:',
      'env:',
      'image:',
      'network:',
      'ports:',
      'services:',
      'ssh:',
      'state:',
    ]) {
      const keyLineIdx = lines.findIndex(
        (l) => l === keyword || l.startsWith(`${keyword} `),
      );
      expect(keyLineIdx).toBeGreaterThan(0);
      // At least one of the preceding non-empty lines must be a comment
      const precedingLines = lines
        .slice(0, keyLineIdx)
        .filter((l) => l.trim() !== '');
      const lastPreceding = precedingLines[precedingLines.length - 1] ?? '';
      expect(lastPreceding.trimStart().startsWith('#')).toBe(true);
    }
  });

  describe('auth variants', () => {
    it('renders api-key with keyEnv', () => {
      const yaml = buildAnnotatedProfileYaml(baseProfile);
      expect(yaml).toContain('type: api-key');
      expect(yaml).toContain('keyEnv: "ANTHROPIC_API_KEY"');
      expect(yaml).not.toContain('keyFile');
    });

    it('renders api-key with keyFile', () => {
      const profile: ProfileConfigInput = {
        ...baseProfile,
        auth: { keyFile: '~/.ccpod/credentials/default/key', type: 'api-key' },
      };
      const yaml = buildAnnotatedProfileYaml(profile);
      expect(yaml).toContain('type: api-key');
      expect(yaml).toContain('keyFile:');
      expect(yaml).not.toContain('keyEnv');
    });

    it('renders viaProxy', () => {
      const yaml = buildAnnotatedProfileYaml({
        ...baseProfile,
        auth: { keyEnv: 'K', type: 'api-key', viaProxy: true },
      });
      expect(profileConfigSchema.parse(yamlParse(yaml)).auth).toEqual({
        keyEnv: 'K',
        type: 'api-key',
        viaProxy: true,
      });
    });

    it('renders oauth without key fields', () => {
      const profile: ProfileConfigInput = {
        ...baseProfile,
        auth: { type: 'oauth' },
      };
      const yaml = buildAnnotatedProfileYaml(profile);
      expect(yaml).toContain('type: oauth');
      expect(yaml).not.toContain('keyEnv');
      expect(yaml).not.toContain('keyFile');
    });
  });

  describe('config source variants', () => {
    it('renders local source with path', () => {
      const yaml = buildAnnotatedProfileYaml(baseProfile);
      expect(yaml).toContain('source: local');
      expect(yaml).toContain('  path:');
      expect(yaml).not.toContain('\n  repo:');
      expect(yaml).not.toContain('\n  ref:');
    });

    it('renders git source with repo, ref, sync', () => {
      const profile: ProfileConfigInput = {
        ...baseProfile,
        config: {
          ref: 'main',
          repo: 'https://github.com/org/config',
          source: 'git',
          sync: 'daily',
        },
      };
      const yaml = buildAnnotatedProfileYaml(profile);
      expect(yaml).toContain('source: git');
      expect(yaml).toContain('repo:');
      expect(yaml).toContain('ref: "main"');
      expect(yaml).toContain('sync: daily');
      expect(yaml).not.toContain('path:');
      const parsed = yamlParse(yaml);
      expect(parsed.config.source).toBe('git');
      expect(parsed.config.repo).toBe('https://github.com/org/config');
      expect(parsed.config.ref).toBe('main');
      expect(parsed.config.sync).toBe('daily');
      expect(parsed.config.path).toBeUndefined();
    });
  });

  it('renders restricted network policy', () => {
    const profile: ProfileConfigInput = {
      ...baseProfile,
      network: { allow: [], policy: 'restricted' },
    };
    const yaml = buildAnnotatedProfileYaml(profile);
    expect(yaml).toContain('policy: restricted');
  });

  it('writes the allow-list, with comments and in order', () => {
    const allow = [
      ...defaultAllowedHosts({ type: 'proxy' }),
      '*.example.com',
      '[2001:db8::1]:8443',
      '10.0.0.0/8',
    ];
    const network = {
      allow,
      filter: 'hostname',
      policy: 'restricted',
    } as const;
    const yaml = buildAnnotatedProfileYaml({ ...baseProfile, network });
    expect(profileConfigSchema.parse(yamlParse(yaml)).network).toEqual({
      ...network,
      allow,
    });
    expect(yaml).toContain('    # Python: pip, uv\n    - "pypi.org"\n');
    // Wildcards mean nothing to `filter: address`.
    expect(defaultAllowedHosts(undefined).join()).not.toContain('*');
  });

  it('renders persistent state', () => {
    const profile: ProfileConfigInput = { ...baseProfile, state: 'persistent' };
    const yaml = buildAnnotatedProfileYaml(profile);
    expect(yaml).toContain('state: persistent');
  });

  it('quotes image refs containing colons', () => {
    const yaml = buildAnnotatedProfileYaml(baseProfile);
    expect(yaml).toContain('"ghcr.io/yorch/ccpod:latest"');
  });

  it('does not create or overwrite files when generated profile validation fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'ccpod-invalid-profile-'));
    const profileDir = join(root, 'profile');
    const invalid = {
      ...baseProfile,
      auth: { keyFile: '/outside/private-key', type: 'api-key' },
    } as ProfileConfigInput;
    try {
      expect(() => writeValidatedProfile(profileDir, invalid)).toThrow();
      expect(existsSync(profileDir)).toBe(false);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('validates the full generated profile and uses schema-compliant keyFile paths', () => {
    const profile: ProfileConfigInput = {
      ...baseProfile,
      auth: {
        keyFile: '~/.ccpod/credentials/default/api_key',
        type: 'api-key',
      },
    };
    const serialized = buildAnnotatedProfileYaml(profile);
    expect(profileConfigSchema.parse(yamlParse(serialized)).auth.keyFile).toBe(
      profile.auth.keyFile,
    );
  });

  it('ends with a trailing newline', () => {
    const yaml = buildAnnotatedProfileYaml(baseProfile);
    expect(yaml.endsWith('\n')).toBe(true);
  });
});
