import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify as yamlStringify } from 'yaml';
import {
  findProjectConfig,
  findProjectRoot,
  getConfigSourceDir,
  loadProfileConfig,
  loadProjectConfig,
  resolveConfigPath,
} from '../../../src/config/loader.ts';

let tmpDir: string;
beforeEach(() => {
  tmpDir = mkdtempSync(`${tmpdir()}/ccpod-test-`);
});
afterEach(() => {
  rmSync(tmpDir, { force: true, recursive: true });
});

describe('loadProfileConfig', () => {
  it('parses a valid profile.yml', () => {
    const dir = join(tmpDir, 'myprod');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'profile.yml'),
      yamlStringify({
        config: { path: '/tmp/cfg', source: 'local' },
        name: 'myprod',
      }),
    );
    const profile = loadProfileConfig(dir);
    expect(profile.name).toBe('myprod');
    expect(profile.config.source).toBe('local');
    expect(profile.state).toBe('ephemeral'); // default applied
    expect(profile.ssh.agentForward).toBe(true); // default applied
  });

  // Profile directories are named after the profile (the loader treats the
  // directory name as the profile's identity).
  const writeNamedProfile = (name: string, config: object): string => {
    const dir = join(tmpDir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'profile.yml'),
      yamlStringify({ config: { source: 'local', ...config }, name }),
    );
    return dir;
  };

  it('expands a leading ~ in config.path', () => {
    const dir = writeNamedProfile('tilde', { path: '~/.my-claude-config' });
    expect(loadProfileConfig(dir).config.path).toBe(
      join(homedir(), '.my-claude-config'),
    );
  });

  it('expands a bare ~ in config.path', () => {
    const dir = writeNamedProfile('tilde', { path: '~' });
    expect(loadProfileConfig(dir).config.path).toBe(homedir());
  });

  it('leaves absolute config.path values unchanged', () => {
    const dir = writeNamedProfile('p', { path: '/tmp/cfg' });
    expect(loadProfileConfig(dir).config.path).toBe('/tmp/cfg');
  });

  it('resolves relative config.path values against the profile dir, never cwd', () => {
    for (const path of ['rel/cfg', '~other/cfg']) {
      const dir = writeNamedProfile('p', { path });
      expect(loadProfileConfig(dir).config.path).toBe(join(dir, path));
    }
  });

  it('uses the directory name when profile.yml declares a different name', () => {
    const dir = join(tmpDir, 'work');
    mkdirSync(dir);
    writeFileSync(
      join(dir, 'profile.yml'),
      yamlStringify({
        config: { path: '/tmp/cfg', source: 'local' },
        name: 'default', // copied from another profile, never edited
      }),
    );
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(loadProfileConfig(dir).name).toBe('work');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('throws when profile.yml is missing', () => {
    expect(() => loadProfileConfig(tmpDir)).toThrow(/Profile not found/);
  });
});

describe('findProjectConfig', () => {
  it('finds .ccpod.yml in the start directory', () => {
    writeFileSync(join(tmpDir, '.ccpod.yml'), 'merge: deep');
    expect(findProjectConfig(tmpDir)).toBe(
      join(realpathSync(tmpDir), '.ccpod.yml'),
    );
  });

  it('walks up to find .ccpod.yml in a parent directory', () => {
    const child = join(tmpDir, 'sub', 'deep');
    mkdirSync(child, { recursive: true });
    writeFileSync(join(tmpDir, '.ccpod.yml'), 'merge: deep');
    expect(findProjectConfig(child)).toBe(
      join(realpathSync(tmpDir), '.ccpod.yml'),
    );
  });

  it('returns null when no .ccpod.yml found', () => {
    const child = join(tmpDir, 'sub');
    mkdirSync(child);
    expect(findProjectConfig(child)).toBeNull();
  });

  it('does not walk above the user home directory', () => {
    // The walk stops at $HOME — a .ccpod.yml in a subdirectory of $HOME is
    // found by a deeper child, but the walk never goes above $HOME.
    const os = require('node:os');
    const home = realpathSync(os.homedir());
    const testRoot = join(home, '.ccpod-test-loader-boundary');
    const child = join(testRoot, 'sub', 'deep');
    mkdirSync(child, { recursive: true });
    try {
      writeFileSync(join(testRoot, '.ccpod.yml'), 'merge: deep');
      expect(findProjectConfig(child)).toBe(join(testRoot, '.ccpod.yml'));
    } finally {
      rmSync(testRoot, { force: true, recursive: true });
    }
  });
});

