import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isInsideDir } from './project-files.ts';
import { SHARED_FILE } from './shared.ts';

// Parent directory for all merged-config output. On a shared host /tmp is
// world-writable, so the deterministic `ccpod-<hash>` path could be pre-seeded
// or raced by another user. Nesting it under a private per-uid directory
// (0700, verified owned by us and not a symlink) means only our own uid can
// place anything there — no other user can plant a malicious settings.json at
// the path we're about to reuse.
function secureParentDir(): string {
  const base = tmpdir();
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null) {
    // Non-POSIX (e.g. Windows) has no uid model; fall back to the temp root.
    return base;
  }
  const dir = join(base, `ccpod-u${uid}`);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  // Reuse the same not-a-symlink / is-a-directory / owned-by-us checks the
  // deterministic outDir gets; the dir exists post-mkdir so this only throws.
  validateOwnedDir(dir);
  // Enforce 0700 even if the directory pre-existed with looser permissions.
  chmodSync(dir, 0o700);
  return dir;
}

// Larger files are identified by size and mtime: reading them all would be felt
// on every start (about 150 ms per 100 MB).
const CONTENT_HASH_MAX_BYTES = 1024 * 1024;

function hashDir(
  dir: string,
  hash: ReturnType<typeof createHash>,
  isTopLevel = true,
): void {
  if (!existsSync(dir)) {
    return;
  }
  for (const entry of readdirSync(dir).sort()) {
    if (IGNORED_ASSETS.has(entry)) {
      continue;
    }
    const p = join(dir, entry);
    const stat = lstatSync(p);
    if (stat.isSymbolicLink()) {
      continue;
    }
    if (stat.isDirectory()) {
      hash.update(`${JSON.stringify(entry)}{`);
      hashDir(p, hash, false);
      hash.update('}');
    } else if (
      isTopLevel &&
      (RESERVED_ASSETS.has(entry) || CREDENTIAL_ASSETS.has(entry))
    ) {
      // Never copied, so only its presence matters (a new credentials file
      // must reach the warning in copyAssets).
      hash.update(JSON.stringify([entry]));
    } else {
      // The mode is copied too: a hook that turns executable is a change.
      const byContent = stat.isFile() && stat.size <= CONTENT_HASH_MAX_BYTES;
      hash.update(
        JSON.stringify([
          entry,
          stat.mode,
          stat.size,
          byContent ? null : stat.mtimeMs,
        ]),
      );
      if (byContent) {
        hash.update(createHash('sha256').update(readFileSync(p)).digest());
      }
    }
  }
}

function hashProfileDir(dir: string): string {
  const hash = createHash('sha256');
  hashDir(dir, hash);
  return hash.digest('hex').slice(0, 8);
}

function copyTreeSkipSymlinks(src: string, dest: string): void {
  const stat = lstatSync(src);
  if (stat.isSymbolicLink()) {
    return;
  }
  if (stat.isDirectory()) {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(src)) {
      if (IGNORED_ASSETS.has(entry)) {
        continue;
      }
      copyTreeSkipSymlinks(join(src, entry), join(dest, entry));
    }
  } else if (stat.isFile()) {
    copyFileSync(src, dest);
  } else {
    // Opening a FIFO would wait for ever.
    console.warn(`Warning: ${src} is not a regular file and was not copied.`);
  }
}

const RESERVED_ASSETS = new Set([
  'CLAUDE.md',
  'settings.json',
  'post-init.sh',
  SHARED_FILE,
]);

// Bump this when the safety contract for generated cache contents changes. A
// new namespace prevents adopting a pre-existing cache built under old rules.
const CACHE_FORMAT_VERSION = 8;

// VCS metadata, at any depth (a vendored skill repository has its own): useless
// to Claude, and .git/config can hold a token embedded in the remote URL. The
// notice marker is ccpod's own (a profile without a config/ dir is its own
// config dir).
const IGNORED_ASSETS = new Set(['.git', '.ccpod-state-notice']);

// Credential files must never be copied into the (container-visible) config
// dir; auth is handled by `auth.type`.
// `.config.json` is an older name of `.claude.json`, which Claude prefers.
const CREDENTIAL_ASSETS = new Set([
  '.credentials.json',
  '.claude.json',
  '.config.json',
]);

