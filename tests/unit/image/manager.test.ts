import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OFFICIAL_IMAGE } from '../../../src/constants.ts';
import type { ImageDeps } from '../../../src/image/manager.ts';
import {
  assertHostnameFilterSupport,
  buildImage,
  ensureHostnameFilterSupport,
  ensureImage,
  ensureLocalImage,
  supportsPrivateCredentials,
  supportsProxySave,
  updateImage,
  warnOutdatedImage,
} from '../../../src/image/manager.ts';

type ExecResult = { exitCode: number; stdout: string; stderr: string };

function makeDeps(
  execResult: ExecResult = { exitCode: 0, stderr: '', stdout: '' },
  spawnResult = 0,
): {
  deps: ImageDeps;
  execMock: ReturnType<typeof mock>;
  spawnMock: ReturnType<typeof mock>;
} {
  const execMock = mock(
    async (_args: string[]): Promise<ExecResult> => execResult,
  );
  const spawnMock = mock(
    async (_args: string[]): Promise<number> => spawnResult,
  );
  return {
    deps: {
      dockerExec: execMock as ImageDeps['dockerExec'],
      dockerSpawn: spawnMock as ImageDeps['dockerSpawn'],
    },
    execMock,
    spawnMock,
  };
}

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'ccpod-imgmgr-test-'));
});

afterEach(() => {
  rmSync(testDir, { force: true, recursive: true });
});

describe('buildImage', () => {
  it('uses join(contextDir, dockerfile) when file exists there', async () => {
    writeFileSync(join(testDir, 'Dockerfile'), 'FROM scratch');
    const { deps, spawnMock } = makeDeps();

    await buildImage('Dockerfile', 'test:latest', testDir, deps);

    const args = (spawnMock.mock.calls[0] as [string[]])[0];
    const fIdx = args.indexOf('-f');
    expect(args[fIdx + 1]).toBe(join(testDir, 'Dockerfile'));
  });

  it('uses dockerfile as-is when not found in contextDir', async () => {
    const absDockerfile = '/some/absolute/Dockerfile';
    const { deps, spawnMock } = makeDeps();

    await buildImage(absDockerfile, 'test:latest', testDir, deps);

    const args = (spawnMock.mock.calls[0] as [string[]])[0];
    const fIdx = args.indexOf('-f');
    expect(args[fIdx + 1]).toBe(absDockerfile);
  });

  it('passes tag and contextDir correctly', async () => {
    writeFileSync(join(testDir, 'Dockerfile'), 'FROM scratch');
    const { deps, spawnMock } = makeDeps();

    await buildImage('Dockerfile', 'my-image:v1', testDir, deps);

    const args = (spawnMock.mock.calls[0] as [string[]])[0];
    expect(args).toContain('my-image:v1');
    expect(args[args.length - 1]).toBe(testDir);
  });

  it('throws on non-zero exit code', async () => {
    const { deps } = makeDeps(undefined, 2);
    await expect(
      buildImage('Dockerfile', 'test:latest', testDir, deps),
    ).rejects.toThrow('docker build failed (exit 2)');
  });
});

describe('ensureLocalImage', () => {
  it('skips build when image exists and force=false', async () => {
    const { deps, spawnMock } = makeDeps({
      exitCode: 0,
      stderr: '',
      stdout: '',
    });

    await ensureLocalImage('my-tag:latest', 'Dockerfile', testDir, false, deps);

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('builds when image is not found locally', async () => {
    const { deps, spawnMock } = makeDeps({
      exitCode: 1,
      stderr: '',
      stdout: '',
    });

    await ensureLocalImage('my-tag:latest', 'Dockerfile', testDir, false, deps);

    expect(spawnMock).toHaveBeenCalled();
  });

  it('builds when force=true even if image exists', async () => {
    const { deps, spawnMock } = makeDeps({
      exitCode: 0,
      stderr: '',
      stdout: '',
    });

    await ensureLocalImage('my-tag:latest', 'Dockerfile', testDir, true, deps);

    expect(spawnMock).toHaveBeenCalled();
  });
});

describe('ensureImage', () => {
  it('skips pull when image exists and force=false', async () => {
    const { deps, spawnMock } = makeDeps({
      exitCode: 0,
      stderr: '',
      stdout: '',
    });

    await ensureImage('ghcr.io/test:latest', false, deps);

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('pulls when image is not found locally', async () => {
    const { deps, spawnMock } = makeDeps({
      exitCode: 1,
      stderr: '',
      stdout: '',
    });

    await ensureImage('ghcr.io/test:latest', false, deps);

    const args = (spawnMock.mock.calls[0] as [string[]])[0];
    expect(args).toContain('pull');
    expect(args).toContain('ghcr.io/test:latest');
  });

  it('pulls when force=true even if image exists', async () => {
    const { deps, spawnMock } = makeDeps({
      exitCode: 0,
      stderr: '',
      stdout: '',
    });

    await ensureImage('ghcr.io/test:latest', true, deps);

    expect(spawnMock).toHaveBeenCalled();
  });

  it('throws when pull fails', async () => {
    const { deps } = makeDeps({ exitCode: 1, stderr: '', stdout: '' }, 1);

    await expect(
      ensureImage('ghcr.io/test:latest', false, deps),
    ).rejects.toThrow('docker pull failed');
  });
});

describe('buildImage absolute dockerfile', () => {
  it('does not join contextDir onto an absolute dockerfile path', async () => {
    const { deps, spawnMock } = makeDeps();
    await buildImage('/abs/elsewhere/Dockerfile', 'tag:1', '/ctx', deps);
    const args = spawnMock.mock.calls[0]?.[0] as string[];
    expect(args[args.indexOf('-f') + 1]).toBe('/abs/elsewhere/Dockerfile');
  });
});

describe('rebuild', () => {
  it('refreshes registry base images but survives local-only ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ccpod-rebuild-'));
    const file = join(dir, 'Dockerfile');
    writeFileSync(
      file,
      'ARG V=1\nFROM --platform=linux/amd64 node:26 AS build\nFROM my-local-base\nCOPY --from=build /a /a\nFROM build\nFROM x:$V\nFROM scratch\n',
    );
    const calls: string[][] = [];
    const deps = {
      dockerExec: mock(async () => ({ exitCode: 0, stderr: '', stdout: '' })),
      dockerSpawn: mock(async (args: string[]) => {
        calls.push(args);
        return args[1] === 'my-local-base' ? 1 : 0;
      }),
    } as unknown as ImageDeps;
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      await buildImage(file, 'tag', dir, deps, true);
    } finally {
      console.warn = originalWarn;
      rmSync(dir, { force: true, recursive: true });
    }
    expect(calls.slice(0, 2)).toEqual([
      ['pull', 'node:26'],
      ['pull', 'my-local-base'],
    ]);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toContain('--no-cache');
  });
});

