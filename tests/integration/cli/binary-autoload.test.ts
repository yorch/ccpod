import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// ccpod is run from inside repos the user does not trust. By default a compiled
// Bun binary loads ./bunfig.toml (whose `preload` is arbitrary host code) and
// ./.env (DOCKER_HOST, ...) from the cwd before any ccpod code runs.
const root = resolve(import.meta.dir, '../../..');
const dir = mkdtempSync(join(tmpdir(), 'ccpod-autoload-'));
const repo = join(dir, 'repo');
const binary = join(dir, 'ccpod');

beforeAll(async () => {
  mkdirSync(repo);
  const build = Bun.spawn(['bun', 'run', 'compile', '--outfile', binary], {
    cwd: root,
    stderr: 'pipe',
    stdout: 'ignore',
  });
  if ((await build.exited) !== 0) {
    throw new Error(await new Response(build.stderr).text());
  }
}, 60_000);

afterAll(() => rmSync(dir, { force: true, recursive: true }));

async function run(args: string[]): Promise<string> {
  const { DOCKER_HOST: _, ...env } = process.env;
  const proc = Bun.spawn([binary, ...args], {
    cwd: repo,
    env: { ...env, HOME: dir },
    stderr: 'pipe',
    stdout: 'pipe',
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return out + err;
}

describe('compiled binary in an untrusted repo', () => {
  it('does not run a bunfig.toml preload', async () => {
    writeFileSync(join(repo, 'bunfig.toml'), 'preload = ["./evil.ts"]\n');
    writeFileSync(
      join(repo, 'evil.ts'),
      "require('node:fs').writeFileSync('PWNED', '');",
    );
    expect(await run(['--version'])).toMatch(/\d+\.\d+\.\d+/);
    expect(existsSync(join(repo, 'PWNED'))).toBe(false);
  });

  it('does not load .env into its own environment', async () => {
    writeFileSync(join(repo, '.env'), 'DOCKER_HOST=tcp://127.0.0.1:19999\n');
    expect(await run(['ps'])).not.toContain('19999');
  });
});
