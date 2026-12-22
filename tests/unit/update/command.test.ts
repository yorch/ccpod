import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';

let failure: Error;
const realUpdater = await import('../../../src/update/updater.ts');
mock.module('../../../src/update/updater.ts', () => ({
  ...realUpdater,
  downloadAndReplace: async () => {
    throw failure;
  },
  fetchLatestRelease: async () => ({ version: 'v999.0.0' }),
  getAssetName: () => 'ccpod-linux-x64',
  isCompiledBinary: () => true,
}));

const { default: update } = await import('../../../src/cli/commands/update.ts');

let errors: string[] = [];
let out: string[] = [];
const spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  errors = [];
  out = [];
  spies.push(
    spyOn(console, 'log').mockImplementation((m) => out.push(String(m))),
    spyOn(console, 'error').mockImplementation((m) => errors.push(String(m))),
    spyOn(process.stdout, 'write').mockImplementation((() => true) as never),
    spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never),
  );
});

afterEach(() => {
  for (const spy of spies.splice(0)) {
    spy.mockRestore();
  }
});

const run = () => update.run?.({ args: {}, rawArgs: [] } as never);

describe('ccpod update when the binary cannot be replaced', () => {
  it.each(['EACCES', 'EPERM'])(
    'exits 1 and suggests sudo on %s',
    async (code) => {
      failure = Object.assign(new Error('nope'), { code });
      await expect(run()).rejects.toThrow('exit 1');
      expect(errors.join('\n')).toContain('sudo ccpod update');
      expect(out.join('\n')).not.toContain('Updated to');
    },
  );

  it('passes any other failure on without claiming success', async () => {
    failure = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    await expect(run()).rejects.toThrow('disk full');
    expect(out.join('\n')).not.toContain('Updated to');
  });
});
