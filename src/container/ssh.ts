import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { detectRuntime } from '../runtime/detector.ts';
import type { ResolvedConfig } from '../types/index.ts';
import { hostBind } from './mounts.ts';

// Where Docker Desktop, OrbStack and Colima (Lima) offer the host's agent
// inside their VM; we use the same path in the container.
export const CONTAINER_SSH_AUTH_SOCK = '/run/host-services/ssh-auth.sock';

// ssh reads this global file by default. It is not ~/.ssh/known_hosts, which
// would clash with mountSshDir and stop ssh from recording new hosts, nor
// /etc/ssh/ssh_known_hosts, which an image may ship itself.
const CONTAINER_KNOWN_HOSTS = '/etc/ssh/ssh_known_hosts2';

interface SshAccess {
  binds: string[];
  env: string[];
}

/** Mounts and variables giving a container the SSH access a profile allows. */
export function sshAccess(ssh: ResolvedConfig['ssh']): SshAccess {
  const binds: string[] = [];
  const env: string[] = [];
  const sshDir = join(homedir(), '.ssh');

  if (ssh.mountSshDir) {
    if (existsSync(sshDir)) {
      binds.push(hostBind(sshDir, '/home/node/.ssh', 'ro'));
    } else {
      // Docker would create it on the host, owned by root.
      console.warn(
        `Warning: ${sshDir} does not exist. Skipping ssh.mountSshDir.`,
      );
    }
  }

  const agentSocket = ssh.agentForward ? agentSocketSource() : null;
  if (agentSocket) {
    env.push(`SSH_AUTH_SOCK=${CONTAINER_SSH_AUTH_SOCK}`);
    binds.push(hostBind(agentSocket, CONTAINER_SSH_AUTH_SOCK, 'ro'));
    const knownHosts = join(sshDir, 'known_hosts');
    if (!ssh.mountSshDir && existsSync(knownHosts)) {
      binds.push(hostBind(knownHosts, CONTAINER_KNOWN_HOSTS, 'ro'));
    }
  }
  return { binds, env };
}

function agentSocketSource(): string | null {
  const hostSocket = process.env.SSH_AUTH_SOCK;
  if (!hostSocket) {
    return null;
  }
  const runtime = detectRuntime();
  if (runtime.name === 'podman') {
    console.warn(
      'Warning: ssh.agentForward is not supported with Podman (host Unix sockets cannot be bind-mounted into the Podman VM). Skipping.',
    );
    return null;
  }
  // A socket of the host cannot be mounted into a VM.
  if (
    process.platform === 'darwin' ||
    runtime.socketPath.includes('/.docker/desktop/')
  ) {
    return CONTAINER_SSH_AUTH_SOCK;
  }
  if (!existsSync(hostSocket)) {
    console.warn(
      `Warning: SSH_AUTH_SOCK points at ${hostSocket}, which does not exist. Skipping ssh.agentForward.`,
    );
    return null;
  }
  return hostSocket;
}
