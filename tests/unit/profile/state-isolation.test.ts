import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateState } from '../../../src/cli/commands/state/isolate.ts';
import { computeProjectHash } from '../../../src/container/builder.ts';
import type { CcpodContainer } from '../../../src/container/list.ts';
import { getStateDir } from '../../../src/profile/manager.ts';
import {
  claimStateNotice,
  sharesStateByDefault,
} from '../../../src/profile/state-isolation.ts';

const YAML = `# my profile
name: p
config:
  source: local # keep me
state: persistent
`;
let home: string;
let projects: string;
let log: ReturnType<typeof spyOn>;
let shared: string;
let profileYml: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ccpod-isolate-'));
  projects = mkdtempSync(join(tmpdir(), 'ccpod-isolate-projects-'));
  process.env.CCPOD_TEST_DIR = home;
  log = spyOn(console, 'log').mockImplementation(() => {});
  shared = join(home, 'state', 'p');
  mkdirSync(join(shared, 'projects', '-workspace'), { recursive: true });
  writeFileSync(join(shared, 'projects', '-workspace', 's.jsonl'), 'chat');
  utimesSync(join(shared, 'projects', '-workspace', 's.jsonl'), 1000, 1000);
  writeFileSync(join(shared, 'history.jsonl'), 'prompts');
  mkdirSync(join(home, 'profiles', 'p'), { recursive: true });
  profileYml = join(home, 'profiles', 'p', 'profile.yml');
  writeFileSync(profileYml, YAML);
});
afterEach(() => {
  delete process.env.CCPOD_TEST_DIR;
  log.mockRestore();
  rmSync(home, { force: true, recursive: true });
  rmSync(projects, { force: true, recursive: true });
});

const project = (name: string) => {
  const dir = join(projects, name);
  mkdirSync(dir, { recursive: true });
  return dir;
};
const stateOf = (dir: string) => join(shared, computeProjectHash(dir));
const container = (state: string) =>
  ({ state, type: 'main' }) as CcpodContainer;
const isolate = (
  dir: string,
  choice: 'cancel' | 'copy' | 'fresh' = 'copy',
  list: () => Promise<CcpodContainer[]> = async () => [],
) => isolateState('p', dir, { choose: async () => choice, list });

