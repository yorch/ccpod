import type { ProfileConfig } from '../types/index.ts';

export interface Privileges {
  capAdd?: string[];
  capDrop?: string[];
  securityOpt?: string[];
}

// What docker/entrypoint.sh and its predecessors need, all of it as root and
// before or after the session. `node` holds none of them.
const ENTRYPOINT_CAPS = [
  'CHOWN', // give the home directory, plugins, state and saved logins an owner
  'DAC_OVERRIDE', // read and write the host user's 0700 directories
  'KILL', // pass a stop request on to the session, which has another uid
  'NET_BIND_SERVICE', // see below
  'SETGID', // gosu
  'SETUID', // gosu
];
// NET_BIND_SERVICE: the kernel refuses to run a program with a file capability
// that the container lacks, and this is the usual one (`setcap` on node, caddy).

/**
 * Capabilities and flags of a container that runs the entrypoint.
 * `docker` leaves out everything that an unrestricted network did not have
 * before ccpod 0.12: the runtime's default set, and setuid programs work.
 */
export function containerPrivileges(
  mode: NonNullable<ProfileConfig['security']>['privileges'] = 'minimal',
  restricted = false,
): Privileges {
  // iptables: NET_ADMIN, and NET_RAW for its legacy variant.
  const firewall = restricted ? ['NET_ADMIN', 'NET_RAW'] : [];
  // The firewall is set up by root before dropping to `node`; forbid any later
  // privilege gain (setuid binaries) from undoing that, in either mode.
  const securityOpt = ['no-new-privileges'];
  if (mode === 'docker') {
    return restricted ? { capAdd: firewall, securityOpt } : {};
  }
  return {
    capAdd: [...ENTRYPOINT_CAPS, ...firewall],
    capDrop: ['ALL'],
    securityOpt,
  };
}

export function privilegeArgs(privileges: Privileges): string[] {
  return [
    ...(privileges.capDrop ?? []).flatMap((cap) => ['--cap-drop', cap]),
    ...(privileges.capAdd ?? []).flatMap((cap) => ['--cap-add', cap]),
    ...(privileges.securityOpt ?? []).flatMap((o) => ['--security-opt', o]),
  ];
}
