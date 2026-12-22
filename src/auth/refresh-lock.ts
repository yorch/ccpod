import { homedir } from 'node:os';
import { join } from 'node:path';
import { withProcessLock } from '../util/process-lock.ts';

const LOCK_WAIT_MS = 30_000;

/**
 * Serialize refresh-token rotation across ccpod processes sharing one host
 * credential store.
 */
export function withOAuthRefreshLock<T>(
  scope: string,
  fn: () => Promise<T>,
  root = join(homedir(), '.ccpod', 'oauth-locks'),
  lockWaitMs = LOCK_WAIT_MS,
): Promise<T> {
  return withProcessLock(scope, fn, {
    label: 'OAuth refresh',
    root,
    waitMs: lockWaitMs,
  });
}
