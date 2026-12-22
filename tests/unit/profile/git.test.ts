import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGit } from '../../../src/profile/git.ts';

// A fake `git` that prints its environment, so the test sees what git would.
const dir = mkdtempSync(join(tmpdir(), 'ccpod-git-env-'));
const saved = { ...process.env };

beforeAll(() => {
  writeFileSync(join(dir, 'git'), '#!/bin/sh\n/usr/bin/env\n');
  chmodSync(join(dir, 'git'), 0o755);
  process.env.PATH = `${dir}:${process.env.PATH}`;
});

afterAll(() => {
  process.env = saved;
  rmSync(dir, { force: true, recursive: true });
});

async function gitEnv(): Promise<string[]> {
  return (await createGit().raw(['status'])).split('\n');
}

describe('createGit', () => {
  it('forwards transport and credential vars the user exported', async () => {
    process.env.GIT_SSH_COMMAND = 'ssh -i key';
    process.env.GIT_ASKPASS = '/bin/askpass';
    process.env.GIT_SSL_CAINFO = '/ca.pem';
    process.env.GIT_CONFIG_COUNT = '1';
    process.env.GIT_CONFIG_KEY_0 = 'http.version';
    process.env.GIT_CONFIG_VALUE_0 = 'HTTP/1.1';
    const env = await gitEnv();
    expect(env).toContain('GIT_SSH_COMMAND=ssh -i key');
    expect(env).toContain('GIT_ASKPASS=/bin/askpass');
    expect(env).toContain('GIT_SSL_CAINFO=/ca.pem');
    expect(env).toContain('GIT_CONFIG_KEY_0=http.version');
  });

  it('does not forward repository-location vars inherited from a git hook', async () => {
    process.env.GIT_DIR = '/project/.git';
    process.env.GIT_WORK_TREE = '/project';
    const env = (await gitEnv()).join('\n');
    expect(env).not.toContain('GIT_DIR=');
    expect(env).not.toContain('GIT_WORK_TREE=');
  });
});