describe('loadProjectConfig', () => {
  it('returns null when no .ccpod.yml found', () => {
    expect(loadProjectConfig(tmpDir)).toBeNull();
  });

  it('parses a valid .ccpod.yml', () => {
    writeFileSync(
      join(tmpDir, '.ccpod.yml'),
      yamlStringify({ merge: 'override', profile: 'custom' }),
    );
    const cfg = loadProjectConfig(tmpDir);
    expect(cfg).not.toBeNull();
    expect(cfg?.profile).toBe('custom');
    expect(cfg?.merge).toBe('override');
  });

  it('applies defaults for omitted fields', () => {
    writeFileSync(join(tmpDir, '.ccpod.yml'), '{}');
    const cfg = loadProjectConfig(tmpDir);
    expect(cfg?.merge).toBe('deep');
  });

  it('rejects a symlink .ccpod.yml pointing outside the project', () => {
    const target = mkdtempSync(join(tmpdir(), 'ccpod-symlink-target-'));
    writeFileSync(join(target, 'secret.yml'), 'stolen: true');
    symlinkSync(join(target, 'secret.yml'), join(tmpDir, '.ccpod.yml'));
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (msg: string) => warnings.push(msg);
    try {
      expect(loadProjectConfig(tmpDir)).toBeNull();
    } finally {
      console.warn = original;
    }
    expect(warnings.some((w) => /symlink/i.test(w))).toBe(true);
    rmSync(target, { force: true, recursive: true });
  });
});

describe('empty yaml files', () => {
  it('throws a clear error for an empty profile.yml', () => {
    const dir = join(tmpDir, 'empty');
    mkdirSync(dir);
    writeFileSync(join(dir, 'profile.yml'), '');
    expect(() => loadProfileConfig(dir)).toThrow(/profile.yml is empty/);
  });
  it('treats an empty .ccpod.yml as an empty config', () => {
    const dir = join(tmpDir, 'proj');
    mkdirSync(dir);
    writeFileSync(join(dir, '.ccpod.yml'), '# nothing\n');
    expect(() => loadProjectConfig(dir)).not.toThrow();
  });
});

describe('getConfigSourceDir', () => {
  it('uses config/ for git and for local profiles that have one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ccpod-src-'));
    try {
      const local = { config: { source: 'local' as const } };
      const git = { config: { source: 'git' as const } };
      expect(getConfigSourceDir(local, dir)).toBe(dir);
      expect(getConfigSourceDir(git, dir)).toBe(join(dir, 'config'));
      mkdirSync(join(dir, 'config'));
      expect(getConfigSourceDir(local, dir)).toBe(join(dir, 'config'));
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it('expands {{profile_dir}}', () => {
    expect(resolveConfigPath('{{profile_dir}}/config', '/p/x')).toBe(
      '/p/x/config',
    );
  });
});

describe('findProjectRoot', () => {
  it('is the directory of the .ccpod.yml that applies, else cwd', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ccpod-root-')));
    const sub = join(root, 'packages', 'a');
    mkdirSync(sub, { recursive: true });
    try {
      expect(findProjectRoot(sub)).toBe(sub);
      writeFileSync(join(root, '.ccpod.yml'), '');
      expect(findProjectRoot(sub)).toBe(root);
      expect(findProjectRoot(root)).toBe(root);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('does not go above a git repository nested in a workspace', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ccpod-ws-')));
    const repo = join(root, 'thirdparty');
    mkdirSync(join(repo, '.git'), { recursive: true });
    mkdirSync(join(repo, 'src'));
    writeFileSync(join(root, '.ccpod.yml'), '');
    try {
      expect(findProjectRoot(repo)).toBe(repo);
      expect(findProjectRoot(join(repo, 'src'))).toBe(repo);
      expect(findProjectConfig(repo)).toBe(join(root, '.ccpod.yml'));
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('never mounts the home directory because of a ~/.ccpod.yml', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'ccpod-home-')));
    const project = join(home, 'code', 'app');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(home, '.ccpod.yml'), '');
    const script = `import { findProjectRoot } from ${JSON.stringify(
      join(import.meta.dir, '../../../src/config/loader.ts'),
    )}; console.log(findProjectRoot(${JSON.stringify(project)}));`;
    try {
      const result = Bun.spawnSync([process.execPath, '-e', script], {
        env: { ...process.env, HOME: home },
      });
      expect(result.stdout.toString().trim()).toBe(project);
    } finally {
      rmSync(home, { force: true, recursive: true });
    }
  });
});

describe('getConfigSourceDir without config.path', () => {
  it('uses legacy files beside profile.yml until config/ has content', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ccpod-legacy-'));
    const source = () =>
      getConfigSourceDir({ config: { source: 'local' } } as never, dir);
    const original = console.warn;
    const warnings: string[] = [];
    console.warn = (line: string) => warnings.push(line);
    try {
      mkdirSync(join(dir, 'config'));
      expect(source()).toBe(join(dir, 'config'));
      writeFileSync(join(dir, 'settings.json'), '{}');
      expect(source()).toBe(dir);
      expect(warnings).toEqual([]);
      writeFileSync(join(dir, 'config', 'CLAUDE.md'), 'x');
      expect(source()).toBe(join(dir, 'config'));
      expect(warnings.join()).toContain('ignoring settings.json');
    } finally {
      console.warn = original;
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
