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

let execResults: ExecResult[] = [];

const dockerExecMock = mock(
  async (_args: string[]): Promise<ExecResult> =>
    execResults.shift() ?? { exitCode: 0, stderr: '', stdout: '' },
);

const dockerSpawnMock = mock(async (_args: string[]): Promise<number> => 0);

mock.module('../../../../src/runtime/docker.ts', () => ({
  dockerExec: dockerExecMock,
  dockerSpawn: dockerSpawnMock,
}));

let confirmed = false;
const confirmMock = mock(async () => confirmed);
const realPrompts = await import('@inquirer/prompts');
mock.module('@inquirer/prompts', () => ({
  ...realPrompts,
  confirm: confirmMock,
}));

const { default: downCommand } = await import(
  '../../../../src/cli/commands/down.ts'
);

beforeEach(() => {
  execResults = [];
  dockerExecMock.mockClear();
  dockerSpawnMock.mockClear();
});

afterEach(() => {
  execResults = [];
});

describe('ccpod down --profile validation', () => {
  it('exits on invalid profile name with path separator', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        downCommand.run?.({
          args: { all: false, profile: '../etc' },
          rawArgs: [],
        } as never),
      ).rejects.toThrow('process.exit');
      expect(errorSpy.mock.calls.length).toBeGreaterThan(0);
      const msg = errorSpy.mock.calls[0][0] as string;
      expect(msg).toMatch(/Invalid profile name/);
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('exits on profile name with shell metacharacters', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        downCommand.run?.({
          args: { all: false, profile: 'foo;rm -rf' },
          rawArgs: [],
        } as never),
      ).rejects.toThrow('process.exit');
      expect(errorSpy.mock.calls[0][0] as string).toMatch(/Invalid profile/);
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('accepts a valid profile name and proceeds to docker ps', async () => {
    // docker ps returns empty → "No ccpod containers found"
    execResults = [{ exitCode: 0, stderr: '', stdout: '' }];
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await downCommand.run?.({
        args: { all: false, profile: 'my-profile' },
        rawArgs: [],
      } as never);
      // First dockerExec call should be `ps -a --filter ...`
      expect(dockerExecMock.mock.calls[0][0][0]).toBe('ps');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('accepts no profile flag (default behavior)', async () => {
    execResults = [{ exitCode: 0, stderr: '', stdout: '' }];
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await downCommand.run?.({
        args: { all: false, profile: undefined },
        rawArgs: [],
      } as never);
      expect(dockerExecMock.mock.calls[0][0][0]).toBe('ps');
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe('ccpod down scoping and failure handling', () => {
  it('--session stops only that session and keeps the shared network', async () => {
    const row = (id: string, type: string) =>
      [id, id, 'exited', 'img', 'Exited', 'p', 'h', '/w', type].join('\t');
    execResults = [
      { exitCode: 0, stderr: '', stdout: row('a1', 'main') },
      { exitCode: 0, stderr: '', stdout: '' }, // rm
      { exitCode: 0, stderr: '', stdout: row('db', 'db') }, // still there
    ];
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation(
      (() => true) as never,
    );
    try {
      await downCommand.run?.({
        args: { all: false, session: 'a' },
        rawArgs: [],
      } as never);
      const calls = dockerExecMock.mock.calls.map(([a]) => a);
      expect(calls[0]).toContain('label=ccpod.session=a');
      expect(calls[1]).toEqual(['rm', 'a1']);
      expect(calls.some(([c]) => c === 'network')).toBe(false);
    } finally {
      logSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });

  it('--all --profile X keeps the profile filter', async () => {
    execResults = [{ exitCode: 0, stderr: '', stdout: '' }];
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await downCommand.run?.({
        args: { all: true, profile: 'work' },
        rawArgs: [],
      } as never);
      const psArgs = dockerExecMock.mock.calls[0][0] as string[];
      expect(psArgs).toContain('label=ccpod.profile=work');
      // --all does not restrict to the current project
      expect(psArgs.some((a) => a.startsWith('label=ccpod.project='))).toBe(
        false,
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it('exits non-zero when docker ps fails instead of reporting nothing running', async () => {
    execResults = [
      {
        exitCode: 1,
        stderr: 'Cannot connect to the Docker daemon',
        stdout: '',
      },
    ];
    const exitSpy = spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        downCommand.run?.({
          args: { all: false, profile: undefined },
          rawArgs: [],
        } as never),
      ).rejects.toThrow('process.exit');
      expect(errorSpy.mock.calls[0][0] as string).toMatch(/Cannot connect/);
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('rejects an unexpected positional argument', async () => {
    const exitSpy = spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit');
    }) as never);
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        downCommand.run?.({
          args: { _: ['work'], all: false, profile: undefined },
          rawArgs: [],
        } as never),
      ).rejects.toThrow('process.exit');
      expect(errorSpy.mock.calls[0][0] as string).toMatch(/--profile/);
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('sets a non-zero exit code when stop/rm fails', async () => {
    const row = [
      'abc123',
      '/c1',
      'running',
      'img',
      'Up',
      'p',
      'h',
      '/w',
      'main',
    ].join('\t');
    execResults = [
      { exitCode: 0, stderr: '', stdout: `${row}\n` },
      { exitCode: 1, stderr: 'boom', stdout: '' },
    ];
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation(
      (() => true) as never,
    );
    const prev = process.exitCode;
    try {
      await downCommand.run?.({
        args: { all: true, profile: undefined },
        rawArgs: [],
      } as never);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = prev ?? 0;
      errorSpy.mockRestore();
      logSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });

  it('stops a container that started after it was listed', async () => {
    execResults = [
      {
        exitCode: 0,
        stderr: '',
        stdout: 'abc\tccpod-work-1\tcreated\timg\tCreated\twork\tdead',
      },
      { exitCode: 1, stderr: 'container is running: stop it', stdout: '' },
    ];
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await downCommand.run?.({ args: { all: false }, rawArgs: [] } as never);
      expect(process.exitCode ?? 0).toBe(0);
      expect(dockerExecMock.mock.calls.slice(1, 4).map((c) => c[0])).toEqual([
        ['rm', 'abc'],
        ['stop', '-t', '5', 'abc'],
        ['rm', 'abc'],
      ]);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('treats a stop that reports no such container as already gone', async () => {
    const row = [
      'abc123',
      '/c1',
      'running',
      'img',
      'Up',
      'p',
      'h',
      '/w',
      'main',
    ].join('\t');
    execResults = [
      { exitCode: 0, stderr: '', stdout: `${row}\n` },
      { exitCode: 1, stderr: 'Error: No such container: abc', stdout: '' },
    ];
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation(
      (() => true) as never,
    );
    const prev = process.exitCode;
    process.exitCode = 0;
    try {
      await downCommand.run?.({
        args: { all: true, profile: undefined },
        rawArgs: [],
      } as never);
      expect(process.exitCode).toBe(0);
    } finally {
      process.exitCode = prev ?? 0;
      errorSpy.mockRestore();
      logSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });
});

describe('ccpod down --all confirmation', () => {
  const row = (state: string) =>
    ['abc', '/c1', state, 'img', 'Up', 'p', 'other', '/w', 'main'].join('\t');

  async function down(
    state: string,
    opts: { force?: boolean; tty: boolean },
  ): Promise<string[]> {
    execResults = [{ exitCode: 0, stderr: '', stdout: `${row(state)}\n` }];
    const tty = process.stdin.isTTY;
    process.stdin.isTTY = opts.tty;
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation(
      (() => true) as never,
    );
    confirmMock.mockClear();
    try {
      await downCommand.run?.({
        args: { all: true, force: opts.force ?? false },
        rawArgs: [],
      } as never);
      return dockerExecMock.mock.calls.map(([args]) => args[0] as string);
    } finally {
      process.stdin.isTTY = tty;
      logSpy.mockRestore();
      writeSpy.mockRestore();
    }
  }

  it('asks before stopping containers of other projects', async () => {
    confirmed = false;
    expect(await down('running', { tty: true })).toEqual(['ps']);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    dockerExecMock.mockClear();
    confirmed = true;
    expect(await down('running', { tty: true })).toContain('stop');
  });

  it('does not ask with --force, without a TTY, or for stopped ones', async () => {
    expect(await down('running', { force: true, tty: true })).toContain('stop');
    expect(await down('running', { tty: false })).toContain('stop');
    expect(await down('exited', { tty: true })).toContain('rm');
    expect(confirmMock).not.toHaveBeenCalled();
  });
});
