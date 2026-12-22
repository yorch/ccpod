import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { listCcpodContainers } from '../../../src/container/list.ts';
import {
  removeSidecarNetwork,
  sidecarNetworkName,
  startSidecars,
} from '../../../src/container/sidecars.ts';
import { listPluginsVolumes } from '../../../src/plugins/profile-volumes.ts';
import {
  ensureVolume,
  listVolumeEntries,
  removeVolume,
  volumeExists,
} from '../../../src/plugins/volume.ts';
import { dockerExec, dockerSpawn } from '../../../src/runtime/docker.ts';

const TEST_VOLUME = `ccpod-test-${Date.now()}`;

beforeAll(async () => {
  const { exitCode } = await dockerExec(['info']);
  if (exitCode !== 0) {
    throw new Error('Docker is not available — skipping integration tests');
  }
  // Pre-pull so the first test doesn't pay for the pull inside its own timeout.
  // Skip it when the image is already here: Docker Hub rate-limits anonymous
  // pulls, and even an up-to-date pull contacts the registry.
  const present = await dockerExec(['image', 'inspect', 'alpine']);
  if (present.exitCode !== 0) {
    const pull = await dockerExec(['pull', 'alpine']);
    if (pull.exitCode !== 0) {
      throw new Error(`Failed to pull alpine: ${pull.stderr}`);
    }
  }
  // The first `docker run` on a fresh CI runner also pays one-time costs
  // (snapshot unpack, network setup) beyond the pull; do it here so the timed
  // tests below measure only their own run.
  const warm = await dockerExec(['run', '--rm', 'alpine', 'true']);
  if (warm.exitCode !== 0) {
    throw new Error(`Failed to start alpine: ${warm.stderr}`);
  }
}, 120_000);

// Container runs get a generous per-test timeout: they depend on the runner's
// Docker daemon, not on our code, and a 5s default flaked in CI.
const RUN_TIMEOUT_MS = 30_000;

afterAll(async () => {
  // Clean up test volume if left behind
  await dockerExec(['volume', 'rm', TEST_VOLUME]).catch(() => {});
});

describe('dockerExec', () => {
  it('returns version output', async () => {
    const { exitCode, stdout } = await dockerExec([
      'version',
      '--format',
      '{{.Client.Version}}',
    ]);
    expect(exitCode).toBe(0);
    expect(stdout.length).toBeGreaterThan(0);
  });

  it('returns non-zero exit for bad command', async () => {
    const { exitCode } = await dockerExec([
      'inspect',
      'ccpod-nonexistent-container-xyz',
    ]);
    expect(exitCode).not.toBe(0);
  });
});

describe('dockerSpawn (container run)', () => {
  it(
    'runs alpine and exits with correct code',
    async () => {
      const exitCode = await dockerSpawn([
        'run',
        '--rm',
        'alpine',
        'sh',
        '-c',
        'exit 0',
      ]);
      expect(exitCode).toBe(0);
    },
    RUN_TIMEOUT_MS,
  );

  it(
    'propagates non-zero exit code',
    async () => {
      const exitCode = await dockerSpawn([
        'run',
        '--rm',
        'alpine',
        'sh',
        '-c',
        'exit 42',
      ]);
      expect(exitCode).toBe(42);
    },
    RUN_TIMEOUT_MS,
  );
});

describe('volume lifecycle', () => {
  it('volumeExists returns false for missing volume', async () => {
    expect(await volumeExists('ccpod-test-nonexistent-xyz')).toBe(false);
  });

  it('creates a plugins volume once and finds its project', async () => {
    const profile = `it-${Date.now()}`;
    const name = `ccpod-plugins-${profile}.0123456789abcdef`;
    const path = '/tmp/a, b\tc';
    const volume = { labels: { 'ccpod.workdir': path }, name };
    try {
      await Promise.all([ensureVolume(volume), ensureVolume(volume)]);
      expect(await listPluginsVolumes(profile)).toEqual([
        {
          name,
          profile,
          projectHash: '0123456789abcdef',
          projectPath: path,
        },
      ]);
    } finally {
      await removeVolume(name);
    }
  });

  it('creates, lists entries, and removes a volume', async () => {
    // Create volume by running a container that writes to it
    const createExit = await dockerSpawn([
      'run',
      '--rm',
      '-v',
      `${TEST_VOLUME}:/data`,
      'alpine',
      'sh',
      '-c',
      'echo hello > /data/file.txt && mkdir /data/subdir',
    ]);
    expect(createExit).toBe(0);

    expect(await volumeExists(TEST_VOLUME)).toBe(true);

    const entries = await listVolumeEntries(TEST_VOLUME, '/data');
    expect(entries).toContain('file.txt');
    expect(entries).toContain('subdir');

    await removeVolume(TEST_VOLUME);
    expect(await volumeExists(TEST_VOLUME)).toBe(false);
  });
});

describe('sidecars', () => {
  const profile = `ittest-${Date.now()}`;
  const project = '0123456789abcdef';
  const network = sidecarNetworkName(profile, project);

  afterAll(async () => {
    for (const c of await listCcpodContainers({ all: true, profile })) {
      await dockerExec(['rm', '-f', c.id]);
    }
    await removeSidecarNetwork(network);
  }, RUN_TIMEOUT_MS);

  // A mock cannot catch either bug this covers: Docker's template errors for
  // images without a healthcheck, and names that do not resolve.
  it(
    'are reused on the next run and reachable by service name',
    async () => {
      // Services take no command, so make an image that stays up by itself.
      const image = `${profile}:sleep`;
      const services = { db: { image } };
      const built = await dockerExec([
        'create',
        '--name',
        `${profile}-seed`,
        'alpine',
        'sleep',
        '300',
      ]);
      expect(built.exitCode).toBe(0);
      await dockerExec(['commit', `${profile}-seed`, image]);
      await dockerExec(['rm', '-f', `${profile}-seed`]);
      try {
        // Two runs at once: one starts the service, the other finds it.
        await Promise.all([
          startSidecars(services, network, profile, project),
          startSidecars(services, network, profile, project),
        ]);
        const [first] = await listCcpodContainers({ profile });
        await startSidecars(services, network, profile, project);
        const after = await listCcpodContainers({ profile });
        expect(after.map((c) => c.id)).toEqual([first?.id ?? '']);

        const lookup = await dockerExec([
          'run',
          '--rm',
          '--network',
          network,
          'alpine',
          'getent',
          'hosts',
          'db',
        ]);
        expect(lookup.exitCode).toBe(0);
      } finally {
        for (const c of await listCcpodContainers({ all: true, profile })) {
          await dockerExec(['rm', '-f', c.id]);
        }
        await dockerExec(['rmi', image]);
      }
    },
    RUN_TIMEOUT_MS,
  );
});
