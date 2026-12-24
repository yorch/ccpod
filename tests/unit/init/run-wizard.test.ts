import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const answers: unknown[] = [];
const asked: string[] = [];
const answer = async ({ message }: { message: string }) => {
  asked.push(message);
  return answers.shift();
};
const realPrompts = await import('@inquirer/prompts');
const realKeychain = await import('../../../src/auth/keychain.ts');
mock.module('@inquirer/prompts', () => ({
  ...realPrompts,
  confirm: answer,
  input: answer,
  select: answer,
}));
mock.module('../../../src/auth/keychain.ts', () => ({
  ...realKeychain,
  readHostCredentialJsonRaw: () => undefined,
}));

const { runWizard } = await import('../../../src/init/wizard.ts');
const { defaultAllowedHosts } = await import(
  '../../../src/init/allowed-hosts.ts'
);
const { loadProfileConfig } = await import('../../../src/config/loader.ts');

let dir: string;
let log: ReturnType<typeof spyOn>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ccpod-run-wizard-'));
  process.env.CCPOD_TEST_DIR = dir;
  log = spyOn(console, 'log').mockImplementation(() => {});
  asked.length = 0;
});

afterEach(() => {
  log.mockRestore();
  delete process.env.CCPOD_TEST_DIR;
  rmSync(dir, { force: true, recursive: true });
});

describe('runWizard', () => {
  it('quick mode asks for auth and network, and creates the config dir', async () => {
    answers.push('quick', 'env', 'MY_KEY', false, 'hostname', true);
    await runWizard('quick');
    expect(log.mock.calls.join('\n')).toContain('ssh.agentForward: true and');
    const profileDir = join(dir, 'profiles', 'quick');
    expect(asked).toHaveLength(6);
    expect(asked[1]).toBe('[2/4] Auth method');
    expect(existsSync(join(profileDir, 'config'))).toBe(true);
    const profile = loadProfileConfig(profileDir);
    expect(profile.auth).toEqual({ keyEnv: 'MY_KEY', type: 'api-key' });
    expect(profile.config.path).toBe(join(profileDir, 'config'));
    expect(profile.stateIsolation).toBe('per-project');
    expect(profile.pluginIsolation).toBe('per-project');
    expect(profile.ssh).toEqual({ agentForward: false, mountSshDir: false });
    expect(profile.network).toEqual({
      allow: defaultAllowedHosts(profile.auth),
      filter: 'hostname',
      policy: 'restricted',
    });
  });

  it('full mode writes every answer', async () => {
    answers.push(
      ...['full', 'proxy', 'git', ' https://example.com/r.git ', 'dev', 'pin'],
      ...['address', 'persistent', false, true, true],
      ...['custom', ' my/image:1 ', true],
    );
    await runWizard('full');
    expect(answers).toEqual([]);
    const profileDir = join(dir, 'profiles', 'full');
    // git-sync clones here and refuses a dir that is not a checkout.
    expect(existsSync(join(profileDir, 'config'))).toBe(false);
    expect(loadProfileConfig(profileDir)).toMatchObject({
      auth: { type: 'proxy' },
      config: {
        ref: 'dev',
        repo: 'https://example.com/r.git',
        source: 'git',
        sync: 'pin',
      },
      image: { use: 'my/image:1' },
      isolation: true,
      network: {
        // WebFetch asks it about every site, also with proxy auth.
        allow: expect.arrayContaining(['api.anthropic.com', 'github.com']),
        filter: 'address',
        policy: 'restricted',
      },
      ssh: { agentForward: false, mountSshDir: true },
      state: 'persistent',
    });
  });

  it('full mode offers every policy and warns where SSH cannot work', async () => {
    const full = (network: string, ssh: boolean) => [
      ...['full', 'env', 'MY_KEY', false, 'empty', network, 'ephemeral'],
      ...[ssh, false, false, 'custom', 'my/image', true],
    ];
    answers.push(...full('hostname', true));
    await runWizard('filtered');
    expect(log.mock.calls.join('\n')).toContain('SSH will not work');
    expect(log.mock.calls.join('\n')).toContain('needs an image built from');

    log.mockClear();
    answers.push(...full('full', false));
    await runWizard('open');
    expect(answers).toEqual([]);
    expect(log.mock.calls.join('\n')).not.toContain('needs an image');
    expect(loadProfileConfig(join(dir, 'profiles', 'open')).network).toEqual({
      allow: [],
      filter: 'address',
      policy: 'full',
    });
  });

  it('can keep an API key on the host', async () => {
    const keyFile = '~/.ccpod/credentials/host/api_key';
    answers.push('quick', 'file', keyFile, true, 'hostname', true);
    await runWizard('host');
    expect(answers).toEqual([]);
    const profile = loadProfileConfig(join(dir, 'profiles', 'host'));
    expect(profile.auth).toMatchObject({ type: 'api-key', viaProxy: true });
    // For WebFetch: the proxy is not a way around the filter.
    expect(profile.network.allow).toContain('api.anthropic.com');
  });

  it('writes a long-lived token profile', async () => {
    answers.push('quick', 'token-env', 'CLAUDE_CODE_OAUTH_TOKEN', 'full', true);
    await runWizard('token');
    answers.push(
      'quick',
      'token-file',
      '~/.ccpod/credentials/f/t',
      'full',
      true,
    );
    await runWizard('file');
    const auth = (name: string) =>
      loadProfileConfig(join(dir, 'profiles', name)).auth;
    expect(auth('token')).toMatchObject({
      tokenEnv: 'CLAUDE_CODE_OAUTH_TOKEN',
      type: 'oauth-token',
    });
    expect(auth('file')).toMatchObject({
      tokenFile: '~/.ccpod/credentials/f/t',
      type: 'oauth-token',
    });
  });

  it("offers to copy another profile's auth", async () => {
    answers.push('quick', 'env', 'MY_KEY', false, 'hostname', true);
    await runWizard('first');
    answers.push('quick', 'profile:first', 'full', true);
    await runWizard('second');
    expect(loadProfileConfig(join(dir, 'profiles', 'second')).auth.keyEnv).toBe(
      'MY_KEY',
    );
  });
});
