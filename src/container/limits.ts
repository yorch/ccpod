import { DEFAULT_PIDS_LIMIT } from '../constants.ts';
import type { ProfileConfig } from '../types/index.ts';

export type Limits = Partial<ProfileConfig['resources']>;

export function limitArgs(limits: Limits = {}): string[] {
  const { cpus, memory, pids } = limits;
  return [
    ...(memory === undefined ? [] : ['--memory', memory]),
    ...(cpus === undefined ? [] : ['--cpus', String(cpus)]),
    ...(pids === undefined || pids === 'unlimited'
      ? []
      : ['--pids-limit', String(pids)]),
  ];
}

/** The limits that the profile chose. The default is not worth a message. */
export function chosenLimits(limits: Limits = {}): [string, unknown][] {
  return Object.entries(limits).filter(
    ([key, value]) =>
      value !== undefined &&
      !(
        key === 'pids' &&
        (value === DEFAULT_PIDS_LIMIT || value === 'unlimited')
      ),
  );
}

/**
 * What to add when Docker would not create or start the container, or ''.
 * The default limit is only worth a mention if Docker's `error` is about it.
 */
export function limitsHint(limits: Limits = {}, error = ''): string {
  const set = chosenLimits(limits).map(([key, value]) => `${key}: ${value}`);
  if (limits.pids === DEFAULT_PIDS_LIMIT && /pids|cgroup/i.test(error)) {
    set.push(
      `pids: ${DEFAULT_PIDS_LIMIT}, the default; 'unlimited' turns it off`,
    );
  }
  return set.length === 0
    ? ''
    : `The profile limits the container (resources: ${set.join(', ')}). If that is what the message above is about, this Docker host cannot apply it: change it in the profile's profile.yml.`;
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
