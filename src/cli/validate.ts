import { PROFILE_NAME_REGEX } from '../config/schema.ts';
import { exitWithError } from './errors.ts';

const SESSION_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

/** Validates `--session`: it becomes part of a container name and a label. */
export function validateSessionArg(name: string | undefined): void {
  if (name !== undefined && !SESSION_NAME_REGEX.test(name)) {
    const safeName = name.replace(/[^\x20-\x7E]/g, '?');
    exitWithError(
      new Error(
        `Invalid session name '${safeName}'. Session names start with a letter or digit and may only contain letters, digits, hyphens, and underscores (max 32 chars).`,
      ),
    );
  }
}

/**
 * Validates a profile name from CLI args. Prints an error and exits if the
 * name is invalid (empty, contains path separators, shell metacharacters,
 * etc.). No-op when `name` is undefined (arg not provided).
 */
export function validateProfileArg(name: string | undefined): void {
  if (name !== undefined && !PROFILE_NAME_REGEX.test(name)) {
    // Sanitize control/ANSI escape chars before printing — an invalid name
    // could contain terminal escape sequences (log injection).
    const safeName = name.replace(/[^\x20-\x7E]/g, '?');
    exitWithError(
      new Error(
        `Invalid profile name '${safeName}'. Profile names may only contain letters, digits, hyphens, and underscores (max 64 chars).`,
      ),
    );
  }
}

/** The wizard's prompts would wait forever for input that cannot come. */
export function requireTerminal(): void {
  if (!process.stdin.isTTY) {
    exitWithError(
      new Error(
        'The setup wizard needs a terminal. Without one, write ~/.ccpod/profiles/<name>/profile.yml yourself or use: ccpod profile install <source> --yes',
      ),
    );
  }
}
