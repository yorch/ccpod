import type { ProfileConfig } from '../types/index.ts';

export type Limits = Partial<ProfileConfig['resources']>;

export function limitArgs(limits: Limits = {}): string[] {
  const { cpus, memory, pids } = limits;
  return [
    ...(memory === undefined ? [] : ['--memory', memory]),
    ...(cpus === undefined ? [] : ['--cpus', String(cpus)]),
    ...(pids === undefined ? [] : ['--pids-limit', String(pids)]),
  ];
}

/** What to add when Docker would not create or start the container, or ''. */
export function limitsHint(limits: Limits = {}): string {
  const set = Object.entries(limits)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`);
  return set.length === 0
    ? ''
    : `The profile limits the container (resources: ${set.join(', ')}). If that is what the message above is about, this Docker host cannot apply it: lower or remove it in the profile's profile.yml.`;
}

/** Say what an exit code may have to do with the limits. */
export function explainLimitedExit(
  limits: Limits | undefined,
  exitCode: number,
): void {
  // 125: `docker run` itself failed.
  const hint = exitCode === 125 ? limitsHint(limits) : '';
  if (hint) {
    console.error(hint);
  } else if (exitCode === 137 && limits?.memory) {
    console.error(
      `The session was killed. It may have reached the profile's memory limit (resources.memory: ${limits.memory}).`,
    );
  }
}
