import { lstatSync, readlinkSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { mergeClaudes } from './merger.ts';
import { readProjectFileIfExists } from './project-files.ts';

export interface ClaudeMdPlan {
  mode: 'append' | 'override';
  /** The project file, and whether claude finds it under /workspace itself. */
  project: { native: boolean } | null;
  /** What ccpod writes to ~/.claude/CLAUDE.md in the container. */
  userLevel: string;
}

/**
 * Claude loads /workspace/CLAUDE.md by itself, also when started in a
 * subdirectory. Copying it to user level would send it twice, break its
 * relative imports, and import files from outside the project without the
 * approval Claude asks for.
 */
export function planClaudeMd(opts: {
  isolation: boolean;
  mode?: 'append' | 'override';
  profileMd: string | null;
  projectDir: string;
}): ClaudeMdPlan {
  const profileMd = opts.profileMd ?? '';
  if (opts.isolation) {
    return { mode: 'append', project: null, userLevel: profileMd };
  }
  const mode = opts.mode ?? 'append';
  const path = join(opts.projectDir, 'CLAUDE.md');
  const projectMd = readProjectFileIfExists(opts.projectDir, path);
  if (!projectMd) {
    return { mode, project: null, userLevel: profileMd };
  }
  const native = resolvesInContainer(path);
  if (native) {
    return {
      mode,
      project: { native },
      userLevel: mode === 'override' ? '' : profileMd,
    };
  }
  return {
    mode,
    project: { native },
    userLevel: mergeClaudes(profileMd, projectMd, mode),
  };
}

// An absolute link names a host path, which does not exist in the container.
function resolvesInContainer(path: string): boolean {
  let current = path;
  while (lstatSync(current).isSymbolicLink()) {
    const target = readlinkSync(current);
    if (isAbsolute(target)) {
      return false;
    }
    current = join(dirname(current), target);
  }
  return true;
}
