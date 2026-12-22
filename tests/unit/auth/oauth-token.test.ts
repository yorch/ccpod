import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dropOutrankingAuthEnv,
  explainProjectEnvEntry,
  resolveAuth,
  warnOutrankingSettings,
} from '../../../src/auth/resolver.ts';
import { profileConfigSchema } from '../../../src/config/schema.ts';

const TOKEN = `sk-ant-oat01-${'x'.repeat(40)}`;
const auth = { type: 'oauth-token' as const };
const VARS = ['CCPOD_TEST_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'MY_TOKEN'];
const saved: Record<string, string | undefined> = {};
let home: string;
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  for (const name of VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  home = mkdtempSync(join(tmpdir(), 'ccpod-token-'));
  process.env.CCPOD_TEST_DIR = home;
  warn = spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const name of VARS) {
    if (saved[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = saved[name];
    }
  }
  rmSync(home, { force: true, recursive: true });
  warn.mockRestore();
});

describe('auth.type: oauth-token', () => {
  it('reads the token from tokenEnv, by default CLAUDE_CODE_OAUTH_TOKEN', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = `${TOKEN}\n`;
    expect(resolveAuth(auth)).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN });
    expect(() => resolveAuth({ ...auth, tokenEnv: 'MY_TOKEN' })).toThrow(
      /MY_TOKEN is not set/,
    );
    process.env.MY_TOKEN = `${TOKEN}2`;
    expect(resolveAuth({ ...auth, tokenEnv: 'MY_TOKEN' })).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN}2`,
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('reads tokenFile with the containment rules of keyFile', () => {
    mkdirSync(join(home, 'credentials'));
    const tokenFile = join(home, 'credentials', 'token');
    expect(() => resolveAuth({ ...auth, tokenFile })).toThrow(/missing/);
    writeFileSync(tokenFile, `${TOKEN}\n`);
    expect(resolveAuth({ ...auth, tokenFile })).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
    });
    const link = join(home, 'credentials', 'link');
    symlinkSync(tokenFile, link);
    expect(() => resolveAuth({ ...auth, tokenFile: link })).toThrow(
      /auth.tokenFile .* must not be a symlink/,
    );
  });

  it('only accepts a tokenFile below ~/.ccpod', () => {
    const parse = (tokenFile: string) =>
      profileConfigSchema.shape.auth.safeParse({ ...auth, tokenFile });
    expect(parse('~/.ccpod/credentials/a/token').success).toBe(true);
    expect(parse('~/.ssh/id_ed25519').success).toBe(false);
    expect(parse('~/.ccpod/../.ssh/x').success).toBe(false);
  });

  it.each([
    ['sk-ant-api03-SECRET', /API key/],
    ['sk-ant-ort01-SECRET', /refresh token/],
    ['{"claudeAiOauth":"SECRET"}', /JSON/],
    ['sk-ant-oat01-SECRET\nrest', /line breaks/],
  ])('refuses %p without repeating it', (value, message) => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = value;
    let error = '';
    try {
      resolveAuth(auth);
    } catch (err) {
      error = String(err);
    }
    expect(error).toMatch(message);
    expect(error).not.toContain('SECRET');
  });

  it('only warns about an unknown shape', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'gateway-SECRET';
    expect(resolveAuth(auth)).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: 'gateway-SECRET',
    });
    expect(String(warn.mock.calls)).toContain('does not look like');
    expect(String(warn.mock.calls)).not.toContain('SECRET');
  });

  it('keeps credentials that claude prefers out of the container', () => {
    const env = { ANTHROPIC_API_KEY: 'SECRET', OTHER: '1' };
    expect(dropOutrankingAuthEnv(auth, env)).toEqual({ OTHER: '1' });
    expect(String(warn.mock.calls)).toContain('ANTHROPIC_API_KEY');
    expect(String(warn.mock.calls)).not.toContain('SECRET');
    expect(dropOutrankingAuthEnv({ type: 'oauth' }, env)).toEqual(env);
  });

  it('says so when the profile settings outrank the token', () => {
    warnOutrankingSettings(auth, { env: { FOO: '1' } });
    expect(warn).not.toHaveBeenCalled();
    warnOutrankingSettings(auth, {
      apiKeyHelper: 'x',
      env: { ANTHROPIC_AUTH_TOKEN: 'SECRET' },
    });
    expect(String(warn.mock.calls)).toContain(
      'apiKeyHelper, env.ANTHROPIC_AUTH_TOKEN',
    );
  });

  it('a project may not set or forward the token', () => {
    for (const entry of [
      'CLAUDE_CODE_OAUTH_TOKEN',
      'claude_code_oauth_token=x',
    ]) {
      expect(
        explainProjectEnvEntry(entry, ['CLAUDE_CODE_OAUTH_TOKEN']).eligible,
      ).toBe(false);
    }
  });
});
