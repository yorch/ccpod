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
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
const { default: profileDelete } = await import(
  '../../../../src/cli/commands/profile/delete.ts'
);
const { claimPluginsNotice, projectVolumeName } = await import(
  '../../../../src/plugins/profile-volumes.ts'
);
const { default: update } = await import(
  '../../../../src/cli/commands/plugins/update.ts'
);

const VOLUME = projectVolumeName(
  'work',
  { pluginIsolation: 'per-project' },
  process.cwd(),
);
const OTHER = 'ccpod-plugins-work.0123456789abcdef';
// `work-2` must never be taken for a project of `work`.
const ALL = `ccpod-plugins-work\n${VOLUME}\n${OTHER}\nccpod-plugins-work-2\nccpod-plugins-work-2.0123456789abcdef\n`;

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
  it('lists the entries of the project volume, hiding dot files', async () => {
    results.run = ok('.cache\nfoo\nbar');
    await runList({ json: true });
    expect(JSON.parse(out.join('\n'))).toEqual({
      plugins: ['foo', 'bar'],
      profile: 'work',
      volume: VOLUME,
    });
  });

  it('uses the shared volume with pluginIsolation: per-profile', async () => {
    writeFileSync(
      join(home, 'profiles', 'work', 'profile.yml'),
      'name: work\nconfig:\n  source: local\npluginIsolation: per-profile\n',
    );
    await runList({ json: true });
    expect(JSON.parse(out.join('\n')).volume).toBe('ccpod-plugins-work');
  });

  it('lists every volume of the profile with --all', async () => {
    results['volume ls'] = ok(ALL);
    results['volume inspect'] = ok(
      JSON.stringify([
        { Labels: { 'ccpod.workdir': '/some, where' }, Name: OTHER },
      ]),
    );
    results.run = ok('foo');
    await runList({ all: true, json: true });
    expect(JSON.parse(out.join('\n')).volumes).toEqual([
      {
        inUse: false,
        plugins: ['foo'],
        project: null,
        volume: 'ccpod-plugins-work',
      },
      { inUse: true, plugins: ['foo'], project: null, volume: VOLUME },
      { inUse: true, plugins: ['foo'], project: '/some, where', volume: OTHER },
    ]);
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

  it('removes the project volume with --reset', async () => {
    await runUpdate({ reset: true });
    expect(removals().map((c) => c[0])).toEqual([['volume', 'rm', VOLUME]]);
  });

  it('removes every volume of the profile with --reset --all', async () => {
    results['volume ls'] = ok(ALL);
    await runUpdate({ all: true, reset: true });
    expect(removals().map((c) => c[0]?.[2])).toEqual([
      'ccpod-plugins-work',
      VOLUME,
      OTHER,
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
    await expect(runUpdate({ reset: true })).rejects.toThrow('exit 1');
  });
});

describe('ccpod profile delete', () => {
  it('removes all plugins volumes of that profile only', async () => {
    results['volume ls'] = ok(ALL);
    await profileDelete.run?.({
      args: { force: true, name: 'work' },
      rawArgs: [],
    } as never);
    expect(removals().map((c) => c[0]?.[2])).toEqual([
      'ccpod-plugins-work',
      VOLUME,
      OTHER,
    ]);
  });
});

describe('claimPluginsNotice', () => {
  const perProject = { pluginIsolation: 'per-project' } as const;

  it('is true once when there is an old shared volume', async () => {
    expect(
      await claimPluginsNotice('work', { pluginIsolation: 'per-profile' }),
    ).toBe(false);
    expect(await claimPluginsNotice('work', perProject)).toBe(true);
    expect(await claimPluginsNotice('work', perProject)).toBe(false);
  });

  it('asks Docker once when there is none', async () => {
    results['volume inspect'] = missing;
    expect(await claimPluginsNotice('work', perProject)).toBe(false);
    expect(await claimPluginsNotice('work', perProject)).toBe(false);
    expect(dockerExecMock).toHaveBeenCalledTimes(1);
    expect(readdirSync(join(home, 'profiles', 'work'))).toContain(
      '.ccpod-plugins-notice',
    );
  });
});
