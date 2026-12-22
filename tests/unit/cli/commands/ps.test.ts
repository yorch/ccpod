import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';

type ExecResult = { exitCode: number; stdout: string; stderr: string };

const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stderr: '', stdout });
let ps: ExecResult = ok();
const dockerExecMock = mock(
  async (args: string[]): Promise<ExecResult> =>
    args[0] === 'inspect' ? ok('137\tunhealthy') : ps,
);
const realDocker = await import('../../../../src/runtime/docker.ts');
mock.module('../../../../src/runtime/docker.ts', () => ({
  ...realDocker,
  dockerExec: dockerExecMock,
}));

const { default: psCommand } = await import(
  '../../../../src/cli/commands/ps.ts'
);

const row = (name: string, state = 'running') =>
  [`id-${name}`, name, state, 'img', 'status', 'work', 'h', '/w', 'main'].join(
    '\t',
  );

let out: string[] = [];
let errors: string[] = [];
const spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  ps = ok();
  out = [];
  errors = [];
  dockerExecMock.mockClear();
  spies.push(
    spyOn(console, 'log').mockImplementation((m) => out.push(String(m))),
    spyOn(console, 'error').mockImplementation((m) => errors.push(String(m))),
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

const run = (args: Record<string, unknown> = {}) =>
  psCommand.run?.({
    args: { all: false, details: false, json: false, ...args },
    rawArgs: [],
  } as never);

describe('ccpod ps', () => {
  it('exits 1 when Docker is unreachable instead of listing nothing', async () => {
    ps = { exitCode: 1, stderr: 'Cannot connect to the daemon', stdout: '' };
    await expect(run()).rejects.toThrow('exit 1');
    expect(errors.join('\n')).toContain('Cannot connect to the daemon');
    expect(out).toEqual([]);
  });

  it('lists only running containers unless --all is given', async () => {
    await run();
    expect(dockerExecMock.mock.calls[0]?.[0]).not.toContain('-a');
    expect(out.join('\n')).toContain('--all');

    dockerExecMock.mockClear();
    out = [];
    await run({ all: true });
    expect(dockerExecMock.mock.calls[0]?.[0]).toContain('-a');
    expect(out.join('\n')).not.toContain('--all');
  });

  it('narrows the query with --profile and rejects an unsafe name', async () => {
    await run({ profile: 'work' });
    expect(dockerExecMock.mock.calls[0]?.[0]).toContain(
      'label=ccpod.profile=work',
    );

    dockerExecMock.mockClear();
    await expect(run({ profile: '../etc' })).rejects.toThrow('exit 1');
    expect(dockerExecMock).not.toHaveBeenCalled();
  });

  it('includes exit code and health in --json output', async () => {
    ps = ok(row('a', 'exited'));
    await run({ all: true, json: true });
    expect(JSON.parse(out.join('\n'))).toMatchObject([
      { exitCode: 137, health: 'unhealthy', name: 'a', state: 'exited' },
    ]);
  });

  it('never truncates container names', async () => {
    const stem = `ccpod-svc-${'x'.repeat(60)}`;
    ps = ok(`${row(`${stem}-db`)}\n${row(`${stem}-redis`)}`);
    await run();
    const table = out.join('\n');
    expect(table).toContain(`${stem}-db`);
    expect(table).toContain(`${stem}-redis`);
  });

  it('inspects and shows health only with --details', async () => {
    ps = ok(row('a'));
    await run();
    expect(dockerExecMock).toHaveBeenCalledTimes(1);
    expect(out.join('\n')).not.toContain('unhealthy');

    await run({ details: true });
    expect(out.join('\n')).toContain('unhealthy');
    expect(out.join('\n')).toContain('137');
  });
});
