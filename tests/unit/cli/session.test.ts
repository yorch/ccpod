import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import type { ContainerSpec } from '../../../src/container/builder.ts';
import type { ResolvedConfig } from '../../../src/types/index.ts';

const state: {
  nextSignal: 'SIGINT' | 'SIGTERM' | null;
  target: string | null;
  signals: (AbortSignal | undefined)[];
  createAllowed: boolean[];
} = {
  createAllowed: [],
  nextSignal: null,
  signals: [],
  target: null,
};
const proxyOptions: boolean[] = [];

mock.module('../../../src/cli/commands/_setup.ts', () => ({
  setupContainer: async () => ({
    config: { auth: { type: 'proxy' } } as ResolvedConfig,
    networkName: 'test-network',
  }),
}));
const realBuilder = await import('../../../src/container/builder.ts');
mock.module('../../../src/container/builder.ts', () => ({
  ...realBuilder,
  buildContainerSpec: () =>
    ({ name: 'ccpod-session-test', proxyAuth: true }) as ContainerSpec,
}));
const realRunner = await import('../../../src/container/runner.ts');
mock.module('../../../src/container/runner.ts', () => ({
  ...realRunner,
  findRunningShellTarget: async () => state.target,
  shellContainer: async (
    _spec: ContainerSpec,
    _deps: unknown,
    signal?: AbortSignal,
    options?: { allowCreate?: boolean },
  ) => {
    state.signals.push(signal);
    state.createAllowed.push(options?.allowCreate ?? false);
    if (state.nextSignal) {
      process.emit(state.nextSignal);
      state.nextSignal = null;
    }
    return signal?.aborted ? 130 : 0;
  },
}));
mock.module('../../../src/cli/auth-proxy.ts', () => ({
  withAuthProxy: async (
    _config: ResolvedConfig,
    needed: boolean,
    fn: (proxy: { baseUrl: string; sentinelKey: string } | null) => unknown,
  ) => {
    proxyOptions.push(needed);
    return fn(
      needed ? { baseUrl: 'http://proxy', sentinelKey: 'sentinel' } : null,
    );
  },
}));

const { runSession } = await import('../../../src/cli/session.ts');

beforeEach(() => {
  state.nextSignal = null;
  state.target = null;
  state.signals = [];
  state.createAllowed = [];
  proxyOptions.length = 0;
});

afterEach(() => {
  state.nextSignal = null;
});

describe('runSession proxy cancellation wiring', () => {
  it('passes Ctrl+C cancellation to a fresh proxy shell container', async () => {
    state.nextSignal = 'SIGINT';
    const before = process.listenerCount('SIGINT');

    const code = await runSession({});

    expect(code).toBe(130);
    expect(state.signals).toHaveLength(1);
    expect(state.createAllowed).toEqual([true]);
    expect(state.signals[0]?.aborted).toBe(true);
    expect(state.createAllowed).toEqual([true]);
    expect(proxyOptions).toEqual([true]);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  it('passes SIGTERM cancellation to a fresh proxy exec container', async () => {
    state.nextSignal = 'SIGTERM';
    const before = process.listenerCount('SIGTERM');

    const code = await runSession({}, ['claude', '--version'], false);

    expect(code).toBe(130);
    expect(state.signals[0]?.aborted).toBe(true);
    expect(state.createAllowed).toEqual([true]);
    expect(proxyOptions).toEqual([true]);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('does not install owned-container cancellation for a reused target', async () => {
    state.target = 'existing-container';
    const before = process.listenerCount('SIGTERM');

    const code = await runSession({});

    expect(code).toBe(0);
    expect(state.signals).toEqual([undefined]);
    expect(state.createAllowed).toEqual([false]);
    expect(proxyOptions).toEqual([false]);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('fails for a named session that is not running', async () => {
    const before = process.listenerCount('SIGINT');
    await expect(runSession({ session: 'a' })).rejects.toThrow(
      "Session 'a' is not running",
    );
    expect(state.signals).toEqual([]);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
