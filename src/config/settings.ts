import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProfileConfig } from '../types/index.ts';
import { readProjectFileIfExists } from './project-files.ts';

/** Contents of a file in the profile's config source, or null. */
export function readConfigFile(
  profile: Pick<ProfileConfig, 'config'>,
  configSourceDir: string,
  name: string,
): string | null {
  const path = join(configSourceDir, name);
  // A git-sourced profile is someone else's repository: a symlink in it must not
  // pull host files into the container.
  if (profile.config.source === 'git') {
    return readProjectFileIfExists(configSourceDir, path);
  }
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

/** The profile's settings.json, or {} (with a warning if it is not usable). */
export function readProfileSettings(
  profile: Pick<ProfileConfig, 'config'>,
  configSourceDir: string,
): object {
  const raw = readConfigFile(profile, configSourceDir, 'settings.json');
  if (raw === null) {
    return {};
  }
  const path = join(configSourceDir, 'settings.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn(`Warning: ${path} is not valid JSON — ignoring it.`);
    return {};
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.warn(`Warning: ${path} is not a JSON object — ignoring it.`);
    return {};
  }
  return parsed;
}
