import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';

const runtime = { name: 'docker', socketPath: '/var/run/docker.sock' };
const real = await import('../../../src/runtime/detector.ts');
mock.module('../../../src/runtime/detector.ts', () => ({
  ...real,
  detectRuntime: () => runtime,
}));
let home: string;
mock.module('node:os', () => ({ ...os, homedir: () => home }));
const { sshAccess } = await import('../../../src/container/ssh.ts');

const SOCK = '/run/host-services/ssh-auth.sock';
const KNOWN_HOSTS = '/etc/ssh/ssh_known_hosts2:ro';
const platform = process.platform;
const savedSock = process.env.SSH_AUTH_SOCK;
let warn: ReturnType<typeof spyOn>;

function setPlatform(value: string) {
  Object.defineProperty(process, 'platform', { value });
}

beforeEach(() => {
  home = mkdtempSync(join(os.tmpdir(), 'ccpod-ssh-'));
  mkdirSync(join(home, '.ssh'));
  writeFileSync(join(home, '.ssh/known_hosts'), '');
  writeFileSync(join(home, 'agent'), '');
  process.env.SSH_AUTH_SOCK = join(home, 'agent');
  setPlatform('linux');
  runtime.name = 'docker';
  runtime.socketPath = '/var/run/docker.sock';
  warn = spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  warn.mockRestore();
  setPlatform(platform);
  if (savedSock === undefined) {
    delete process.env.SSH_AUTH_SOCK;
  } else {
    process.env.SSH_AUTH_SOCK = savedSock;
  }
  rmSync(home, { force: true, recursive: true });
});

const agent = { agentForward: true, mountSshDir: false };

describe('sshAccess', () => {
  it('forwards the agent with known_hosts', () => {
    expect(sshAccess(agent)).toEqual({
      binds: [
        `${home}/agent:${SOCK}:ro`,
        `${home}/.ssh/known_hosts:${KNOWN_HOSTS}`,
      ],
      env: [`SSH_AUTH_SOCK=${SOCK}`],
    });
  });

  it('shares nothing when both options are off or there is no agent', () => {
    const none = { binds: [], env: [] };
    expect(sshAccess({ agentForward: false, mountSshDir: false })).toEqual(
      none,
    );
    delete process.env.SSH_AUTH_SOCK;
    expect(sshAccess(agent)).toEqual(none);
  });

  it('leaves known_hosts to mountSshDir when that is on', () => {
    expect(sshAccess({ agentForward: true, mountSshDir: true }).binds).toEqual([
      `${home}/.ssh:/home/node/.ssh:ro`,
      `${home}/agent:${SOCK}:ro`,
    ]);
  });

  it('does not let Docker create a missing ~/.ssh or agent socket', () => {
    rmSync(join(home, '.ssh'), { recursive: true });
    process.env.SSH_AUTH_SOCK = join(home, 'gone');
    expect(sshAccess({ agentForward: true, mountSshDir: true })).toEqual({
      binds: [],
      env: [],
    });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('mounts the socket of the VM on macOS and Docker Desktop for Linux', () => {
    setPlatform('darwin');
    expect(sshAccess(agent).binds[0]).toBe(`${SOCK}:${SOCK}:ro`);
    setPlatform('linux');
    runtime.socketPath = `${home}/.docker/desktop/docker.sock`;
    expect(sshAccess(agent).binds[0]).toBe(`${SOCK}:${SOCK}:ro`);
  });

  it('skips Podman', () => {
    runtime.name = 'podman';
    expect(sshAccess(agent).binds).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
