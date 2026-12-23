import {
  chownSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { computeProjectHash } from '../container/builder.ts';
import { getCcpodHome, PROJECT_HASH_RE, projectRecordsDir } from './manager.ts';

// Written by docker/entrypoint.sh, which keeps a file that is not valid JSON
// as `.invalid`. The common files have no hash and never match.
const PROJECT_FILE_RE =
  /^\.(?:claude|credentials)\.([a-f0-9]{16})\.json(?:\.invalid)?$/;

export interface ProjectLogins {
  /** The project's own files in the credentials directory. */
  files: string[];
  /** The common `.claude.json` has a `ccpodProjects` entry of the project. */
  hasEntry: boolean;
  profile: string;
  projectHash: string;
  /** Unknown if the project last ran with a ccpod that did not record it. */
  projectPath?: string;
}

const credentialsDir = (profile: string) =>
  join(getCcpodHome(), 'credentials', profile);

function writeReplacing(path: string, content: string): void {
  const temp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * Remember which directory a project hash stands for, so that `ccpod prune` can
 * tell whose logins are left over. Not in the credentials directory: with older
 * images, code in the container can write there.
 */
export function recordProject(profile: string, projectDir: string): void {
  const dir = projectRecordsDir(profile);
  const path = join(dir, computeProjectHash(projectDir));
  try {
    const projectPath = realpathSync(projectDir);
    if (readRecord(path) !== projectPath) {
      mkdirSync(dir, { mode: 0o700, recursive: true });
      writeReplacing(path, projectPath);
    }
  } catch {
    // Without a record prune keeps the logins.
    console.warn(`Warning: could not record the project path in ${dir}`);
  }
}

function readRecord(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The common `.claude.json`, unless it is a link, unreadable or not JSON. */
function readCommon(profile: string) {
  const path = join(credentialsDir(profile), '.claude.json');
  try {
    if (!lstatSync(path).isFile()) {
      return undefined;
    }
    const content: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return isRecord(content) && isRecord(content.ccpodProjects)
      ? { content, path, projects: content.ccpodProjects }
      : undefined;
  } catch {
    return undefined;
  }
}

function list(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

/** Every project that saved something of its own, or whose path is recorded. */
export function listProjectLogins(profile?: string): ProjectLogins[] {
  const home = getCcpodHome();
  const profiles = new Set(
    [...list(join(home, 'credentials')), ...list(join(home, 'projects'))]
      .filter((e) => e.isDirectory() && (!profile || e.name === profile))
      .map((e) => e.name),
  );
  return [...profiles].flatMap((name) => {
    const byHash = new Map<string, ProjectLogins>();
    const project = (projectHash: string) => {
      const known = byHash.get(projectHash) ?? {
        files: [],
        hasEntry: false,
        profile: name,
        projectHash,
      };
      byHash.set(projectHash, known);
      return known;
    };
    for (const entry of list(credentialsDir(name))) {
      const hash = PROJECT_FILE_RE.exec(entry.name)?.[1];
      if (hash && entry.isFile()) {
        project(hash).files.push(join(credentialsDir(name), entry.name));
      }
    }
    for (const hash of Object.keys(readCommon(name)?.projects ?? {})) {
      if (PROJECT_HASH_RE.test(hash)) {
        project(hash).hasEntry = true;
      }
    }
    for (const entry of list(projectRecordsDir(name))) {
      if (!entry.isFile() || !PROJECT_HASH_RE.test(entry.name)) {
        continue;
      }
      const path = readRecord(join(projectRecordsDir(name), entry.name));
      // The name is the hash of the content, so a damaged record shows.
      if (path && computeProjectHash(path) === entry.name) {
        project(entry.name).projectPath = path;
      }
    }
    return [...byHash.values()];
  });
}

/**
 * Delete what a project saved. A session that ends rewrites the common
 * `.claude.json`, under a lock that the host cannot take everywhere (macOS), so
 * the entry in it goes only if the caller knows that no session of the profile
 * exists. Otherwise it and the record stay for the next time, and this returns
 * false.
 */
export function removeProjectLogins(
  { files, profile, projectHash }: ProjectLogins,
  profileIdle: boolean,
): boolean {
  for (const file of files) {
    rmSync(file, { force: true });
  }
  const common = readCommon(profile);
  if (common && Object.hasOwn(common.projects, projectHash)) {
    if (!profileIdle) {
      return false;
    }
    delete common.projects[projectHash];
    const { gid, uid } = statSync(common.path);
    writeReplacing(common.path, `${JSON.stringify(common.content, null, 2)}\n`);
    if (process.getuid?.() === 0) {
      chownSync(common.path, uid, gid);
    }
  }
  rmSync(join(projectRecordsDir(profile), projectHash), { force: true });
  return true;
}
