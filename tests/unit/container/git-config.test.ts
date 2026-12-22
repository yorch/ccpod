import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveGitIdentityEnv } from '../../../src/container/git-config.ts';

let dir: string;
let project: string;
let global: string;
const saved = { ...process.env };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ccpod-git-config-'));
  project = join(dir, 'project');
  global = join(dir, 'gitconfig');
  mkdirSync(project);
  process.env.GIT_CONFIG_GLOBAL = global;
});

afterEach(() => {
  for (const key of ['GIT_CONFIG_GLOBAL', 'GIT_DIR', 'PATH']) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
  rmSync(dir, { force: true, recursive: true });
});

describe('resolveGitIdentityEnv', () => {
  it('passes the global name and email, and nothing from the repo', () => {
    execFileSync('git', ['init', '-q'], { cwd: project });
    execFileSync('git', ['config', 'user.name', 'Repo'], { cwd: project });
    execFileSync('git', ['config', 'user.email', 'repo@x'], { cwd: project });
    writeFileSync(global, '');
    expect(resolveGitIdentityEnv(project)).toEqual([]);

    writeFileSync(global, '[user]\nname = Zoë "Z" $HOME\nemail = z@x\n');
    expect(resolveGitIdentityEnv(project)).toEqual([
      'CCPOD_GIT_USER_NAME=Zoë Z $HOME',
      'CCPOD_GIT_USER_EMAIL=z@x',
    ]);
  });

  it('follows the includes of the global config, also those by directory', () => {
    execFileSync('git', ['init', '-q'], { cwd: project });
    writeFileSync(join(dir, 'work'), '[user]\nemail = me@work\n');
    writeFileSync(
      global,
      '[user]\nemail = me@home\n[includeIf "gitdir:**/project/"]\npath = work\n',
    );
    expect(resolveGitIdentityEnv(project)).toEqual([
      'CCPOD_GIT_USER_EMAIL=me@work',
    ]);
    expect(resolveGitIdentityEnv(dir)).toEqual([
      'CCPOD_GIT_USER_EMAIL=me@home',
    ]);
  });

  it('flattens control characters and drops empty or oversized values', () => {
    writeFileSync(global, '[user]\nname = "a\\nb\\tc"\nemail = "  "\n');
    expect(resolveGitIdentityEnv(project)).toEqual([
      'CCPOD_GIT_USER_NAME=a b c',
    ]);
    writeFileSync(global, `[user]\nname = ${'x'.repeat(300)}\n`);
    expect(resolveGitIdentityEnv(project)).toEqual([]);
  });

  it('is empty when git is missing or its config is broken', () => {
    writeFileSync(global, '[user\n');
    expect(resolveGitIdentityEnv(project)).toEqual([]);
    writeFileSync(global, '[user]\nname = a\n');
    process.env.PATH = dir;
    expect(resolveGitIdentityEnv(project)).toEqual([]);
  });
});