function copyAssets(srcDir: string, destDir: string): void {
  if (!existsSync(srcDir)) {
    return;
  }
  for (const entry of readdirSync(srcDir)) {
    // CLAUDE.md and settings.json are merged and written by ccpod itself;
    // ccpod-shared.yml is for ccpod, not for Claude;
    // post-init.sh is generated from the (trust-gated) init commands. A copied
    // post-init.sh would run as an init command nobody declared.
    if (RESERVED_ASSETS.has(entry) || IGNORED_ASSETS.has(entry)) {
      continue;
    }
    if (CREDENTIAL_ASSETS.has(entry)) {
      console.warn(
        `Warning: ${join(srcDir, entry)} holds credentials and was not copied into the container config; use auth.type instead.`,
      );
      continue;
    }
    const src = join(srcDir, entry);
    if (lstatSync(src).isSymbolicLink()) {
      continue;
    }
    copyTreeSkipSymlinks(src, join(destDir, entry));
  }
}

export function writeMergedConfig<T extends object>(
  profileConfigDir: string,
  mergedClaudeMd: string,
  mergedSettings: T,
  initCommands: string[] = [],
): string {
  const parentDir = secureParentDir();
  if (
    existsSync(profileConfigDir) &&
    isInsideDir(realpathSync(profileConfigDir), realpathSync(parentDir))
  ) {
    throw new Error(
      `The profile's config directory ${profileConfigDir} contains the system temp directory; point config.path at a directory of its own.`,
    );
  }
  const content = JSON.stringify({
    cacheFormatVersion: CACHE_FORMAT_VERSION,
    claudeMd: mergedClaudeMd,
    initCommands,
    profileDirHash: hashProfileDir(profileConfigDir),
    settings: mergedSettings,
  });
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 16);
  const outDir = join(parentDir, `ccpod-${hash}`);

  // The private per-uid parent already blocks cross-user pre-seeding; still
  // require the deterministic path itself to be a regular directory owned by us.
  if (validateOwnedDir(outDir)) {
    // Refresh the mtime so a config in regular use is never swept as stale.
    touch(outDir);
    return outDir;
  }
  sweepStaleDirs(parentDir);

  const tmpOut = mkdtempSync(join(parentDir, 'tmp-'));
  try {
    copyAssets(profileConfigDir, tmpOut);

    writeFileSync(join(tmpOut, 'CLAUDE.md'), mergedClaudeMd, {
      encoding: 'utf8',
      mode: 0o600,
    });
    writeFileSync(
      join(tmpOut, 'settings.json'),
      JSON.stringify(mergedSettings, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );

    if (initCommands.length > 0) {
      const script = `#!/bin/sh\nset -e\n${initCommands.join('\n')}\n`;
      writeFileSync(join(tmpOut, 'post-init.sh'), script, {
        encoding: 'utf8',
        mode: 0o600,
      });
    }

    renameSync(tmpOut, outDir);
  } catch (err) {
    rmSync(tmpOut, { force: true, recursive: true });
    // A concurrent run may have populated outDir between our lstat and the
    // rename; re-validate before reusing it.
    if (validateOwnedDir(outDir)) {
      return outDir;
    }
    throw err;
  }

  return outDir;
}

const STALE_CONFIG_MS = 14 * 24 * 60 * 60 * 1000;
const STALE_TMP_MS = 24 * 60 * 60 * 1000;

function touch(path: string): void {
  try {
    const now = new Date();
    utimesSync(path, now, now);
  } catch {
    // best effort
  }
}

// Every change to settings or an asset yields a new content-addressed
// `ccpod-<hash>` dir, so old ones pile up. Remove ones unused for two weeks
// (a reused dir is touched on every run) and abandoned `tmp-*` build dirs.
// A running container keeps its bind mount alive even if the path is removed.
function sweepStaleDirs(parentDir: string): void {
  const now = Date.now();
  try {
    for (const entry of readdirSync(parentDir)) {
      const maxAge = entry.startsWith('ccpod-')
        ? STALE_CONFIG_MS
        : entry.startsWith('tmp-')
          ? STALE_TMP_MS
          : null;
      if (maxAge === null) {
        continue;
      }
      const path = join(parentDir, entry);
      const stat = lstatSync(path);
      if (stat.isDirectory() && now - stat.mtimeMs > maxAge) {
        rmSync(path, { force: true, recursive: true });
      }
    }
  } catch {
    // best effort
  }
}

// Single-syscall existence + ownership check. Returns true if outDir is a
// regular directory owned by the current uid; false if it does not exist;
// throws if the path exists but fails the safety checks.
function validateOwnedDir(outDir: string): boolean {
  let existing: ReturnType<typeof lstatSync>;
  try {
    existing = lstatSync(outDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
  if (existing.isSymbolicLink() || !existing.isDirectory()) {
    throw new Error(
      `Refusing to reuse merged-config path ${outDir}: not a regular directory.`,
    );
  }
  const ourUid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (ourUid !== null && existing.uid !== ourUid) {
    throw new Error(
      `Refusing to reuse merged-config path ${outDir}: owned by uid ${existing.uid}, not ${ourUid}.`,
    );
  }
  return true;
}
