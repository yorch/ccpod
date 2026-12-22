import {
  chownSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { isInsideDir } from '../config/project-files.ts';
import { CONTAINER_GIT_ROOT, CONTAINER_WORKSPACE } from '../constants.ts';
import { getCcpodHome } from '../profile/manager.ts';
import { computeProjectHash } from './builder.ts';
import { readGitConfig } from './git-config.ts';
import { hostBind } from './mounts.ts';

/** What `.git` of a linked worktree or submodule points at, once proven. */
export interface GitLink {
  /** Directory to mount: the shared repository, or the submodule's own. */
  commonDir: string;
  /** Linked worktree only: its directory in `commonDir/worktrees`. */
  worktreeName?: string;
}

export interface GitMount {
  binds: string[];
  env: string[];
}

const MAX_LINK_BYTES = 8192;
// A shared repository lives in `.git`, `name.git` or (by habit) `.bare`. The
// name matters because an archive unpacked straight into, say, ~/Downloads can
// put every file git looks for there, but cannot rename the directory.
const REPO_DIR_NAME = /(?:\.git|^\.?bare)$/;
const SUBMODULE_GIT_DIR = /\/\.git\/(?:worktrees\/[^/]+\/)?modules\/./;

class Unproven extends Error {}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** One-line file that git wrote; null when absent or anything else. */
function readLine(path: string, owner: number): string | null {
  const stat = lstatOrNull(path);
  if (!stat?.isFile() || stat.uid !== owner || stat.size > MAX_LINK_BYTES) {
    return null;
  }
  const line = readFileSync(path, 'utf8').replace(/[\r\n]+$/, '');
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  return line === '' || /[\x00-\x1f\x7f]/.test(line) ? null : line;
}

function realOrNull(path: string): string | null {
  try {
    // native: also gives the true letter case on macOS.
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/**
 * Follow the `.git` file of a linked worktree or submodule. The file belongs to
 * the project, so whoever wrote the repo (or an earlier session, which can write
 * to /workspace) chose where it points. It is followed only when the directory
 * it names points back at this very project: git writes that on the host, and
 * nobody can write it without already having access to that directory.
 * Returns null when there is nothing to do; throws `Unproven` otherwise.
 */
function findGitLink(projectDir: string): GitLink | null {
  const project = realOrNull(projectDir);
  const dotGit = project && join(project, '.git');
  const stat = dotGit ? lstatOrNull(dotGit) : null;
  if (!project || !dotGit || !stat || stat.isDirectory()) {
    return null;
  }
  if (
    stat.isSymbolicLink() &&
    isInsideDir(project, realOrNull(dotGit) ?? '/')
  ) {
    return null;
  }
  // Someone else's files: they could also swap a directory for a link between
  // this check and the mount.
  const uid = process.getuid?.() ?? stat.uid;
  const owner = uid === 0 ? statSync(project).uid : uid;
  const line = readLine(dotGit, owner);
  if (!line?.startsWith('gitdir: ')) {
    throw new Unproven('.git is not a regular git link file of yours');
  }
  const target = line.slice('gitdir: '.length);
  const gitDir = realOrNull(resolve(project, target));
  if (!gitDir) {
    throw new Unproven('.git points at a directory that does not exist');
  }
  if (isInsideDir(project, gitDir)) {
    if (isAbsolute(target)) {
      throw new Unproven(
        '.git points into the project by an absolute path, which differs in the container',
      );
    }
    return null;
  }

  const link =
    basename(dirname(gitDir)) === 'worktrees'
      ? proveWorktree(gitDir, dotGit, owner)
      : proveSubmodule(gitDir, project, owner);
  const { commonDir } = link;
  const isDir = (name: string) => {
    const path = join(commonDir, name);
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };
  if (
    !lstatOrNull(join(commonDir, 'HEAD')) ||
    !isDir('objects') ||
    !isDir('refs')
  ) {
    throw new Unproven('.git points at something that is not a repository');
  }
  if (
    [homedir(), getCcpodHome()].some((dir) =>
      isInsideDir(commonDir, realOrNull(dir) ?? dir),
    )
  ) {
    throw new Unproven('the repository directory contains your home directory');
  }
  for (const dir of [commonDir, gitDir]) {
    if (lstatSync(dir).uid !== owner) {
      throw new Unproven('the repository directory belongs to another user');
    }
  }
  // Docker's `-v` separates its fields with a colon.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  if (/[:\x00-\x1f\x7f]/.test(commonDir + project)) {
    throw new Unproven('its path contains a colon or a control character');
  }
  return link;
}

function proveWorktree(gitDir: string, dotGit: string, owner: number): GitLink {
  const commonDir = dirname(dirname(gitDir));
  const back = readLine(join(gitDir, 'gitdir'), owner);
  // Relative with git's worktree.useRelativePaths.
  const backPath = back && resolve(gitDir, back);
  const backDir = backPath && realOrNull(dirname(backPath));
  if (!backPath || !backDir || join(backDir, basename(backPath)) !== dotGit) {
    throw new Unproven(
      'the repository .git points at does not list this directory as its worktree (if you moved either one, run `git worktree repair`)',
    );
  }
  const common = readLine(join(gitDir, 'commondir'), owner);
  if (!common || realOrNull(resolve(gitDir, common)) !== commonDir) {
    throw new Unproven('the worktree does not belong to the repository');
  }
  if (!REPO_DIR_NAME.test(basename(commonDir))) {
    throw new Unproven(
      `the repository directory must be named .git, .bare or <name>.git`,
    );
  }
  return { commonDir, worktreeName: basename(gitDir) };
}

function proveSubmodule(
  gitDir: string,
  project: string,
  owner: number,
): GitLink {
  if (!SUBMODULE_GIT_DIR.test(gitDir)) {
    throw new Unproven('.git points at neither a worktree nor a submodule');
  }
  // `config.worktree` holds the value when extensions.worktreeConfig is on.
  const worktree = ['config', 'config.worktree']
    .map((name) => join(gitDir, name))
    .filter((path) => {
      const stat = lstatOrNull(path);
      return stat?.isFile() && stat.uid === owner;
    })
    .map((path) =>
      readGitConfig(['--file', path, '--no-includes'], 'core.worktree', '/'),
    )
    .find((value) => value !== null);
  if (
    !worktree ||
    isAbsolute(worktree) ||
    resolve(gitDir, worktree) !== project
  ) {
    throw new Unproven(
      'the submodule directory .git points at does not name this project as its working tree',
    );
  }
  return { commonDir: gitDir };
}

/**
 * Private copies of the two link files with container paths in them. Mounted
 * over the originals, so git in the container sees a consistent worktree and
 * the host's files keep their host paths.
 */
function writeLinkFiles(projectDir: string, gitDir: string) {
  const parent = join(getCcpodHome(), 'git-links');
  const dir = join(parent, computeProjectHash(projectDir));
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const write = (name: string, content: string) => {
    const path = join(dir, name);
    // Replaced, not rewritten: a running container may have it mounted.
    const temp = `${path}.${process.pid}`;
    writeFileSync(temp, `${content}\n`, { mode: 0o644 });
    if (process.getuid?.() === 0) {
      // Git distrusts link files owned by anyone but the user running it, and
      // the container runs as the project's owner.
      const { gid, uid } = statSync(projectDir);
      chownSync(temp, uid, gid);
    }
    renameSync(temp, path);
    return path;
  };
  return {
    back: write('gitdir', `${CONTAINER_WORKSPACE}/.git`),
    dotGit: write('dotgit', `gitdir: ${gitDir}`),
  };
}

/**
 * The part of the host's directory tree git needs, recreated under
 * CONTAINER_GIT_ROOT: relative paths between a repository, its worktrees and
 * its submodules then resolve as they do on the host. The entrypoint adds
 * symlinks for the places where the project itself belongs.
 */
function mountGitLink(projectDir: string, link: GitLink): GitMount {
  const project = realpathSync.native(projectDir);
  const { commonDir, worktreeName } = link;
  let root = dirname(commonDir);
  while (!isInsideDir(root, project)) {
    root = dirname(root);
  }
  const at = (path: string) =>
    [CONTAINER_GIT_ROOT, ...relative(root, path).split(sep)].join('/');

  const common = at(commonDir);
  const gitDir = worktreeName ? `${common}/worktrees/${worktreeName}` : common;
  const files = writeLinkFiles(projectDir, gitDir);
  const binds = [
    hostBind(files.dotGit, `${CONTAINER_WORKSPACE}/.git`, 'ro'),
    hostBind(commonDir, common, 'rw'),
  ];
  // The other worktrees are not in the container, so `git worktree prune` and
  // `git gc` there would take them for deleted and drop their index and HEAD.
  if (lstatOrNull(join(commonDir, 'worktrees'))?.isDirectory()) {
    binds.push(hostBind(`${commonDir}/worktrees`, `${common}/worktrees`, 'ro'));
  }
  if (worktreeName) {
    binds.push(
      hostBind(`${commonDir}/worktrees/${worktreeName}`, gitDir, 'rw'),
      hostBind(files.back, `${gitDir}/gitdir`, 'rw'),
    );
  }
  const env = [`CCPOD_GIT_DIR=${relative(root, commonDir)}`];
  if (!isInsideDir(commonDir, project)) {
    env.push(`CCPOD_GIT_PROJECT=${relative(root, project)}`);
  }
  return { binds, env };
}

/**
 * Mounts that make git work in a linked worktree or submodule, or null when the
 * project needs none. Anything not proven is reported and left out.
 */
export function resolveGitMount(
  projectDir: string,
  enabled: boolean,
): GitMount | null {
  try {
    const link = findGitLink(projectDir);
    if (!link) {
      return null;
    }
    if (!enabled) {
      throw new Unproven(
        'the project is a worktree or submodule, and this profile does not mount its repository (see `git.worktree`)',
      );
    }
    return mountGitLink(projectDir, link);
  } catch (error) {
    console.warn(
      `Warning: git will not work in this session: ${(error as Error).message}.`,
    );
    return null;
  }
}
