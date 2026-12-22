import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type Mock,
  spyOn,
} from 'bun:test';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { resolveGitMount } from '../../../src/container/git-mount.ts';

let root: string;
let warn: Mock<typeof console.warn>;

function git(cwd: string, ...args: string[]) {
  execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@t',
      '-c',
      'protocol.file.allow=always',
      ...args,
    ],
    { cwd, stdio: 'pipe' },
  );
}

function repo(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'first');
  return dir;
}

function worktree(main: string, path: string): string {
  const dir = join(root, path);
  git(main, 'worktree', 'add', '-q', '--detach', dir);
  return dir;
}

function submodule(): { dir: string; gitDir: string } {
  const lib = repo('lib');
  const main = repo('super');
  git(main, 'submodule', '-q', 'add', lib, 'vendor/lib');
  return {
    dir: join(main, 'vendor/lib'),
    gitDir: join(main, '.git/modules/vendor/lib'),
  };
}

function expectRefused(dir: string, reason: RegExp) {
  warn.mockClear();
  expect(resolveGitMount(dir, true)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[0]).toMatch(reason);
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ccpod-git-mount-')));
  process.env.CCPOD_TEST_DIR = join(root, 'ccpod-home');
  warn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  delete process.env.CCPOD_TEST_DIR;
  rmSync(root, { force: true, recursive: true });
});

