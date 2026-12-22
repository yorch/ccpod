import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeProjectHash } from '../../../../src/container/builder.ts';

type ExecResult = { exitCode: number; stdout: string; stderr: string };

let ps: ExecResult;
const dockerExecMock = mock(async (_args: string[]): Promise<ExecResult> => ps);
const realDocker = await import('../../../../src/runtime/docker.ts');
mock.module('../../../../src/runtime/docker.ts', () => ({
  ...realDocker,
  dockerExec: dockerExecMock,
}));

let confirmAnswer = true;
const realPrompts = await import('@inquirer/prompts');
mock.module('@inquirer/prompts', () => ({
  ...realPrompts,
  confirm: async () => confirmAnswer,
}));

const { default: clearCommand } = await import(
  '../../../../src/cli/commands/state/clear.ts'
);

const originalCwd = process.cwd();
const spies: { mockRestore(): void }[] = [];
let errors: string[] = [];
let home: string;
let mine: string;
let other: string;

function profile(name: string, isolation: 'per-profile' | 'per-project') {
  const dir = join(home, 'profiles', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'profile.yml'),
    `name: ${name}\nconfig:\n  source: local\nstateIsolation: ${isolation}\n`,
  );
  const state = join(home, 'state', name);
  mine = join(state, computeProjectHash(process.cwd()));
  other = join(state, 'feedfacefeedface');
  mkdirSync(mine, { recursive: true });
  mkdirSync(other, { recursive: true });
  return state;
}

const run = (args: Record<string, unknown>) =>
  clearCommand.run?.({
    args: { all: false, force: true, ...args },
    rawArgs: [],
  } as never);

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ccpod-state-')));
  process.env.CCPOD_TEST_DIR = home;
  mkdirSync(join(home, 'project'));
  process.chdir(join(home, 'project'));
  ps = { exitCode: 0, stderr: '', stdout: '' };
  confirmAnswer = true;
  errors = [];
  dockerExecMock.mockClear();
  spies.push(
    spyOn(console, 'log').mockImplementation(() => {}),
    spyOn(process.stdout, 'write').mockImplementation((() => true) as never),
    spyOn(console, 'error').mockImplementation((m) => errors.push(String(m))),
    spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never),
  );
});

afterEach(() => {
  process.chdir(originalCwd);
  delete process.env.CCPOD_TEST_DIR;
  rmSync(home, { force: true, recursive: true });
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
});

const projectFilters = () =>
  (dockerExecMock.mock.calls[0]?.[0] ?? []).filter((a) =>
    a.startsWith('label=ccpod.project='),
  );

describe('ccpod state clear', () => {
  it('clears only the current project under per-project isolation', async () => {
    profile('iso', 'per-project');
    await run({ profile: 'iso' });
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(projectFilters()).toHaveLength(1);
  });

  it('clears every project with --all and checks containers of all of them', async () => {
    const state = profile('iso', 'per-project');
    await run({ all: true, profile: 'iso' });
    expect(existsSync(state)).toBe(false);
    expect(projectFilters()).toEqual([]);
  });

  it('clears the whole profile under per-profile isolation', async () => {
    const state = profile('shared', 'per-profile');
    await run({ profile: 'shared' });
    expect(existsSync(state)).toBe(false);
    expect(projectFilters()).toEqual([]);
  });

  it('exits 1 and keeps the state while a container runs', async () => {
    profile('iso', 'per-project');
    ps.stdout = 'id\tc\trunning\timg\tUp\tiso\th\t/w\tmain';
    await expect(run({ profile: 'iso' })).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('ccpod down');
    expect(existsSync(mine)).toBe(true);
  });

  it('exits 1 and keeps the state when Docker is unreachable', async () => {
    profile('iso', 'per-project');
    ps = { exitCode: 1, stderr: 'Cannot connect to the daemon', stdout: '' };
    await expect(run({ profile: 'iso' })).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('Cannot connect to the daemon');
    expect(existsSync(mine)).toBe(true);
  });

  it('keeps the state when the confirmation is declined', async () => {
    profile('iso', 'per-project');
    confirmAnswer = false;
    await run({ force: false, profile: 'iso' });
    expect(existsSync(mine)).toBe(true);
  });
});
