import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planClaudeMd } from '../../../src/config/claude-md.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ccpod-claude-md-'));
});
afterEach(() => {
  rmSync(dir, { force: true, recursive: true });
});

const plan = (
  opts: Partial<Parameters<typeof planClaudeMd>[0]> = {},
): ReturnType<typeof planClaudeMd> =>
  planClaudeMd({
    isolation: false,
    profileMd: 'PROFILE',
    projectDir: dir,
    ...opts,
  });

describe('planClaudeMd', () => {
  it('leaves the project file to claude, which reads it from /workspace', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'PROJECT');
    expect(plan()).toEqual({
      mode: 'append',
      project: { native: true },
      userLevel: 'PROFILE',
    });
    expect(plan({ profileMd: null }).userLevel).toBe('');
  });

  it('override drops the profile content, only if the project has a file', () => {
    expect(plan({ mode: 'override' }).userLevel).toBe('PROFILE');
    writeFileSync(join(dir, 'CLAUDE.md'), 'PROJECT');
    expect(plan({ mode: 'override' }).userLevel).toBe('');
  });

  it('isolation ignores the project file and its mode', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'PROJECT');
    expect(plan({ isolation: true, mode: 'override' })).toEqual({
      mode: 'append',
      project: null,
      userLevel: 'PROFILE',
    });
  });

  it('copies the file when claude cannot follow a link on the way to it', () => {
    mkdirSync(join(dir, 'real'));
    writeFileSync(join(dir, 'real', 'C.md'), 'PROJECT');
    symlinkSync(join(dir, 'real'), join(dir, 'docs'));
    symlinkSync('docs/C.md', join(dir, 'CLAUDE.md'));
    expect(plan().project).toEqual({ native: false });
    expect(plan().userLevel).toContain('PROJECT');
  });

  it('copies the file when claudeArgs keep claude from reading it', () => {
    writeFileSync(join(dir, 'CLAUDE.md'), 'PROJECT');
    const native = (...claudeArgs: string[]) =>
      plan({ claudeArgs }).project?.native;
    expect(native('--setting-sources', 'user')).toBe(false);
    expect(native('--setting-sources=user,local')).toBe(false);
    expect(native('--setting-sources', 'user, project')).toBe(true);
    expect(native('--verbose')).toBe(true);
  });

  it('a relative symlink inside the project works in the container too', () => {
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs', 'x.md'), 'PROJECT');
    symlinkSync('docs/x.md', join(dir, 'CLAUDE.md'));
    expect(plan()).toMatchObject({
      project: { native: true },
      userLevel: 'PROFILE',
    });
  });

  it('includes the content behind an absolute symlink, broken in the container', () => {
    writeFileSync(join(dir, 'x.md'), 'PROJECT');
    symlinkSync(join(dir, 'x.md'), join(dir, 'y.md'));
    symlinkSync('y.md', join(dir, 'CLAUDE.md'));
    expect(plan()).toMatchObject({
      project: { native: false },
      userLevel: 'PROFILE\n\n---\n\nPROJECT',
    });
    expect(plan({ mode: 'override' }).userLevel).toBe('PROJECT');
  });

  it('ignores a symlink that leaves the project', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    symlinkSync('/etc/hostname', join(dir, 'CLAUDE.md'));
    try {
      expect(plan({ mode: 'override' })).toMatchObject({
        project: null,
        userLevel: 'PROFILE',
      });
    } finally {
      warn.mockRestore();
    }
  });
});
