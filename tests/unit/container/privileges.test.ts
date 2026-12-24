import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  containerPrivileges,
  privilegeArgs,
} from '../../../src/container/privileges.ts';

describe('containerPrivileges', () => {
  it('leaves only what the entrypoint needs', () => {
    expect(containerPrivileges()).toEqual({
      capAdd: [
        'CHOWN',
        'DAC_OVERRIDE',
        'KILL',
        'NET_BIND_SERVICE',
        'SETGID',
        'SETUID',
      ],
      capDrop: ['ALL'],
      securityOpt: ['no-new-privileges'],
    });
    expect(containerPrivileges('minimal', true).capAdd?.slice(-2)).toEqual([
      'NET_ADMIN',
      'NET_RAW',
    ]);
  });

  it('keeps the firewall out of reach also with the runtime defaults', () => {
    expect(containerPrivileges('docker')).toEqual({});
    expect(containerPrivileges('docker', true)).toEqual({
      capAdd: ['NET_ADMIN', 'NET_RAW'],
      securityOpt: ['no-new-privileges'],
    });
  });

  it('is what tests/integration/entrypoint.sh checks the entrypoint with', () => {
    const script = readFileSync(
      join(import.meta.dir, '../../integration/entrypoint.sh'),
      'utf8',
    ).replace(/\s+/g, ' ');
    expect(script).toContain(
      `PRIVILEGES=(${privilegeArgs(containerPrivileges()).join(' ')})`,
    );
  });
});
