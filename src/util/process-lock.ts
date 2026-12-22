import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';

const RETRY_MS = 50;

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBusy(error: unknown): boolean {
  return errorCode(error) === 'SQLITE_BUSY';
}

async function checkPrivateDirectory(
  path: string,
  label: string,
): Promise<void> {
  const info = await lstat(path);
  if (
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    (typeof process.getuid === 'function' && info.uid !== process.getuid()) ||
    (info.mode & 0o077) !== 0
  ) {
    throw new Error(
      `${label} lock directory is not private and owned: ${path} (expected mode 700)`,
    );
  }
}

async function makePrivate(path: string, mode: number): Promise<void> {
  const info = await lstat(path).catch(() => null);
  // chmod follows links; the checks after this refuse one.
  if (info && !info.isSymbolicLink() && (info.mode & 0o777) !== mode) {
    await chmod(path, mode).catch(() => {});
  }
}

async function ensureLockDatabaseFile(
  path: string,
  label: string,
): Promise<void> {
  try {
    const handle = await open(path, 'wx', 0o600);
    await handle.close();
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error;
    }
  }

  // O_EXCL publishes the empty regular file atomically with private mode. A
  // process killed before SQLite opens it leaves a valid zero-byte database
  // candidate that the next process can safely adopt; never replace or unlink
  // this shared pathname.
  const info = await lstat(path);
  if (
    info.isSymbolicLink() ||
    !info.isFile() ||
    (typeof process.getuid === 'function' && info.uid !== process.getuid()) ||
    (info.mode & 0o777) !== 0o600
  ) {
    throw new Error(
      `${label} lock database is not a private owned file: ${path} (expected mode 600)`,
    );
  }
}

async function openLockDatabase(
  path: string,
  label: string,
): Promise<Database> {
  await ensureLockDatabaseFile(path, label);
  const before = await lstat(path);
  const database = new Database(path, { create: false, readwrite: true });
  try {
    const after = await lstat(path);
    if (
      after.isSymbolicLink() ||
      !after.isFile() ||
      (typeof process.getuid === 'function' &&
        after.uid !== process.getuid()) ||
      (after.mode & 0o777) !== 0o600 ||
      after.dev !== before.dev ||
      after.ino !== before.ino
    ) {
      throw new Error(`${label} lock database changed or is not private`);
    }
    // Do not block the JavaScript event loop while another process owns the
    // transaction; contenders retry asynchronously until the bounded deadline.
    database.exec('PRAGMA busy_timeout = 0');
    const integrity = database.query('PRAGMA quick_check').get() as {
      quick_check?: unknown;
    } | null;
    if (integrity?.quick_check !== 'ok') {
      throw new Error(`${label} lock database is corrupt`);
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

export interface ProcessLockOptions {
  /** What is being locked, for error messages. */
  label: string;
  /**
   * The lock only prevents a race, not a loss: restore its permissions if
   * something changed them, and go on without it where locking is impossible.
   */
  optional?: boolean;
  /** Private directory for the lock files (created if missing). */
  root: string;
  waitMs: number;
}

/**
 * Serialize work across ccpod processes of this user. SQLite's BEGIN IMMEDIATE
 * lock is released by the OS when a process exits, so no pathname-based
 * stale-owner reclamation is needed.
 */
export async function withProcessLock<T>(
  scope: string,
  fn: () => Promise<T>,
  { label, optional = false, root, waitMs }: ProcessLockOptions,
): Promise<T> {
  const name = createHash('sha256').update(scope).digest('hex');
  const path = join(root, `${name}.sqlite`);
  const withoutLock = (error: unknown) => {
    console.warn(
      `Warning: continuing without the ${label} lock (${errorMessage(error)}); if this persists, remove ${root}.`,
    );
    return fn();
  };
  const open = async () => {
    await mkdir(root, { mode: 0o700, recursive: true });
    if (optional) {
      await makePrivate(root, 0o700);
      await makePrivate(path, 0o600);
    }
    await checkPrivateDirectory(root, label);
    return openLockDatabase(path, label);
  };
  let database: Database;
  try {
    database = await open();
  } catch (error) {
    if (!optional) {
      throw error;
    }
    return withoutLock(error);
  }
  const deadline = Date.now() + waitMs;
  let acquired = false;
  try {
    while (!acquired) {
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for ${label} lock`);
      }
      try {
        database.exec('BEGIN IMMEDIATE');
        acquired = true;
      } catch (error) {
        if (!isBusy(error)) {
          if (optional) {
            return await withoutLock(error);
          }
          throw new Error(
            `Cannot acquire ${label} lock: ${errorMessage(error)}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }

    try {
      const result = await fn();
      database.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        database.exec('ROLLBACK');
      } catch {
        // Preserve the original failure: ROLLBACK itself fails when the
        // transaction was already lost, and must not mask the real cause.
      }
      throw error;
    }
  } finally {
    database.close();
  }
}
