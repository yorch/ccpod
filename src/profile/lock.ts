import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LOCK_FILE = '.ccpod-sync-lock';

// Two lines: the sync time, then the ref that was synced (absent in locks
// written by older versions).
function readLock(profileDir: string): string[] {
  const lockPath = join(profileDir, LOCK_FILE);
  return existsSync(lockPath)
    ? readFileSync(lockPath, 'utf8').trim().split('\n')
    : [];
}

export function getLastSync(profileDir: string): Date | null {
  const ts = Number(readLock(profileDir)[0] || Number.NaN);
  return Number.isNaN(ts) ? null : new Date(ts);
}

export function writeSyncLock(profileDir: string, ref?: string): void {
  writeFileSync(
    join(profileDir, LOCK_FILE),
    [Date.now(), ...(ref ? [ref] : [])].join('\n'),
    'utf8',
  );
}

/**
 * Give a lock from an older version the ref it is assumed to hold, so that a
 * later change of `ref` is noticed. The sync time is kept.
 */
export function recordSyncedRef(profileDir: string, ref: string): void {
  const [time, syncedRef] = readLock(profileDir);
  if (time && !syncedRef) {
    writeFileSync(join(profileDir, LOCK_FILE), `${time}\n${ref}`, 'utf8');
  }
}

export function shouldSync(
  profileDir: string,
  strategy: 'always' | 'daily' | 'pin',
  ref?: string,
): boolean {
  // `daily` and `pin` say how often to follow a ref, not to ignore a new one.
  const syncedRef = readLock(profileDir)[1];
  if (ref && syncedRef && syncedRef !== ref) {
    return true;
  }
  if (strategy === 'always') {
    return true;
  }
  if (strategy === 'pin') {
    return false;
  }
  const last = getLastSync(profileDir);
  if (!last) {
    return true;
  }
  const today = new Date().toDateString();
  return last.toDateString() !== today;
}
