import { beforeEach, describe, expect, it, mock } from 'bun:test';

type ExecResult = { exitCode: number; stdout: string; stderr: string };

let result: ExecResult;
const dockerExecMock = mock(
  async (_args: string[]): Promise<ExecResult> => result,
);
const realDocker = await import('../../../src/runtime/docker.ts');
mock.module('../../../src/runtime/docker.ts', () => ({
  ...realDocker,
  dockerExec: dockerExecMock,
}));

const { ensureVolume, listVolumeEntries, removeVolume, volumeExists } =
  await import('../../../src/plugins/volume.ts');

const failed = (stderr: string) => ({ exitCode: 1, stderr, stdout: '' });
const unreachable = failed('Cannot connect to the Docker daemon');

beforeEach(() => {
  result = { exitCode: 0, stderr: '', stdout: '' };
  dockerExecMock.mockClear();
});

describe('plugins volume', () => {
  it('tells a missing volume from an unreachable Docker', async () => {
    expect(await volumeExists('v')).toBe(true);

    result = failed('Error response from daemon: get v: no such volume');
    expect(await volumeExists('v')).toBe(false);

    result = unreachable;
    await expect(volumeExists('v')).rejects.toThrow(/Cannot connect/);
  });

  it('creates a labelled volume, also when another session just did', async () => {
    const volume = { labels: { a: '1', b: '/x, y=z' }, name: 'v' };
    await ensureVolume(volume);
    expect(dockerExecMock.mock.calls[0]?.[0]).toEqual([
      'volume',
      'create',
      '--label',
      'a=1',
      '--label',
      'b=/x, y=z',
      'v',
    ]);

    result = failed('Error: volume with name v already exists');
    await ensureVolume(volume);

    result = unreachable;
    await expect(ensureVolume(volume)).rejects.toThrow(/Cannot connect/);
  });

  it('says what to do about a volume that a container still uses', async () => {
    result = failed('remove v: volume is in use - [abc]');
    await expect(removeVolume('v')).rejects.toThrow(/ccpod down/);

    result = unreachable;
    await expect(removeVolume('v')).rejects.not.toThrow(/ccpod down/);
  });

  it('throws when a volume cannot be removed', async () => {
    result = failed('volume is in use');
    await expect(removeVolume('v')).rejects.toThrow(/in use/);
  });

  it('mounts read-only and returns one entry per line', async () => {
    result.stdout = 'a\r\n\n  b  \n';
    expect(await listVolumeEntries('v', '/p')).toEqual(['a', 'b']);
    expect(dockerExecMock.mock.calls[0]?.[0]).toContain('v:/p:ro');
  });

  it('throws rather than reporting an empty volume when it cannot be read', async () => {
    result = failed('Unable to find image alpine');
    await expect(listVolumeEntries('v', '/p')).rejects.toThrow(/alpine/);
  });
});
