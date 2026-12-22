import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import type {
  BuildSpecOptions,
  ContainerSpec,
} from '../../../../src/container/builder.ts';
import type { ResolvedConfig } from '../../../../src/types/index.ts';

const state: {
  authType: 'proxy' | 'api-key';
  nextSignal: 'SIGHUP' | 'SIGINT' | 'SIGTERM' | null;
  signals: (AbortSignal | undefined)[];
  exits: number[];
  claudeArgs: string[];
  specOpts?: BuildSpecOptions;
} = {
  authType: 'proxy',
  claudeArgs: [],
  exits: [],
  nextSignal: null,
  signals: [],
};

mock.module('../../../../src/cli/commands/_setup.ts', () => ({
  setupContainer: async (args: { claudeArgs: string[] }) => {
    state.claudeArgs = args.claudeArgs;
    return {
      config: { auth: { type: state.authType } } as ResolvedConfig,
      networkName: 'test-network',
    };
  },
}));
const realBuilder = await import('../../../../src/container/builder.ts');
mock.module('../../../../src/container/builder.ts', () => ({
  ...realBuilder,
  buildContainerSpec: (...args: unknown[]) => {
    state.specOpts = args[4] as BuildSpecOptions;
    return { name: 'ccpod-run-test', proxyAuth: true } as ContainerSpec;
  },
}));
const realRunner = await import('../../../../src/container/runner.ts');

mock.module('../../../../src/container/runner.ts', () => ({
  ...realRunner,
  runContainer: async (
    _spec: ContainerSpec,
    _deps: unknown,
    signal?: AbortSignal,
  ) => {
    state.signals.push(signal);
    if (state.nextSignal) {
      process.emit(state.nextSignal);
      state.nextSignal = null;
    }
    return signal?.aborted ? 130 : 0;
  },
}));
mock.module('../../../../src/cli/auth-proxy.ts', () => ({
  withAuthProxy: async (
    _config: ResolvedConfig,
    _needed: boolean,
    fn: (proxy: { baseUrl: string; sentinelKey: string }) => unknown,
  ) =>
    fn(
      _config.auth.type === 'proxy'
        ? { baseUrl: 'http://proxy', sentinelKey: 'sentinel' }
        : null,
    ),
}));
const realDocker = await import('../../../../src/runtime/docker.ts');

mock.module('../../../../src/runtime/docker.ts', () => ({
  ...realDocker,
  dockerExec: async () => ({ exitCode: 0, stderr: '', stdout: '' }),
}));

const command = (await import('../../../../src/cli/commands/run.ts')).default;
const { installSignalForwarding } = await import(
  '../../../../src/cli/signals.ts'
);
const originalExit = process.exit;
const originalTty = process.stdin.isTTY;
const originalLog = console.log;
const originalStdoutTty = process.stdout.isTTY;

function setTty(value: boolean | undefined, stream: object = process.stdin) {
  Object.defineProperty(stream, 'isTTY', { configurable: true, value });
}

beforeEach(() => {
  state.authType = 'proxy';
  state.nextSignal = null;
  state.signals = [];
  state.exits = [];
  setTty(true);
  setTty(true, process.stdout);
  process.exit = ((code?: number) => {
    state.exits.push(code ?? 0);
  }) as typeof process.exit;
});

afterEach(() => {
  process.exit = originalExit;
  console.log = originalLog;
  setTty(originalTty);
  setTty(originalStdoutTty, process.stdout);
  state.nextSignal = null;
});

describe('run proxy cancellation wiring', () => {
  it('keeps ordinary non-proxy interactive runs on native terminal forwarding', async () => {
    state.authType = 'api-key';
    const before = process.listenerCount('SIGINT');
    await command.run({
      args: { rebuild: false, state: true },
      rawArgs: [],
    } as Parameters<typeof command.run>[0]);

    expect(state.signals).toEqual([undefined]);
    expect(state.exits).toEqual([0]);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  for (const signalName of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    it(`passes ${signalName} cancellation to an interactive proxy run`, async () => {
      state.nextSignal = signalName;
      const before = process.listenerCount(signalName);
      const context = {
        args: { rebuild: false, state: true },
        rawArgs: [],
      } as Parameters<typeof command.run>[0];

      await command.run(context);

      expect(state.signals).toHaveLength(1);
      expect(state.signals[0]?.aborted).toBe(true);
      expect(state.exits).toEqual([130]);
      expect(process.listenerCount(signalName)).toBe(before);
    });
  }
});

describe('run arguments', () => {
  const run = (rawArgs: string[], args = {}) =>
    command.run({
      args: { rebuild: false, state: true, ...args },
      rawArgs,
    } as Parameters<typeof command.run>[0]);

  it('puts claude options first and separates the prompt with --', async () => {
    await run(['fix it', '--', '--model', 'opus']);
    expect(state.claudeArgs).toEqual(['--model', 'opus', '-p', '--', 'fix it']);
  });

  it('gives a headless run a one-off container unless it is named', async () => {
    await run(['fix it']);
    expect(state.specOpts?.oneOff).toBe(true);
    const first = state.specOpts?.session;
    expect(first).toMatch(/^run-[0-9a-f]{8}$/);
    await run(['fix it']);
    expect(state.specOpts?.session).not.toBe(first);

    await run(['--session', 'ci', 'fix it'], { session: 'ci' });
    expect(state.claudeArgs.at(-1)).toBe('fix it');
    expect(state.specOpts).toMatchObject({ oneOff: false, session: 'ci' });

    await run([]);
    expect(state.specOpts?.oneOff).toBe(false);
    expect(state.specOpts?.session).toBeUndefined();
  });

  it('rejects an unquoted prompt instead of running its first word', async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: string) => errors.push(line);
    try {
      await run(['fix', 'the', 'tests']);
    } finally {
      console.error = original;
    }
    expect(state.exits).toEqual([1]);
    expect(errors.join()).toContain("Unexpected argument 'the'");
    expect(state.signals).toEqual([]);
  });

  it('refuses an interactive run without a terminal', async () => {
    setTty(false);
    await run([]);
    expect(state.exits).toEqual([1]);
    expect(state.signals).toEqual([]);
  });

  it('treats a passed-through -p as headless and keeps stdout clean', async () => {
    setTty(false);
    await run(['--', '-p', 'hi']);
    expect(state.exits).toEqual([0]);
    expect(console.log).toBe(console.error);
  });
});

it('leaves SIGHUP alone without a terminal, so nohup keeps working', () => {
  const before = process.listenerCount('SIGHUP');
  setTty(false, process.stdout);
  const redirected = installSignalForwarding();
  expect(process.listenerCount('SIGHUP')).toBe(before);
  redirected.detach();
  setTty(true, process.stdout);
  const interactive = installSignalForwarding();
  expect(process.listenerCount('SIGHUP')).toBe(before + 1);
  interactive.detach();
});
