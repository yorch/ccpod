import { beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { profileConfigSchema } from '../../../src/config/schema.ts';

const spawned: Array<{ args: string[]; env?: Record<string, string> }> = [];
let execResult = { exitCode: 0, stderr: '', stdout: '' };
const real = await import('../../../src/runtime/docker.ts');
mock.module('../../../src/runtime/docker.ts', () => ({
  ...real,
  dockerExec: async () => execResult,
  dockerSpawn: async (args: string[], env?: Record<string, string>) => {
    spawned.push({ args, env });
    return 0;
  },
}));
const { installedPlugins, updatePlugins } = await import(
  '../../../src/plugins/update.ts'
);

beforeEach(() => {
  spawned.length = 0;
});

describe('installedPlugins', () => {
  it('lists the plugin ids, and none for an empty volume', async () => {
    execResult = {
      exitCode: 0,
      stderr: '',
      stdout: '{"version":2,"plugins":{"a@m":[],"--evil":[],"b@m":[]}}',
    };
    expect(await installedPlugins('v', 'img')).toEqual(['a@m', 'b@m']);
    execResult = { exitCode: 0, stderr: '', stdout: '' };
    expect(await installedPlugins('v', 'img')).toEqual([]);
  });

  it('throws when the volume cannot be read', async () => {
    execResult = { exitCode: 125, stderr: 'boom', stdout: '' };
    await expect(installedPlugins('v', 'img')).rejects.toThrow('boom');
  });
});

describe('updatePlugins', () => {
  it('passes the profile env by name and mounts no project or login', async () => {
    const profile = profileConfigSchema.parse({
      config: { source: 'local' },
      env: ['TOKEN=secret', 'DOCKER_HOST=tcp://x'],
      name: 'p',
      ssh: { agentForward: false },
    });
    await updatePlugins('vol', 'img', profile, ['a@m', 'b@m']);
    const [{ args, env } = { args: [] }] = spawned;
    expect(args.filter((_, i) => args[i - 1] === '-v')).toEqual([
      'vol:/ccpod/plugins',
    ]);
    expect(args.join(' ')).toContain('--cap-drop ALL');
    expect(args).toContain('no-new-privileges');
    expect(env).toEqual({ TOKEN: 'secret' });
    expect(args.join(' ')).not.toContain('secret');
    expect(args.slice(-3)).toEqual(['sh', 'a@m', 'b@m']);
    expect(args.join(' ')).toContain('claude plugin marketplace update');
  });

  it('keeps the key of auth.viaProxy out', async () => {
    process.env.CCPOD_TEST_KEY = 'sk-SECRET';
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const profile = profileConfigSchema.parse({
        auth: { keyEnv: 'CCPOD_TEST_KEY', viaProxy: true },
        config: { source: 'local' },
        env: ['KEEP=1', 'CCPOD_TEST_KEY', 'COPY=$' + '{CCPOD_TEST_KEY}'],
        name: 'p',
        ssh: { agentForward: false },
      });
      await updatePlugins('vol', 'img', profile, ['a@m']);
      expect(spawned[0]?.env).toEqual({ KEEP: '1' });
    } finally {
      delete process.env.CCPOD_TEST_KEY;
      warn.mockRestore();
    }
  });
});