describe('ccpod state isolate', () => {
  it('copies the shared history and keeps the original and the comments', async () => {
    const a = project('a');
    // What an earlier `ccpod run` leaves behind: directories, no history.
    mkdirSync(join(getStateDir('p', computeProjectHash(a), a), 'todos'));
    await isolate(a);
    const copy = join(stateOf(a), 'projects', '-workspace', 's.jsonl');
    expect(readFileSync(copy, 'utf8')).toBe('chat');
    expect(statSync(copy).mtimeMs).toBe(1_000_000);
    expect(readFileSync(join(stateOf(a), 'history.jsonl'), 'utf8')).toBe(
      'prompts',
    );
    expect(readFileSync(join(stateOf(a), '.ccpod-project'), 'utf8')).toBe(a);
    expect(statSync(stateOf(a)).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(shared, 'history.jsonl'), 'utf8')).toBe('prompts');
    expect(readFileSync(profileYml, 'utf8')).toBe(
      `${YAML}stateIsolation: per-project\n`,
    );
  });

  it('is idempotent, and gives another project its own copy later', async () => {
    const a = project('a');
    await isolate(a);
    writeFileSync(join(stateOf(a), 'history.jsonl'), 'newer');
    await isolate(a);
    expect(readFileSync(join(stateOf(a), 'history.jsonl'), 'utf8')).toBe(
      'newer',
    );
    const b = project('b');
    await isolate(b);
    // Only the shared part: nothing of project a.
    expect(readdirSync(stateOf(b)).sort()).toEqual([
      '.ccpod-project',
      'history.jsonl',
      'projects',
    ]);
    expect(readFileSync(join(stateOf(b), 'history.jsonl'), 'utf8')).toBe(
      'prompts',
    );
  });

  it('finishes after a crash between the copy and the profile change', async () => {
    const a = project('a');
    await isolate(a);
    writeFileSync(profileYml, YAML);
    mkdirSync(join(home, 'state', `.isolate-p-${computeProjectHash(a)}`));
    await isolate(a);
    expect(readFileSync(profileYml, 'utf8')).toContain('per-project');
    const b = project('b');
    mkdirSync(
      join(home, 'state', `.isolate-p-${computeProjectHash(b)}`, 'half'),
      {
        recursive: true,
      },
    );
    await isolate(b);
    expect(existsSync(join(stateOf(b), 'half'))).toBe(false);
  });

  it('changes nothing while a container is active, or one starts meanwhile', async () => {
    const a = project('a');
    await expect(
      isolate(a, 'copy', async () => [container('running')]),
    ).rejects.toThrow(/ccpod down/);
    let calls = 0;
    await expect(
      isolate(a, 'copy', async () =>
        ++calls > 1 ? [container('created')] : [],
      ),
    ).rejects.toThrow(/created/);
    expect(readFileSync(profileYml, 'utf8')).toBe(YAML);
    expect(existsSync(join(stateOf(a), 'history.jsonl'))).toBe(false);
    expect(readdirSync(join(home, 'state'))).toEqual(['p']);
  });

  it('fresh copies nothing, cancel does nothing', async () => {
    const a = project('a');
    await isolate(a, 'cancel');
    expect(readFileSync(profileYml, 'utf8')).toBe(YAML);
    await isolate(a, 'fresh');
    expect(readFileSync(profileYml, 'utf8')).toContain('per-project');
    expect(existsSync(stateOf(a))).toBe(false);
    expect(existsSync(join(shared, 'history.jsonl'))).toBe(true);
  });

  it('does not follow links a container planted', async () => {
    const secret = project('secret');
    writeFileSync(join(secret, 'key'), 'SECRET');
    symlinkSync(secret, join(shared, 'plans'));
    symlinkSync(join(secret, 'key'), join(shared, 'projects', 'key'));
    const a = project('a');
    await isolate(a);
    expect(existsSync(join(stateOf(a), 'plans'))).toBe(false);
    expect(existsSync(join(stateOf(a), 'projects', 'key'))).toBe(false);
  });

  it('refuses a link planted where the project state goes', async () => {
    const victim = project('victim');
    const a = project('a');
    symlinkSync(victim, stateOf(a));
    await expect(isolate(a)).rejects.toThrow('symbolic link');
    expect(() => getStateDir('p', computeProjectHash(a), a)).toThrow(
      'symbolic link',
    );
    expect(readdirSync(victim)).toEqual([]);
    expect(readFileSync(profileYml, 'utf8')).toBe(YAML);
  });

  it('edits a profile.yml that is a link in place', async () => {
    const real = join(project('dotfiles'), 'profile.yml');
    writeFileSync(real, YAML);
    rmSync(profileYml);
    symlinkSync(real, profileYml);
    await isolate(project('a'));
    expect(readFileSync(real, 'utf8')).toContain('per-project');
  });
});

describe('shared state notice', () => {
  it('is for profiles that never chose, and shown once', () => {
    const persistent = {
      state: 'persistent' as const,
      stateIsolation: 'per-profile' as const,
    };
    expect(sharesStateByDefault('p', persistent)).toBe(true);
    expect(
      sharesStateByDefault('p', { ...persistent, state: 'ephemeral' }),
    ).toBe(false);
    writeFileSync(profileYml, `${YAML}stateIsolation: per-profile\n`);
    expect(sharesStateByDefault('p', persistent)).toBe(false);
    expect(claimStateNotice('p')).toBe(true);
    expect(claimStateNotice('p')).toBe(false);
  });
});
