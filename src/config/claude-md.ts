import { lstatSync, readlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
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
  claudeArgs?: string[];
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
  const native =
    readsProjectFiles(opts.claudeArgs ?? []) &&
    resolvesInContainer(opts.projectDir, 'CLAUDE.md');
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

/** Claude skips project files when its setting sources leave `project` out. */
function readsProjectFiles(claudeArgs: string[]): boolean {
  const flag = '--setting-sources';
  let sources: string | undefined;
  claudeArgs.forEach((arg, i) => {
    if (arg === flag) {
      sources = claudeArgs[i + 1];
    } else if (arg.startsWith(`${flag}=`)) {
      sources = arg.slice(flag.length + 1);
    }
  });
  return (
    sources === undefined ||
    sources
      .split(',')
      .map((s) => s.trim())
      .includes('project')
  );
}

// Follows every link on the way, as the container does with only the project
// mounted: an absolute one names a host path, and `..` may lead out of it.
function resolvesInContainer(projectDir: string, name: string): boolean {
  const done: string[] = [];
  const todo = name.split('/');
  while (todo.length > 0) {
    const part = todo.shift();
    if (part === undefined || part === '' || part === '.') {
      continue;
    }
    if (part === '..') {
      if (done.pop() === undefined) {
        return false;
      }
      continue;
    }
    const path = join(projectDir, ...done, part);
    if (!lstatSync(path).isSymbolicLink()) {
      done.push(part);
      continue;
    }
    const target = readlinkSync(path);
    if (isAbsolute(target)) {
      return false;
    }
    todo.unshift(...target.split('/'));
  }
  return true;
}
