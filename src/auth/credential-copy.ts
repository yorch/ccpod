import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import chalk from 'chalk';
import { getCredentialsDir } from '../profile/manager.ts';

// Only these keys are needed for auth/identity — everything else (mcpServers,
// projects, recentFiles, etc.) belongs to the host and must not leak into containers.
// anonymousId is omitted intentionally: it's a telemetry identifier; containers
// should get a fresh one rather than inheriting the host's analytics identity.
const CLAUDE_JSON_KEEP_KEYS = [
  'oauthAccount',
  'userID',
  'hasCompletedOnboarding',
  'lastOnboardingVersion',
  'migrationVersion',
] as const;

function sanitizeClaudeJson(src: string): string {
  try {
    const parsed = JSON.parse(readFileSync(src, 'utf8')) as Record<
      string,
      unknown
    >;
    const filtered: Record<string, unknown> = {};
    for (const key of CLAUDE_JSON_KEEP_KEYS) {
      if (key in parsed) {
        filtered[key] = parsed[key];
      }
    }
    return JSON.stringify(filtered);
  } catch {
    return '{}';
  }
}

/** True when `path` exists and is a symlink (never follows it). */
function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Read a credential source file, refusing symlinks. The credentials dirs are
 * mounted read-write into containers, so a container (or an untrusted repo
 * running inside one) can plant a symlink there pointing at any host file.
 */
function readCredentialSource(path: string): string | undefined {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) {
      console.warn(
        chalk.yellow(`warning: not copying ${path}: not a regular file`),
      );
      return undefined;
    }
  } catch {
    return undefined; // absent
  }
  return readFileSync(path, 'utf8');
}

/**
 * Write a credential file without following a symlink at the destination: a
 * planted link is removed first, and O_NOFOLLOW guards the final open.
 */
function writeCredentialDest(dest: string, data: string): void {
  if (isSymlink(dest)) {
    rmSync(dest, { force: true });
  }
  const fd = openSync(
    dest,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
  chmodSync(dest, 0o600);
}

export function copyCredentials(
  sourceProfile: string | undefined,
  destProfile: string,
): void {
  if (!sourceProfile) {
    return;
  }
  const srcDir = getCredentialsDir(sourceProfile);
  const destDir = getCredentialsDir(destProfile);
  try {
    const data = readCredentialSource(join(srcDir, '.credentials.json'));
    if (data !== undefined) {
      writeCredentialDest(join(destDir, '.credentials.json'), data);
    }
  } catch {
    // skip if unreadable/unwritable
  }
  const claudeJsonSrc = join(srcDir, '.claude.json');
  if (existsSync(claudeJsonSrc)) {
    try {
      if (isSymlink(claudeJsonSrc)) {
        console.warn(
          chalk.yellow(`warning: not copying ${claudeJsonSrc}: is a symlink`),
        );
      } else {
        writeCredentialDest(
          join(destDir, '.claude.json'),
          sanitizeClaudeJson(claudeJsonSrc),
        );
      }
    } catch {
      // skip if unreadable
    }
  }
}

export function writeKeychainCredentials(
  token: string | undefined,
  destProfile: string,
): void {
  if (!token) {
    return;
  }
  const destDir = getCredentialsDir(destProfile);
  writeCredentialDest(join(destDir, '.credentials.json'), token);
  const hostClaudeJson = join(homedir(), '.claude.json');
  if (existsSync(hostClaudeJson)) {
    try {
      writeCredentialDest(
        join(destDir, '.claude.json'),
        sanitizeClaudeJson(hostClaudeJson),
      );
    } catch {
      // skip if unreadable
    }
  }
}
