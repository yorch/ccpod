import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { OFFICIAL_IMAGE } from '../constants.ts';
import { dockerExec, dockerSpawn } from '../runtime/docker.ts';

type DockerExecFn = typeof dockerExec;
type DockerSpawnFn = typeof dockerSpawn;

export interface ImageDeps {
  dockerExec: DockerExecFn;
  dockerSpawn: DockerSpawnFn;
}

const defaultDeps: Readonly<ImageDeps> = Object.freeze({
  dockerExec,
  dockerSpawn,
});

export async function ensureImage(
  image: string,
  force = false,
  deps: ImageDeps = defaultDeps,
): Promise<void> {
  if (!force) {
    const { exitCode } = await deps.dockerExec(['image', 'inspect', image]);
    if (exitCode === 0) {
      return;
    }
  }
  await pullImage(image, deps);
}

function inspectLabel(
  image: string,
  label: string,
  deps: Pick<ImageDeps, 'dockerExec'>,
) {
  return deps.dockerExec([
    'image',
    'inspect',
    '--format',
    `{{index .Config.Labels "${label}"}}`,
    image,
  ]);
}

/**
 * Whether the entrypoint keeps the saved logins where only root can reach them.
 * Warns if not: they are then mounted where older entrypoints look for them.
 */
export async function supportsPrivateCredentials(
  image: string,
  deps: Pick<ImageDeps, 'dockerExec'> = defaultDeps,
): Promise<boolean> {
  const { stdout } = await inspectLabel(image, 'ccpod.credentials', deps);
  if (stdout.trim().split(',').includes('private')) {
    return true;
  }
  console.error(
    `Warning: image '${image}' has an entrypoint from before ccpod 0.11: code in the container can read and change what other projects saved with this profile (MCP servers and logins). ${updateHint(image)}`,
  );
  return false;
}

function updateHint(image: string): string {
  return image === OFFICIAL_IMAGE
    ? "Update it with 'ccpod image pull'."
    : "Update it with 'ccpod run --rebuild'. If you build it from your own copy of the official Dockerfile, get the current one with 'ccpod image init --force' first (this overwrites your changes).";
}

/**
 * The same for `auth.viaProxy`, whose sessions the entrypoint must save without
 * their sentinel key. Otherwise nothing is mounted, and nothing saved.
 */
export async function supportsProxySave(
  image: string,
  deps: Pick<ImageDeps, 'dockerExec'> = defaultDeps,
): Promise<boolean> {
  const { stdout } = await inspectLabel(image, 'ccpod.credentials', deps);
  if (stdout.trim().split(',').includes('proxy-save')) {
    return true;
  }
  console.error(
    `Warning: image '${image}' is older than this ccpod: with auth.viaProxy, MCP servers and preferences that you change in the session are not saved. ${updateHint(image)}`,
  );
  return false;
}

/** The label came with 0.9; a cached image is otherwise never replaced. */
export async function warnOutdatedImage(
  image: string,
  deps: Pick<ImageDeps, 'dockerExec'> = defaultDeps,
): Promise<void> {
  const { exitCode, stdout } = await inspectLabel(
    image,
    'ccpod.network-filters',
    deps,
  );
  if (exitCode === 0 && !stdout.includes('address')) {
    console.error(
      `Warning: the local copy of ${image} is older than this ccpod, and lacks some of its fixes. Update it with 'ccpod image pull'.`,
    );
  }
}

/** Get the newest version; a copy that only exists here is kept. */
export async function updateImage(
  image: string,
  deps: ImageDeps = defaultDeps,
): Promise<void> {
  try {
    await pullImage(image, deps);
  } catch (err) {
    const { exitCode } = await deps.dockerExec(['image', 'inspect', image]);
    if (exitCode !== 0) {
      throw err;
    }
    console.warn(`Warning: could not pull ${image}; keeping the local copy.`);
  }
}

/**
 * An older image would silently filter by address instead. The official one is
 * brought up to date: a first run must not fail on a copy cached long ago.
 */
