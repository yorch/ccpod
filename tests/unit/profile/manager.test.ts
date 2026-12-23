import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteProfile,
  ensureCcpodDirs,
  getCredentialsDir,
  getProfileDir,
  listProfiles,
  profileExists,
  projectStatus,
  resolveProfileDockerfile,
  retireConfigDir,
  updateProfileDockerfile,
  updateProfileImage,
} from '../../../src/profile/manager.ts';
import { recordProject } from '../../../src/profile/project-logins.ts';

let testBase: string;

beforeEach(() => {
  testBase = mkdtempSync(join(tmpdir(), 'ccpod-manager-test-'));
  process.env.CCPOD_TEST_DIR = testBase;
});

afterEach(() => {
  delete process.env.CCPOD_TEST_DIR;
  rmSync(testBase, { force: true, recursive: true });
});

function makeProfile(name: string): void {
  const dir = join(testBase, 'profiles', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'profile.yml'), `name: ${name}\n`);
}

describe('profileExists', () => {
  it('returns false when profile dir absent', () => {
    expect(profileExists('missing')).toBe(false);
  });

  it('returns false when dir exists but profile.yml absent', () => {
    mkdirSync(join(testBase, 'profiles', 'empty'), { recursive: true });
    expect(profileExists('empty')).toBe(false);
  });

  it('returns true when profile.yml present', () => {
    makeProfile('myprofile');
    expect(profileExists('myprofile')).toBe(true);
  });
});

describe('listProfiles', () => {
  it('returns empty array when profiles dir absent', () => {
    expect(listProfiles()).toEqual([]);
  });

  it('returns empty array when profiles dir is empty', () => {
    mkdirSync(join(testBase, 'profiles'), { recursive: true });
    expect(listProfiles()).toEqual([]);
  });

  it('filters out entries without profile.yml', () => {
    mkdirSync(join(testBase, 'profiles', 'no-yml'), { recursive: true });
    makeProfile('valid');
    expect(listProfiles()).toEqual(['valid']);
  });

  it('returns all valid profile names', () => {
    makeProfile('alpha');
    makeProfile('beta');
    expect(listProfiles().sort()).toEqual(['alpha', 'beta']);
  });
});

describe('deleteProfile', () => {
  it('throws when profile does not exist', () => {
    expect(() => deleteProfile('ghost')).toThrow('Profile not found: ghost');
  });

  it('removes profile dir on success', () => {
    makeProfile('todelete');
    deleteProfile('todelete');
    expect(existsSync(join(testBase, 'profiles', 'todelete'))).toBe(false);
  });

  it('removes credentials, state and project records when they exist', () => {
    makeProfile('todelete');
    recordProject('todelete', testBase);
    recordProject('other', testBase);
    mkdirSync(join(testBase, 'credentials', 'todelete'), { recursive: true });
    mkdirSync(join(testBase, 'state', 'todelete'), { recursive: true });
    deleteProfile('todelete');
    expect(existsSync(join(testBase, 'credentials', 'todelete'))).toBe(false);
    expect(existsSync(join(testBase, 'state', 'todelete'))).toBe(false);
    expect(readdirSync(join(testBase, 'projects'))).toEqual(['other']);
  });
});

describe('getProfileDir', () => {
  it('returns path under profiles dir', () => {
    const dir = getProfileDir('myprofile');
    expect(dir).toBe(join(testBase, 'profiles', 'myprofile'));
  });
});

describe('getCredentialsDir', () => {
  it('creates dir if absent and returns path', () => {
    const dir = getCredentialsDir('myprofile');
    expect(existsSync(dir)).toBe(true);
    expect(dir).toBe(join(testBase, 'credentials', 'myprofile'));
  });

  it('returns same path if dir already exists', () => {
    const first = getCredentialsDir('myprofile');
    const second = getCredentialsDir('myprofile');
    expect(first).toBe(second);
  });
});

