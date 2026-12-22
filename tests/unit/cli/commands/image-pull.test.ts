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

let present = true;
let pullExit = 0;
const dockerExecMock = mock(async (_args: string[]) => ({
  exitCode: present ? 0 : 1,
  stderr: '',
  stdout: '',
}));
const dockerSpawnMock = mock(async (_args: string[]) => pullExit);
const realDocker = await import('../../../../src/runtime/docker.ts');
mock.module('../../../../src/runtime/docker.ts', () => ({
  ...realDocker,
  dockerExec: dockerExecMock,
  dockerSpawn: dockerSpawnMock,
}));

const { default: pull } = await import(
  '../../../../src/cli/commands/image/pull.ts'
);

let home: string;
let errors: string[] = [];
const spies: { mockRestore(): void }[] = [];

function profile(image: string) {
  mkdirSync(join(home, 'profiles', 'work'), { recursive: true });
  writeFileSync(
    join(home, 'profiles', 'work', 'profile.yml'),
    `name: work\nconfig:\n  source: local\nimage:\n${image}\n`,
  );
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ccpod-pull-'));
  process.env.CCPOD_TEST_DIR = home;
  present = true;
  pullExit = 0;
  errors = [];
  dockerExecMock.mockClear();
  dockerSpawnMock.mockClear();
  spies.push(
    spyOn(console, 'log').mockImplementation(() => {}),
    spyOn(console, 'error').mockImplementation((m) => errors.push(String(m))),
    spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never),
  );
});

afterEach(() => {
  delete process.env.CCPOD_TEST_DIR;
  rmSync(home, { force: true, recursive: true });
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
});

const run = (force = false) =>
  pull.run?.({ args: { force, profile: 'work' }, rawArgs: [] } as never);
const pulls = () => dockerSpawnMock.mock.calls.map((c) => c[0]);

describe('ccpod image pull', () => {
  it('pulls the profile image only when it is missing', async () => {
    profile('  use: example.test/img:1');
    await run();
    expect(pulls()).toEqual([]);

    present = false;
    await run();
    expect(pulls()).toEqual([['pull', 'example.test/img:1']]);
  });

  it('pulls a present image again with --force', async () => {
    profile('  use: example.test/img:1');
    await run(true);
    expect(pulls()).toEqual([['pull', 'example.test/img:1']]);
  });

  it('fails when the pull fails', async () => {
    profile('  use: example.test/img:1');
    present = false;
    pullExit = 1;
    await expect(run()).rejects.toThrow(/docker pull failed/);
  });

  it.each(['  use: build', '  dockerfile: Dockerfile'])(
    'exits 1 and points at image build for %s',
    async (image) => {
      profile(image);
      await expect(run(true)).rejects.toThrow('exit 1');
      expect(errors.join('\n')).toContain('ccpod image build');
      expect(pulls()).toEqual([]);
    },
  );
});
