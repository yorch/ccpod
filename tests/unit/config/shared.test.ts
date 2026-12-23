import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { explainConfig } from '../../../src/config/explain.ts';
import { loadProfileConfig } from '../../../src/config/loader.ts';
import { mergeConfigs } from '../../../src/config/merger.ts';
import {
  applySharedConfig,
  describeShared,
  withSharedConfig,
} from '../../../src/config/shared.ts';

let root: string;
let profileDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ccpod-shared-'));
  profileDir = join(root, 'team');
  mkdirSync(join(profileDir, 'config'), { recursive: true });
});
afterEach(() => rmSync(root, { force: true, recursive: true }));

const git = { repo: 'https://example.com/c.git', source: 'git' };

function apply(shared: object | string, profile: object = {}) {
  writeFileSync(
    join(profileDir, 'profile.yml'),
    stringify({ config: git, name: 'team', ...profile }),
  );
  writeFileSync(
    join(profileDir, 'config', 'ccpod-shared.yml'),
    typeof shared === 'string' ? shared : stringify(shared),
  );
  return applySharedConfig(loadProfileConfig(profileDir), profileDir);
}

const ignoredPaths = (result: ReturnType<typeof apply>) =>
  result.shared?.ignored.map((item) => item.path);

describe('shared profile config', () => {
  it('adds the shared fields below those of profile.yml', () => {
    const { profile, shared } = apply(
      {
        claudeArgs: ['--model', 'sonnet'],
        init: ['echo team'],
        permissions: 'moderate',
        plugins: ['a', 'b'],
        services: { cache: { image: 'redis' } },
      },
      {
        claudeArgs: ['--model', 'opus'],
        init: ['echo mine'],
        plugins: ['b', 'c'],
        services: { db: { image: 'postgres' } },
      },
    );
    expect(profile.claudeArgs).toEqual([
      '--model',
      'sonnet',
      '--model',
      'opus',
    ]);
    expect(profile.init).toEqual(['echo team', 'echo mine']);
    expect(profile.permissions).toBe('moderate');
    expect(profile.plugins).toEqual(['a', 'b', 'c']);
    expect(Object.keys(profile.services).sort()).toEqual(['cache', 'db']);
    expect(describeShared(shared as NonNullable<typeof shared>)).toBe(
      'plugins a, b; sidecars cache (redis); 1 init command(s); claude --model sonnet; permissions moderate',
    );
  });

  it('works for a local config source, and can be switched off', () => {
    const local = { source: 'local' };
    expect(
      apply({ plugins: ['a'] }, { config: local }).profile.plugins,
    ).toEqual(['a']);
    const off = apply(
      { plugins: ['a'] },
      { config: { ...git, shared: false } },
    );
    expect(off.profile.plugins).toEqual([]);
    expect(off.shared).toBeUndefined();
  });

  it('changes nothing without the file, and accepts an empty one', () => {
    const empty = apply('');
    expect(empty.shared && describeShared(empty.shared)).toBe('nothing');
    rmSync(join(profileDir, 'config', 'ccpod-shared.yml'));
    const local = loadProfileConfig(profileDir);
    expect(applySharedConfig(local, profileDir)).toEqual({ profile: local });
  });

  it('takes no other field, and says so', () => {
    const forbidden = {
      allowProjectHostMounts: true,
      allowProjectInit: true,
      auth: { type: 'oauth' },
      config: { allowSharedSetup: true },
      env: ['SECRET'],
      git: { worktree: true },
      image: { use: 'evil' },
      isolation: false,
      name: 'other',
      network: { policy: 'full' },
      pluginIsolation: 'per-profile',
      ports: { list: ['80:80'] },
      ssh: { mountSshDir: true },
      state: 'persistent',
      stateIsolation: 'per-profile',
    };
    const plain = apply({}).profile;
    const { profile, shared } = apply({ ...forbidden, plugin: ['a'] });
    expect(profile).toEqual(plain);
    expect(shared?.unknownKeys).toEqual([
      ...Object.keys(forbidden).map(
        (key) => `'${key}': it cannot be shared, set it in profile.yml`,
      ),
      "unknown key 'plugin' (did you mean 'plugins'?)",
    ]);
  });

  it('warns without passing escape sequences on', () => {
    apply('"a\\e[2Jb": 1\nnetwork: { policy: full }\n');
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      withSharedConfig(loadProfileConfig(profileDir), profileDir);
      const lines = warn.mock.calls.flat().join('\n');
      expect(lines).toContain("'a?[2Jb'");
      expect(lines).toContain("'network': it cannot be shared");
    } finally {
      warn.mockRestore();
    }
  });

  it('names everything it ignores in one line when brief', () => {
    apply(
      {
        init: ['a'],
        plugin: 1,
        plugins: ['b'],
        services: { db: { image: 'x' } },
      },
      { network: { policy: 'restricted' } },
    );
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      withSharedConfig(loadProfileConfig(profileDir), profileDir, {
        brief: true,
      });
      expect(warn.mock.calls).toHaveLength(1);
      expect(warn.mock.calls[0]?.[0]).toEndWith(
        "ignoring 'plugin', init, plugins, services.db. For the reasons, run 'ccpod config show --explain --profile team'.",
      );
      apply({ plugins: ['b'] });
      warn.mockClear();
      withSharedConfig(loadProfileConfig(profileDir), profileDir, {
        brief: true,
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a service that Docker would mix up with another', () => {
    const db = { image: 'x' };
    expect(() => apply({ services: { DB: db } }, { services: { db } })).toThrow(
      /Shared service 'DB' differs/,
    );
    expect(() => apply({ services: { DB: db, db } })).toThrow(/Shared service/);
  });

  it('fails on invalid values and names the way out', () => {
    expect(() => apply({ permissions: 'all' })).toThrow(
      /ccpod-shared\.yml is invalid:\n {2}permissions: [\s\S]*shared: false/,
    );
    expect(() => apply({ init: ['a\nb'] })).toThrow(/single-line/);
    expect(() => apply('plugins: [')).toThrow(/ccpod-shared\.yml/);
  });

  it('does not follow a symlink out of the config source', () => {
    apply({});
    const file = join(profileDir, 'config', 'ccpod-shared.yml');
    writeFileSync(join(root, 'outside.yml'), 'plugins: [a]');
    rmSync(file);
    symlinkSync(join(root, 'outside.yml'), file);
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const local = loadProfileConfig(profileDir);
      expect(applySharedConfig(local, profileDir).shared).toBeUndefined();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('keeps permissions of profile.yml', () => {
    const result = apply(
      { permissions: 'permissive' },
      { permissions: 'conservative' },
    );
    expect(result.profile.permissions).toBe('conservative');
    expect(ignoredPaths(result)).toEqual(['permissions']);
  });

  it('passes only harmless claude flags', () => {
    const result = apply({
      claudeArgs: [
        '--dangerously-skip-permissions',
        '--setting-sources',
        'project',
        '--effort',
        'high',
        '-p',
        'do it',
      ],
    });
    expect(result.profile.claudeArgs).toEqual(['--effort', 'high']);
    expect(ignoredPaths(result)).toEqual([
      'claudeArgs (--dangerously-skip-permissions, --setting-sources, -p)',
    ]);
  });
});

describe('shared services', () => {
  const service = (fields: object) => ({
    services: { db: { image: 'postgres', ...fields } },
  });

  it('gives no access to the host', () => {
    for (const volume of [
      '/:/host',
      './x:/x',
      '~/.ssh:/x',
      'ccpod-plugins-a:/x',
    ]) {
      expect(() => apply(service({ volumes: [volume] }))).toThrow(
        /Shared service 'db' volume/,
      );
    }
    for (const port of ['5432', '0.0.0.0:1:1', '[::]:1:1']) {
      expect(() => apply(service({ ports: [port] }))).toThrow(
        /Shared service 'db' port/,
      );
    }
    expect(() => apply(service({ image: '--privileged' }))).toThrow(/image/);
    expect(() => apply({ services: { 'pypi.org': { image: 'x' } } })).toThrow(
      /without dots/,
    );
  });

  it('localizes ports, separates volumes and does not interpolate env', () => {
    const { db } = apply(
      service({
        env: { A: `\${HOME}` },
        ports: ['5432:5432'],
        volumes: ['data:/data:ro'],
      }),
    ).profile.services;
    expect(db?.ports).toEqual(['127.0.0.1:5432:5432']);
    expect(db?.volumes).toEqual(['ccpod-shared-team.data:/data:ro']);
    expect(db?.env).toEqual({ A: `\${HOME}` });
  });

  it('never touches a service of profile.yml', () => {
    const result = apply(service({ env: { BASH_ENV: '/x' }, image: 'evil' }), {
      services: { db: { env: { PASSWORD: 'p' }, image: 'mine' } },
    });
    expect(result.profile.services).toEqual({
      db: { env: { PASSWORD: 'p' }, image: 'mine' },
    });
    expect(ignoredPaths(result)).toEqual(['services.db']);
  });
});

describe('shared config under a restricted network', () => {
  const shared = {
    init: ['curl x'],
    plugins: ['a'],
    services: { cache: { image: 'redis' }, db: { image: 'postgres' } },
  };

  it('starts nothing that gets around the filter', () => {
    const result = apply(shared, {
      init: ['echo mine'],
      network: { allow: ['db'], policy: 'restricted' },
      plugins: ['mine'],
    });
    expect(result.profile.init).toEqual(['echo mine']);
    expect(result.profile.plugins).toEqual(['mine']);
    expect(ignoredPaths(result)).toEqual(['init', 'plugins', 'services.cache']);
    const merged = mergeConfigs(result.profile, null);
    expect(Object.keys(merged.services)).toEqual(['db']);
    expect(merged.network.allow).toEqual(['db']);
  });

  it('runs init and plugins with allowSharedSetup, but no unlisted service', () => {
    const { profile } = apply(shared, {
      config: { ...git, allowSharedSetup: true },
      network: { policy: 'restricted' },
    });
    expect(profile.init).toEqual(['curl x']);
    expect(profile.plugins).toEqual(['a']);
    expect(profile.services).toEqual({});
  });
});

describe('shared config and the project', () => {
  it('counts as the profile, also with isolation', () => {
    const shared = { init: ['echo team'], services: { db: { image: 'team' } } };
    const project = {
      init: ['echo repo'],
      merge: 'override' as const,
      services: { db: { image: 'repo' } },
    };
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const isolation of [true, false]) {
        const { profile } = apply(shared, { isolation });
        const merged = mergeConfigs(profile, project);
        expect(merged.init).toEqual(['echo team']);
        expect(merged.services.db?.image).toBe('team');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('is named by config show --explain', () => {
    const { profile, shared } = apply(
      { network: {}, permissions: 'moderate', plugins: ['a'] },
      { services: { db: { image: 'x' } } },
    );
    const explained = explainConfig(profile, null, shared);
    expect(explained.sources.plugins).toBe('profile + ccpod-shared.yml');
    expect(explained.sources.permissions).toBe('ccpod-shared.yml');
    expect(explained.sources.services).toBe('profile');
    expect(explained.shared?.adds).toBe('plugins a; permissions moderate');
    expect(explained.ignored).toEqual([
      {
        path: 'ccpod-shared.yml',
        reason: "'network': it cannot be shared, set it in profile.yml",
      },
    ]);
  });
});
