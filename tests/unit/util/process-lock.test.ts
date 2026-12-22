import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withProcessLock } from '../../../src/util/process-lock.ts';

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ccpod-lock-'));
  root = join(dir, 'locks');
});
afterEach(() => {
  rmSync(dir, { force: true, recursive: true });
});

const lock = (fn: () => Promise<string>, optional = true) =>
  withProcessLock('scope', fn, { label: 'test', optional, root, waitMs: 1000 });

describe('withProcessLock, optional', () => {
  it('restores permissions that something loosened', async () => {
    await lock(async () => 'a');
    const file = join(root, readdirSync(root)[0] as string);
    chmodSync(root, 0o755);
    chmodSync(file, 0o644);
    await expect(lock(async () => 'b', false)).rejects.toThrow(root);
    expect(await lock(async () => 'b')).toBe('b');
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('runs once without a lock when there can be none, and keeps its errors', async () => {
    writeFileSync(root, 'not a directory');
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await lock(async () => 'ran')).toBe('ran');
      expect(warn.mock.calls[0]?.[0]).toContain('without the test lock');
      await expect(lock(async () => 'ran', false)).rejects.toThrow();
      let calls = 0;
      rmSync(root);
      await expect(
        lock(async () => {
          calls++;
          throw new Error('mine');
        }),
      ).rejects.toThrow('mine');
      expect(calls).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });
});
