import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type ExecResult = { exitCode: number; stdout: string; stderr: string };

const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stderr: '', stdout });
const failed = (stderr: string) => ({ exitCode: 1, stderr, stdout: '' });
const missing = failed('Error: no such volume');
const unreachable = failed('Cannot connect to the Docker daemon');

// Keyed by the first two words of the docker command.
let results: Record<string, ExecResult> = {};
const dockerExecMock = mock(
  async (args: string[]): Promise<ExecResult> =>
    results[args[0] === 'run' ? 'run' : `${args[0]} ${args[1]}`] ?? ok(),
);
const realDocker = await import('../../../../src/runtime/docker.ts');
mock.module('../../../../src/runtime/docker.ts', () => ({
  ...realDocker,
  dockerExec: dockerExecMock,
}));

const { default: list } = await import(
  '../../../../src/cli/commands/plugins/list.ts'
);
const { default: update } = await import(
  '../../../../src/cli/commands/plugins/update.ts'
);

let home: string;
let out: string[] = [];
let previousExitCode: typeof process.exitCode;
const spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ccpod-plugins-'));
  process.env.CCPOD_TEST_DIR = home;
  mkdirSync(join(home, 'profiles', 'work'), { recursive: true });
  writeFileSync(
    join(home, 'profiles', 'work', 'profile.yml'),
    'name: work\nconfig:\n  source: local\n',
  );
  results = {};
  out = [];
  previousExitCode = process.exitCode;
  dockerExecMock.mockClear();
  spies.push(
    spyOn(console, 'log').mockImplementation((m) => out.push(String(m))),
    spyOn(console, 'error').mockImplementation(() => {}),
    spyOn(process.stdout, 'write').mockImplementation((() => true) as never),
    spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never),
  );
});

afterEach(() => {
  process.exitCode = previousExitCode ?? 0;
  delete process.env.CCPOD_TEST_DIR;
  rmSync(home, { force: true, recursive: true });
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
});

const runList = (args: Record<string, unknown> = {}) =>
  list.run?.({
    args: { json: false, profile: 'work', ...args },
    rawArgs: [],
  } as never);
const runUpdate = (args: Record<string, unknown> = {}) =>
  update.run?.({
    args: { profile: 'work', reset: false, ...args },
    rawArgs: [],
  } as never);
const removals = () =>
  dockerExecMock.mock.calls.filter((c) => c[0]?.[1] === 'rm');

describe('ccpod plugins list', () => {
  it('lists the entries of the profile volume, hiding dot files', async () => {
    results.run = ok('.cache\nfoo\nbar');
    await runList({ json: true });
    expect(JSON.parse(out.join('\n'))).toEqual({
      plugins: ['foo', 'bar'],
      profile: 'work',
      volume: 'ccpod-plugins-work',
    });
  });

  it('does not start a container for a volume that does not exist', async () => {
    results['volume inspect'] = missing;
    await runList({ json: true });
    expect(JSON.parse(out.join('\n')).plugins).toEqual([]);
    expect(dockerExecMock).toHaveBeenCalledTimes(1);
  });

  it('fails when Docker is unreachable', async () => {
    results['volume inspect'] = unreachable;
    await expect(runList()).rejects.toThrow(/Cannot connect/);
  });

  it('exits 1 when the volume cannot be read', async () => {
    results.run = failed('pull access denied for alpine');
    await runList();
    expect(process.exitCode).toBe(1);
    expect(out.join('\n')).not.toContain('No plugins installed');
  });

  it('exits 1 for a profile that does not exist', async () => {
    await expect(runList({ profile: 'nope' })).rejects.toThrow('exit 1');
    expect(dockerExecMock).not.toHaveBeenCalled();
  });
});

describe('ccpod plugins update', () => {
  it('removes nothing without --reset', async () => {
    await runUpdate();
    expect(removals()).toEqual([]);
  });

  it('removes the profile volume with --reset', async () => {
    await runUpdate({ reset: true });
    expect(removals().map((c) => c[0])).toEqual([
      ['volume', 'rm', 'ccpod-plugins-work'],
    ]);
  });

  it('removes nothing when there is no volume', async () => {
    results['volume inspect'] = missing;
    await runUpdate({ reset: true });
    expect(removals()).toEqual([]);
  });

  it('fails when Docker is unreachable or refuses the removal', async () => {
    results['volume inspect'] = unreachable;
    await expect(runUpdate({ reset: true })).rejects.toThrow(/Cannot connect/);

    results = { 'volume rm': failed('volume is in use') };
    await expect(runUpdate({ reset: true })).rejects.toThrow(/in use/);
  });
});