describe('resolveGitMount', () => {
  it('needs nothing for an ordinary checkout or a plain directory', () => {
    expect(resolveGitMount(repo('r'), true)).toBeNull();
    expect(resolveGitMount(root, true)).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('mounts the repository of a linked worktree', () => {
    const main = repo('r');
    const dir = worktree(main, 'wt/w');
    const mount = resolveGitMount(dir, true);
    const at = '/ccpod/git/r/.git';
    const links = mount?.binds[0]?.split('/dotgit:')[0] ?? '';
    expect(mount).toEqual({
      binds: [
        `${links}/dotgit:/workspace/.git:ro`,
        `${main}/.git:${at}:rw`,
        `${main}/.git/worktrees:${at}/worktrees:ro`,
        `${main}/.git/worktrees/w:${at}/worktrees/w:rw`,
        `${links}/gitdir:${at}/worktrees/w/gitdir:rw`,
      ],
      env: ['CCPOD_GIT_DIR=r/.git', 'CCPOD_GIT_PROJECT=wt/w'],
    });
    expect(links.startsWith(join(root, 'ccpod-home'))).toBe(true);
    expect(readFileSync(join(links, 'dotgit'), 'utf8')).toBe(
      `gitdir: ${at}/worktrees/w\n`,
    );
    expect(readFileSync(join(links, 'gitdir'), 'utf8')).toBe(
      '/workspace/.git\n',
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('accepts relative links and a project path through a symlink', () => {
    const main = repo('r');
    const dir = worktree(main, 'w');
    const gitDir = join(main, '.git/worktrees/w');
    writeFileSync(join(dir, '.git'), `gitdir: ${relative(dir, gitDir)}\n`);
    writeFileSync(join(gitDir, 'gitdir'), `${relative(gitDir, dir)}/.git\n`);
    symlinkSync(dir, join(root, 'alias'));
    expect(resolveGitMount(join(root, 'alias'), true)?.env).toEqual([
      'CCPOD_GIT_DIR=r/.git',
      'CCPOD_GIT_PROJECT=w',
    ]);
  });

  it('supports worktrees inside the main checkout and inside a bare repository', () => {
    const main = repo('r');
    expect(
      resolveGitMount(worktree(main, 'r/.worktrees/w'), true)?.env,
    ).toEqual(['CCPOD_GIT_DIR=.git', 'CCPOD_GIT_PROJECT=.worktrees/w']);
    git(root, 'clone', '-q', '--bare', main, 'b.git');
    // The project shows up inside the mounted repository by itself.
    expect(
      resolveGitMount(worktree(join(root, 'b.git'), 'b.git/x'), true)?.env,
    ).toEqual(['CCPOD_GIT_DIR=b.git']);
  });

  it('mounts only the own directory of a submodule', () => {
    const { dir, gitDir } = submodule();
    const mount = resolveGitMount(dir, true);
    expect(mount?.binds.slice(1)).toEqual([
      `${gitDir}:/ccpod/git/.git/modules/vendor/lib:rw`,
    ]);
    expect(mount?.env).toEqual([
      'CCPOD_GIT_DIR=.git/modules/vendor/lib',
      'CCPOD_GIT_PROJECT=vendor/lib',
    ]);
  });

  it('mounts nothing when the profile turned it off', () => {
    const dir = worktree(repo('r'), 'w');
    expect(resolveGitMount(dir, false)).toBeNull();
    expect(warn.mock.calls[0]?.[0]).toContain('git.worktree');
  });

  it('refuses a .git file that names a repository or worktree of another project', () => {
    const main = repo('victim');
    const other = worktree(main, 'victim-wt');
    const evil = join(root, 'evil');
    mkdirSync(evil);
    cpSync(join(other, '.git'), join(evil, '.git'));
    expectRefused(evil, /does not list this directory/);
    writeFileSync(join(evil, '.git'), `gitdir: ${main}/.git\n`);
    expectRefused(evil, /neither a worktree nor a submodule/);
    const { gitDir } = submodule();
    writeFileSync(join(evil, '.git'), `gitdir: ${gitDir}\n`);
    expectRefused(evil, /does not name this project/);
  });

  it('refuses arbitrary host directories, also behind links in the project', () => {
    const evil = join(root, 'evil');
    const secrets = join(root, 'secrets');
    mkdirSync(evil);
    mkdirSync(secrets);
    writeFileSync(join(evil, '.git'), `gitdir: ${secrets}\n`);
    expectRefused(evil, /neither a worktree nor a submodule/);

    // Everything the project can supply itself, with the target behind a link.
    const fake = join(evil, 'fake/.git/worktrees');
    mkdirSync(fake, { recursive: true });
    symlinkSync(secrets, join(fake, 'x'));
    writeFileSync(join(evil, '.git'), 'gitdir: fake/.git/worktrees/x\n');
    expectRefused(evil, /neither a worktree nor a submodule/);

    // A forged worktree inside the project whose commondir points out of it.
    rmSync(join(fake, 'x'));
    mkdirSync(join(fake, 'x'));
    writeFileSync(join(fake, 'x/gitdir'), `${evil}/.git\n`);
    writeFileSync(join(fake, 'x/commondir'), `${secrets}\n`);
    warn.mockClear();
    expect(resolveGitMount(evil, true)).toBeNull();
    expect(existsSync(join(root, 'ccpod-home'))).toBe(false);
  });

  it('refuses a worktree whose commondir names another directory', () => {
    const main = repo('r');
    const dir = worktree(main, 'w');
    const victim = repo('victim');
    writeFileSync(join(main, '.git/worktrees/w/commondir'), `${victim}/.git\n`);
    expectRefused(dir, /does not belong to the repository/);
  });

  it('refuses links and symlinks in place of the files git writes', () => {
    const main = repo('r');
    const dir = worktree(main, 'w');
    renameSync(join(dir, '.git'), join(root, 'link'));
    symlinkSync(join(root, 'link'), join(dir, '.git'));
    expectRefused(dir, /not a regular git link file/);
    rmSync(join(dir, '.git'));
    renameSync(join(root, 'link'), join(dir, '.git'));

    const back = join(main, '.git/worktrees/w/gitdir');
    renameSync(back, join(root, 'back'));
    symlinkSync(join(root, 'back'), back);
    expectRefused(dir, /does not list this directory/);
  });

  // An archive unpacked straight into a directory can hold all of a repository.
  it('refuses a repository spread over an ordinary directory or the home directory', () => {
    const main = repo('r');
    const dir = worktree(main, 'down/w');
    for (const name of ['HEAD', 'objects', 'refs', 'worktrees', 'config']) {
      cpSync(join(main, '.git', name), join(root, 'down', name), {
        recursive: true,
      });
    }
    writeFileSync(join(dir, '.git'), 'gitdir: ../worktrees/w\n');
    expectRefused(dir, /must be named/);

    process.env.CCPOD_TEST_DIR = join(main, '.git/ccpod-home');
    mkdirSync(process.env.CCPOD_TEST_DIR);
    writeFileSync(join(dir, '.git'), `gitdir: ${main}/.git/worktrees/w\n`);
    expectRefused(dir, /contains your home directory/);
  });

  it('explains a moved worktree and a missing repository', () => {
    const main = repo('r');
    const dir = worktree(main, 'w');
    renameSync(dir, join(root, 'moved'));
    expectRefused(join(root, 'moved'), /git worktree repair/);
    rmSync(main, { recursive: true });
    expectRefused(join(root, 'moved'), /does not exist/);
  });

  it('mounts paths with a colon, but none with control characters', () => {
    const main = repo('a:b/r');
    expect(resolveGitMount(worktree(main, 'w'), true)?.binds).toContainEqual(
      expect.stringContaining('type=bind,"source='),
    );
    expectRefused(worktree(repo('r'), 'w\tx'), /git will not work/);
  });
});
