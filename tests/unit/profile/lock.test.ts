import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getLastSync,
  recordSyncedRef,
  shouldSync,
  writeSyncLock,
} from '../../../src/profile/lock.ts';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(`${tmpdir()}/ccpod-test-`);
});

describe('shouldSync', () => {
  it('always returns true for strategy=always', () => {
    expect(shouldSync(tmpDir, 'always')).toBe(true);
  });

  it('always returns false for strategy=pin', () => {
    expect(shouldSync(tmpDir, 'pin')).toBe(false);
  });

  it('returns true when no lock file exists for strategy=daily', () => {
    expect(shouldSync(tmpDir, 'daily')).toBe(true);
  });

  it('returns false when synced today for strategy=daily', () => {
    writeSyncLock(tmpDir);
    expect(shouldSync(tmpDir, 'daily')).toBe(false);
  });

  it('returns true when synced yesterday for strategy=daily', () => {
    const yesterday = Date.now() - 24 * 60 * 60 * 1000;
    writeFileSync(join(tmpDir, '.ccpod-sync-lock'), String(yesterday));
    expect(shouldSync(tmpDir, 'daily')).toBe(true);
  });

  it('syncs when the configured ref is not the one last synced', () => {
    writeSyncLock(tmpDir, 'v1');
    for (const strategy of ['daily', 'pin'] as const) {
      expect(shouldSync(tmpDir, strategy, 'v1')).toBe(false);
      expect(shouldSync(tmpDir, strategy, 'v2')).toBe(true);
    }
    expect(getLastSync(tmpDir)).toBeInstanceOf(Date);
  });
});

describe('getLastSync', () => {
  it('returns null when no lock file', () => {
    expect(getLastSync(tmpDir)).toBeNull();
  });

  it('returns a Date after writing lock', () => {
    writeSyncLock(tmpDir);
    const result = getLastSync(tmpDir);
    expect(result).toBeInstanceOf(Date);
  });
});

describe('recordSyncedRef', () => {
  it('adds the ref to a lock from an older version and keeps its time', () => {
    writeFileSync(join(tmpDir, '.ccpod-sync-lock'), '1700000000000');
    expect(shouldSync(tmpDir, 'pin', 'v2')).toBe(false);
    recordSyncedRef(tmpDir, 'v1');
    recordSyncedRef(tmpDir, 'v2');
    expect(getLastSync(tmpDir)?.getTime()).toBe(1700000000000);
    expect(shouldSync(tmpDir, 'pin', 'v1')).toBe(false);
    expect(shouldSync(tmpDir, 'pin', 'v2')).toBe(true);
  });
});
