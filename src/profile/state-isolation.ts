import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseDocument, parse as parseYaml } from 'yaml';
import type { ProfileConfig } from '../types/index.ts';
import {
  assertNotLinked,
  getCcpodHome,
  getProfileDir,
  getStateDir,
  PROJECT_HASH_RE,
  PROJECT_MARKER_FILE,
} from './manager.ts';

const NOTICE_FILE = '.ccpod-state-notice';

/**
 * The profile keeps history but never chose who shares it: made before
 * `stateIsolation` existed. An explicit `per-profile` is a decision.
 */
export function sharesStateByDefault(
  profileName: string,
  profile: Pick<ProfileConfig, 'state' | 'stateIsolation'>,
): boolean {
  if (
    profile.state !== 'persistent' ||
    profile.stateIsolation === 'per-project'
  ) {
    return false;
  }
  const raw = parseYaml(
    readFileSync(join(getProfileDir(profileName), 'profile.yml'), 'utf8'),
  ) as { stateIsolation?: unknown };
  return raw.stateIsolation === undefined;
}

/** True the first time it is called for a profile. */
export function claimStateNotice(profileName: string): boolean {
  try {
    writeFileSync(join(getProfileDir(profileName), NOTICE_FILE), '', {
      flag: 'wx',
    });
    return true;
  } catch {
    // Shown before, or a read-only profile that would show it every time.
    return false;
  }
}

function sharedEntries(stateDir: string): string[] {
  return existsSync(stateDir)
    ? readdirSync(stateDir).filter(
        (name) => !name.startsWith('.') && !PROJECT_HASH_RE.test(name),
      )
    : [];
}

function hasFiles(path: string): boolean {
  if (!existsSync(path)) {
    return false;
  }
  return readdirSync(path, { withFileTypes: true }).some((entry) =>
    entry.isDirectory()
      ? hasFiles(join(path, entry.name))
      : entry.name !== PROJECT_MARKER_FILE,
  );
}

// Links are skipped: containers can write here, and could have planted one.
// Times are kept because Claude deletes old sessions by their age.
function copyTree(src: string, dest: string): void {
  const stat = lstatSync(src);
  if (stat.isDirectory()) {
    mkdirSync(dest, { mode: 0o700 });
    for (const name of readdirSync(src)) {
      copyTree(join(src, name), join(dest, name));
    }
  } else if (stat.isFile()) {
    copyFileSync(src, dest, constants.COPYFILE_FICLONE);
  } else {
    return;
  }
  utimesSync(dest, stat.atime, stat.mtime);
}

export type IsolationPlan =
  /** The shared history can be copied to the project. */
  | 'copy'
  /** There is no shared history. */
  | 'nothing-shared'
  /** The project has its own history already, which stays as it is. */
  | 'project-has-state';

const profileStateDir = (profileName: string) =>
  join(getCcpodHome(), 'state', profileName);

export function planIsolation(
  profileName: string,
  projectHash: string,
): IsolationPlan {
  const stateDir = profileStateDir(profileName);
  assertNotLinked(join(stateDir, projectHash));
  if (hasFiles(join(stateDir, projectHash))) {
    return 'project-has-state';
  }
  return sharedEntries(stateDir).some((name) => {
    const path = join(stateDir, name);
    return lstatSync(path).isDirectory() ? hasFiles(path) : true;
  })
    ? 'copy'
    : 'nothing-shared';
}

/**
 * Give a project its own copy of the shared state. The shared state is left in
 * place: nothing records which project a conversation belongs to (all of them
 * ran in /workspace), so another project may need it too. The copy appears in
 * one rename; `beforeCommit` runs right before that and may throw.
 */
export async function copySharedState(
  profileName: string,
  projectHash: string,
  projectDir: string,
  beforeCommit: () => Promise<void>,
): Promise<void> {
  // Creates the directory and records the project's path in it.
  const dest = getStateDir(profileName, projectHash, projectDir);
  const stateDir = profileStateDir(profileName);
  // Outside of what a container can write to. No profile name has a dot.
  const staging = join(
    getCcpodHome(),
    'state',
    `.isolate-${profileName}-${projectHash}`,
  );
  rmSync(staging, { force: true, recursive: true });
  try {
    mkdirSync(staging, { mode: 0o700 });
    for (const name of sharedEntries(stateDir)) {
      copyTree(join(stateDir, name), join(staging, name));
    }
    copyTree(
      join(dest, PROJECT_MARKER_FILE),
      join(staging, PROJECT_MARKER_FILE),
    );
    await beforeCommit();
    assertNotLinked(dest);
    if (hasFiles(dest)) {
      throw new Error(`${dest} is no longer empty; nothing was changed.`);
    }
    rmSync(dest, { recursive: true });
    renameSync(staging, dest);
  } finally {
    rmSync(staging, { force: true, recursive: true });
  }
}

/** Set `stateIsolation: per-project`, keeping the rest of the file as it is. */
export function setPerProjectIsolation(profileName: string): void {
  // Follow a profile.yml that is linked from a dotfiles repository.
  const path = realpathSync(join(getProfileDir(profileName), 'profile.yml'));
  const doc = parseDocument(readFileSync(path, 'utf8'));
  doc.set('stateIsolation', 'per-project');
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, doc.toString({ lineWidth: 0 }), { mode: 0o600 });
    chmodSync(tmp, statSync(path).mode & 0o777);
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
