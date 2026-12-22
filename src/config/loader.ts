import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { ProfileConfig, ProjectConfig } from '../types/index.ts';
import { parseProfileFile, parseProjectFile } from './parse.ts';

export function loadProfileConfig(profileDir: string): ProfileConfig {
  const profilePath = join(profileDir, 'profile.yml');
  if (!existsSync(profilePath)) {
    throw new Error(`Profile not found: ${profilePath}`);
  }
  const { config: profile, unknownKeys } = parseProfileFile(profilePath);
  warnUnknownKeys(profilePath, unknownKeys);
  if (profile.config.path) {
    profile.config.path = resolveConfigPath(profile.config.path, profileDir);
  }
  // The directory name is the profile's identity everywhere else (lookup,
  // credentials, state). Container names, labels, the plugins volume and the
  // state mount are derived from `name`, so a copied profile directory whose
  // `name:` was never edited would silently share the original's credentials,
  // state and container. Make the directory name win.
  const dirName = basename(profileDir);
  if (profile.name !== dirName) {
    console.warn(
      `Warning: ${profilePath} declares name '${profile.name}' but lives in '${dirName}'; using '${dirName}'.`,
    );
    profile.name = dirName;
  }
  return profile;
}

/**
 * Absolute form of a profile's `config.path`: `{{profile_dir}}` and a leading
 * `~` are expanded, and a relative path is anchored at the profile directory.
 * Never the cwd: that is the project checkout, which could then supply the
 * trusted profile config itself.
 */
export function resolveConfigPath(path: string, profileDir: string): string {
  return resolve(
    profileDir,
    path
      .replaceAll('{{profile_dir}}', profileDir)
      .replace(/^~(?=\/|$)/, homedir()),
  );
}

/** Directory holding the profile's CLAUDE.md, settings.json, skills, ... */
export function getConfigSourceDir(
  profile: Pick<ProfileConfig, 'config'>,
  profileDir: string,
): string {
  if (profile.config.source === 'local' && profile.config.path) {
    return resolveConfigPath(profile.config.path, profileDir);
  }
  const configDir = join(profileDir, 'config');
  // Older profiles without `path` keep their files next to profile.yml.
  return profile.config.source === 'git' || existsSync(configDir)
    ? configDir
    : profileDir;
}

// Several commands load the same file more than once; report each typo once.
const warnedKeys = new Set<string>();

function warnUnknownKeys(path: string, unknownKeys: string[]): void {
  for (const message of unknownKeys) {
    const line = `Warning: ${path}: ${message}; ignoring it.`;
    if (!warnedKeys.has(line)) {
      warnedKeys.add(line);
      console.warn(line);
    }
  }
}

// Stop walking up at the user's home directory. A .ccpod.yml found above $HOME
// (e.g. at / on macOS) is almost certainly not intended as a project config,
// and walking to the filesystem root lets a stray file in a parent directory
// override profile settings for every child project. Both $HOME and the start
// dir are canonicalised via realpathSync so symlinked paths don't bypass the
// boundary check. Symlink/non-regular candidates are rejected here so all
// callers (loadProjectConfig, config validate) are protected — not just the
// loader.
export function findProjectConfig(startDir: string): string | null {
  let home: string;
  try {
    home = realpathSync(homedir());
  } catch {
    home = homedir();
  }
  let dir: string;
  try {
    dir = realpathSync(startDir);
  } catch {
    dir = startDir;
  }
  while (true) {
    const candidate = join(dir, '.ccpod.yml');
    if (existsSync(candidate)) {
      try {
        const stat = lstatSync(candidate);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          console.warn(
            'Warning: .ccpod.yml is a symlink or non-regular file; ignoring.',
          );
          return null;
        }
      } catch {
        return null;
      }
      return candidate;
    }
    if (dir === home) {
      return null;
    }
    const parent = dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/**
 * The project that `cwd` belongs to: the directory holding the `.ccpod.yml`
 * that applies to it, else `cwd` itself. Never the home directory: a
 * `~/.ccpod.yml` sets defaults, it does not ask to mount all of $HOME.
 */
export function findProjectRoot(cwd: string): string {
  const configPath = findProjectConfig(cwd);
  if (!configPath) {
    return cwd;
  }
  const root = dirname(configPath);
  const real = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path;
    }
  };
  return root === real(cwd) || root === real(homedir()) ? cwd : root;
}

export function loadProjectConfig(projectDir: string): ProjectConfig | null {
  const configPath = findProjectConfig(projectDir);
  if (!configPath) {
    return null;
  }
  const { config, unknownKeys } = parseProjectFile(configPath);
  warnUnknownKeys(configPath, unknownKeys);
  return config;
}