describe('ensureCcpodDirs', () => {
  it('creates profiles and credentials dirs', () => {
    ensureCcpodDirs();
    expect(existsSync(join(testBase, 'profiles'))).toBe(true);
    expect(existsSync(join(testBase, 'credentials'))).toBe(true);
  });

  it('does not throw if dirs already exist', () => {
    ensureCcpodDirs();
    expect(() => ensureCcpodDirs()).not.toThrow();
  });

  it('creates base dir with 0o700 permissions', () => {
    ensureCcpodDirs();
    const mode = statSync(testBase).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  it('tightens pre-existing base dir to 0o700', () => {
    // Simulate a pre-existing base dir created with looser perms (e.g. by
    // a prior version of ccpod that relied on umask).
    mkdirSync(testBase, { mode: 0o755, recursive: true });
    chmodSync(testBase, 0o755);
    ensureCcpodDirs();
    const mode = statSync(testBase).mode & 0o777;
    expect(mode).toBe(0o700);
  });
});

describe('updateProfileImage', () => {
  it('throws when profile does not exist', () => {
    expect(() => updateProfileImage('ghost', 'myimage:latest')).toThrow(
      'Profile not found: ghost',
    );
  });

  it('sets image.use in profile.yml', () => {
    makeProfile('p1');
    updateProfileImage('p1', 'ghcr.io/custom:v2');
    const content = readFileSync(
      join(testBase, 'profiles', 'p1', 'profile.yml'),
      'utf8',
    );
    expect(content).toContain('use: ghcr.io/custom:v2');
  });

  it('preserves existing keys when updating image.use', () => {
    makeProfile('p1');
    updateProfileImage('p1', 'img:v1');
    updateProfileDockerfile('p1', '/path/to/Dockerfile');
    updateProfileImage('p1', 'img:v2');
    const content = readFileSync(
      join(testBase, 'profiles', 'p1', 'profile.yml'),
      'utf8',
    );
    expect(content).toContain('use: img:v2');
    expect(content).toContain('dockerfile: /path/to/Dockerfile');
  });
});

describe('updateProfileDockerfile', () => {
  it('throws when profile does not exist', () => {
    expect(() => updateProfileDockerfile('ghost', '/path/Dockerfile')).toThrow(
      'Profile not found: ghost',
    );
  });

  it('sets image.dockerfile in profile.yml', () => {
    makeProfile('p1');
    updateProfileDockerfile('p1', '/home/user/.ccpod/profiles/p1/Dockerfile');
    const content = readFileSync(
      join(testBase, 'profiles', 'p1', 'profile.yml'),
      'utf8',
    );
    expect(content).toContain(
      'dockerfile: /home/user/.ccpod/profiles/p1/Dockerfile',
    );
  });

  it('preserves existing image.use when setting dockerfile', () => {
    makeProfile('p1');
    updateProfileImage('p1', 'myimage:latest');
    updateProfileDockerfile('p1', '/path/Dockerfile');
    const content = readFileSync(
      join(testBase, 'profiles', 'p1', 'profile.yml'),
      'utf8',
    );
    expect(content).toContain('use: myimage:latest');
    expect(content).toContain('dockerfile: /path/Dockerfile');
  });
});

describe('resolveProfileDockerfile', () => {
  it('anchors relative paths at the profile dir, not the cwd', () => {
    expect(resolveProfileDockerfile('Dockerfile', 'work')).toBe(
      join(testBase, 'profiles', 'work', 'Dockerfile'),
    );
  });

  it('expands {{profile_dir}} and keeps absolute paths as-is', () => {
    expect(
      resolveProfileDockerfile('{{profile_dir}}/images/Dockerfile', 'work'),
    ).toBe(join(testBase, 'profiles', 'work', 'images', 'Dockerfile'));
    expect(resolveProfileDockerfile('/opt/Dockerfile', 'work')).toBe(
      '/opt/Dockerfile',
    );
  });
});

describe('projectStatus', () => {
  it('does not take an unmounted drive for a deleted project', () => {
    const drive = join(testBase, 'drive');
    const project = join(drive, 'project');
    expect(projectStatus(project)).toBe('unreachable');
    mkdirSync(project, { recursive: true });
    expect(projectStatus(project)).toBe('there');
    rmSync(project, { recursive: true });
    expect(projectStatus(project)).toBe('unreachable');
    mkdirSync(join(drive, 'other'));
    expect(projectStatus(project)).toBe('gone');
    expect(projectStatus('relative')).toBe('there');
  });
});

describe('retireConfigDir', () => {
  const profileDir = () => join(testBase, 'profiles', 'p');

  it('moves hand-written files aside instead of deleting them', () => {
    mkdirSync(join(profileDir(), 'config'), { recursive: true });
    writeFileSync(join(profileDir(), 'config', 'CLAUDE.md'), 'mine');
    const backup = retireConfigDir(profileDir());
    expect(existsSync(join(profileDir(), 'config'))).toBe(false);
    expect(readFileSync(join(backup ?? '', 'CLAUDE.md'), 'utf8')).toBe('mine');
  });

  it('keeps a git repository, which may hold unpushed work', () => {
    mkdirSync(join(profileDir(), 'config', '.git'), { recursive: true });
    const backup = retireConfigDir(profileDir());
    expect(existsSync(join(backup ?? '', '.git'))).toBe(true);
  });

  it('just removes an empty directory', () => {
    mkdirSync(join(profileDir(), 'config'), { recursive: true });
    expect(retireConfigDir(profileDir())).toBeUndefined();
    expect(existsSync(join(profileDir(), 'config'))).toBe(false);
  });

  it('does nothing when there is no config directory', () => {
    expect(retireConfigDir(profileDir())).toBeUndefined();
  });
});