describe('assertHostnameFilterSupport', () => {
  const check = (stdout: string, exitCode = 0) =>
    assertHostnameFilterSupport(
      'img',
      makeDeps({ exitCode, stderr: 'gone', stdout }).deps,
    );

  it('accepts an image labelled for it', async () => {
    await check('address,hostname\n');
  });

  it('refuses images without the label or with only the old filter', async () => {
    for (const label of ['', '<no value>', 'address', 'xhostname']) {
      await expect(check(label)).rejects.toThrow('does not support');
    }
    await expect(check('', 1)).rejects.toThrow('gone');
  });

  it('is what the official Dockerfile sets', async () => {
    const dockerfile = await Bun.file(
      join(import.meta.dir, '../../../docker/Dockerfile'),
    ).text();
    expect(dockerfile).toContain(
      'LABEL ccpod.network-filters="address,hostname"',
    );
  });
});

describe('ensureHostnameFilterSupport', () => {
  const run = async (image: string, labels: string[], pull = 0) => {
    const deps = makeDeps(undefined, pull);
    deps.execMock.mockImplementation(async () => ({
      exitCode: 0,
      stderr: '',
      stdout: (labels.length > 1 ? labels.shift() : labels[0]) ?? '',
    }));
    await ensureHostnameFilterSupport(image, deps.deps);
    return deps.spawnMock.mock.calls.length;
  };

  it('updates an old copy of the official image, and only that', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const current = 'address,hostname';
    try {
      expect(await run(OFFICIAL_IMAGE, [current])).toBe(0);
      expect(await run(OFFICIAL_IMAGE, ['', current])).toBe(1);
      await expect(run(OFFICIAL_IMAGE, [''], 1)).rejects.toThrow(
        'does not support',
      );
      await expect(run('mine', ['', current])).rejects.toThrow(
        `build it from ${OFFICIAL_IMAGE}`,
      );
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });
});

describe('supportsPrivateCredentials', () => {
  it('depends on the label, and warns without it', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const run = (stdout: string, image = 'img', exitCode = 0) =>
      supportsPrivateCredentials(
        image,
        makeDeps({ exitCode, stderr: '', stdout }).deps,
      );
    try {
      expect(await run('private\n')).toBe(true);
      expect(error).not.toHaveBeenCalled();
      expect(await run('\n')).toBe(false);
      expect(error.mock.calls[0]?.[0]).toContain('ccpod run --rebuild');
      expect(await run('<no value>\n', OFFICIAL_IMAGE)).toBe(false);
      expect(error.mock.calls[1]?.[0]).toContain('ccpod image pull');
      expect(await run('', 'img', 1)).toBe(false);
    } finally {
      error.mockRestore();
    }
  });

  it('supportsProxySave needs a newer image than the private mount', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const run = (stdout: string) =>
      supportsProxySave(
        'img',
        makeDeps({ exitCode: 0, stderr: '', stdout }).deps,
      );
    try {
      expect(await run('private,proxy-save\n')).toBe(true);
      expect(error).not.toHaveBeenCalled();
      expect(await run('private\n')).toBe(false);
      expect(error.mock.calls[0]?.[0]).toContain('not saved');
    } finally {
      error.mockRestore();
    }
  });

  it('is what the official Dockerfile sets', async () => {
    const dockerfile = await Bun.file(
      join(import.meta.dir, '../../../docker/Dockerfile'),
    ).text();
    expect(dockerfile).toContain(
      'LABEL ccpod.credentials="private,proxy-save"',
    );
  });
});

describe('updateImage', () => {
  it('pulls although there is a copy, and keeps that when the pull fails', async () => {
    const ok = makeDeps();
    await updateImage('img', ok.deps);
    expect(ok.spawnMock).toHaveBeenCalledWith(['pull', 'img']);

    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await updateImage('img', makeDeps(undefined, 1).deps);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
    const missing = makeDeps({ exitCode: 1, stderr: '', stdout: '' }, 1);
    await expect(updateImage('img', missing.deps)).rejects.toThrow('pull');
  });
});

describe('warnOutdatedImage', () => {
  it('speaks up only for an image without the label', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {});
    const run = (stdout: string, exitCode = 0) =>
      warnOutdatedImage('img', makeDeps({ exitCode, stderr: '', stdout }).deps);
    try {
      await run('address,hostname\n');
      await run('', 1);
      expect(error).not.toHaveBeenCalled();
      await run('\n');
      expect(error.mock.calls[0]?.[0]).toContain('ccpod image pull');
    } finally {
      error.mockRestore();
    }
  });
});