export async function ensureHostnameFilterSupport(
  image: string,
  deps: ImageDeps = defaultDeps,
): Promise<void> {
  if (
    image === OFFICIAL_IMAGE &&
    !(await networkFilters(image, deps)).includes('hostname')
  ) {
    console.log('The local image is too old for network.filter: hostname.');
    await updateImage(image, deps);
  }
  await assertHostnameFilterSupport(image, deps);
}

async function networkFilters(
  image: string,
  deps: Pick<ImageDeps, 'dockerExec'>,
): Promise<string[]> {
  const { exitCode, stderr, stdout } = await inspectLabel(
    image,
    'ccpod.network-filters',
    deps,
  );
  if (exitCode !== 0) {
    throw new Error(`Could not inspect image '${image}': ${stderr}`);
  }
  return stdout.trim().split(',');
}

export async function assertHostnameFilterSupport(
  image: string,
  deps: Pick<ImageDeps, 'dockerExec'> = defaultDeps,
): Promise<void> {
  if (!(await networkFilters(image, deps)).includes('hostname')) {
    throw new Error(
      `Image '${image}' does not support network.filter: hostname, which the profile asks for. Do one of these:\n` +
        "  - update it: 'ccpod run --rebuild'. If you build it from your own copy of the official Dockerfile, get the current one with 'ccpod image init --force' first (this overwrites your changes)\n" +
        `  - if it is an image of your own, build it from ${OFFICIAL_IMAGE}\n` +
        '  - set network.filter: address (weaker) or network.policy: full (no restriction) in the profile.yml',
    );
  }
}

/**
 * Pull the images a Dockerfile starts from. Not `docker build --pull`, which
 * fails for a base image that only exists locally, or when offline.
 */
async function refreshBaseImages(
  dockerfilePath: string,
  deps: ImageDeps,
): Promise<void> {
  const stages = new Set(['scratch']);
  const text = readFileSync(dockerfilePath, 'utf8');
  for (const [, image = '', stage] of text.matchAll(
    /^[ \t]*FROM[ \t]+(?:--\S+[ \t]+)*(\S+)(?:[ \t]+AS[ \t]+(\S+))?/gim,
  )) {
    // `$` is a build argument whose value only the build knows.
    if (!stages.has(image.toLowerCase()) && !image.includes('$')) {
      if ((await deps.dockerSpawn(['pull', image])) !== 0) {
        console.warn(
          `Warning: could not pull ${image}; building with the local copy.`,
        );
      }
    }
    if (stage) {
      stages.add(stage.toLowerCase());
    }
  }
}

export async function buildImage(
  dockerfile: string,
  tag: string,
  contextDir: string,
  deps: ImageDeps = defaultDeps,
  fresh = false,
): Promise<void> {
  const dockerfilePath = isAbsolute(dockerfile)
    ? dockerfile
    : existsSync(join(contextDir, dockerfile))
      ? join(contextDir, dockerfile)
      : dockerfile;

  if (fresh && existsSync(dockerfilePath)) {
    await refreshBaseImages(dockerfilePath, deps);
  }
  console.log(`Building image: ${tag}`);
  const exitCode = await deps.dockerSpawn([
    'build',
    '-f',
    dockerfilePath,
    '-t',
    tag,
    // Otherwise every layer comes from the cache and a "rebuild" does not pick
    // up a newer Claude Code.
    ...(fresh ? ['--no-cache'] : []),
    contextDir,
  ]);
  if (exitCode !== 0) {
    throw new Error(`docker build failed (exit ${exitCode})`);
  }
}

export async function ensureLocalImage(
  tag: string,
  dockerfile: string,
  contextDir: string,
  force = false,
  deps: ImageDeps = defaultDeps,
): Promise<void> {
  if (!force) {
    const { exitCode } = await deps.dockerExec(['image', 'inspect', tag]);
    if (exitCode === 0) {
      return;
    }
  }
  await buildImage(dockerfile, tag, contextDir, deps, force);
}

async function pullImage(image: string, deps: ImageDeps): Promise<void> {
  console.log(`Pulling image: ${image}`);
  const exitCode = await deps.dockerSpawn(['pull', image]);
  if (exitCode !== 0) {
    throw new Error(`docker pull failed (exit ${exitCode})`);
  }
}
