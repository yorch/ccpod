import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuthProxy } from '../../../src/auth/proxy.ts';
import {
  apiKeyUpstream,
  assertSettingsKeepProxy,
  dropOutrankingAuthEnv,
  explainProjectEnvEntry,
  requireHostApiKey,
  resolveAuth,
  withholdApiKey,
} from '../../../src/auth/resolver.ts';
import { profileConfigSchema } from '../../../src/config/schema.ts';

const KEY = 'sk-ant-api03-SECRET';
const SENTINEL = 'sk-ant-api03-ccpod-proxy-test';
const auth = { keyEnv: 'MY_KEY', type: 'api-key' as const, viaProxy: true };
const VARS = ['CCPOD_TEST_DIR', 'MY_KEY'];
const saved: Record<string, string | undefined> = {};
let home: string;
let warn: ReturnType<typeof spyOn>;

beforeEach(() => {
  for (const name of VARS) {
    saved[name] = process.env[name];
  }
  home = mkdtempSync(join(tmpdir(), 'ccpod-via-proxy-'));
  process.env.CCPOD_TEST_DIR = home;
  process.env.MY_KEY = KEY;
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

const errorOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    return String(err);
  }
  return '';
};

describe('auth.viaProxy', () => {
  it('is only accepted with an API key', () => {
    const parse = (value: object) =>
      profileConfigSchema.safeParse({
        auth: value,
        config: { source: 'local' },
        name: 'p',
      }).success;
    expect(parse(auth)).toBe(true);
    for (const type of ['oauth', 'oauth-token', 'proxy']) {
      expect(parse({ type, viaProxy: true })).toBe(false);
    }
  });

  it('gives the key to the proxy and not to the container', () => {
    expect(resolveAuth(auth)).toEqual({});
    expect(requireHostApiKey(auth)).toEqual({ key: KEY, source: 'MY_KEY' });
    delete process.env.MY_KEY;
    expect(() => resolveAuth(auth)).toThrow(/set MY_KEY/);
    mkdirSync(join(home, 'credentials'));
    const keyFile = join(home, 'credentials', 'key');
    writeFileSync(keyFile, `${KEY}\n`);
    expect(requireHostApiKey({ ...auth, keyFile })).toEqual({
      key: KEY,
      source: keyFile,
    });
  });

  it('refuses what cannot be a key, without repeating it', () => {
    process.env.MY_KEY = `${KEY}\nrest`;
    const error = errorOf(() => resolveAuth(auth));
    expect(error).toContain('MY_KEY holds');
    expect(error).not.toContain('SECRET');
  });

  it('drops every variable that holds the key or outranks it', () => {
    const env = {
      ANTHROPIC_API_KEY: KEY,
      ANTHROPIC_AUTH_TOKEN: 'other',
      ANTHROPIC_CUSTOM_HEADERS: `x: Bearer ${KEY}`,
      MY_KEY: KEY,
      OTHER: '1',
    };
    expect(withholdApiKey(auth, dropOutrankingAuthEnv(auth, env))).toEqual({
      OTHER: '1',
    });
    const messages = String(warn.mock.calls);
    expect(messages).toContain('not passing MY_KEY');
    expect(messages).toContain('instead of the API key of this profile');
    expect(messages).not.toContain('SECRET');
    expect(withholdApiKey({ ...auth, viaProxy: false }, env)).toEqual(env);
  });

  it('uses the ANTHROPIC_BASE_URL of the profile as upstream', () => {
    const upstream = (url?: string) =>
      apiKeyUpstream({
        env: url ? { ANTHROPIC_BASE_URL: url } : {},
        services: { gateway: { image: 'x' } },
      });
    expect(upstream()).toBeUndefined();
    expect(upstream('https://gw.example.com/anthropic/')).toBe(
      'https://gw.example.com/anthropic',
    );
    expect(upstream('http://localhost:4000')).toBe('http://localhost:4000');
    for (const [url, message] of [
      ['gw.example.com', /not a URL/],
      ['ftp://gw.example.com', /https/],
      ['https://me:SECRET@gw.example.com', /password/],
      ['http://host.docker.internal:4000', /use localhost/],
      ['http://gateway:4000', /sidecar/],
    ] as const) {
      const error = errorOf(() => upstream(url));
      expect(error).toMatch(message);
      expect(error).not.toContain('SECRET');
    }
  });

  it('cannot be redirected by a project, even with an approved forward', () => {
    for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY']) {
      expect(explainProjectEnvEntry(name, [name]).eligible).toBe(false);
      expect(explainProjectEnvEntry(`${name}=x`).eligible).toBe(false);
    }
  });

  it('refuses profile settings that go around the proxy', () => {
    const env = { ANTHROPIC_BASE_URL: 'https://x', FOO: '1' };
    expect(() => assertSettingsKeepProxy(auth, { env })).toThrow(
      /env\.ANTHROPIC_BASE_URL/,
    );
    assertSettingsKeepProxy(auth, { env: { FOO: '1' } });
    assertSettingsKeepProxy({ type: 'api-key' }, { env });
  });
});

describe('AuthProxy with an API key', () => {
  let upstream: Server;
  let proxy: AuthProxy;
  let base: string;
  let status: number;
  let seen: IncomingMessage[];

  beforeEach(async () => {
    status = 200;
    seen = [];
    upstream = createServer((req, res) => {
      seen.push(req);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"from upstream"}}');
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    const { port } = upstream.address() as AddressInfo;
    proxy = new AuthProxy({
      apiKey: KEY,
      apiUpstream: `http://127.0.0.1:${port}/gw`,
      hostname: '127.0.0.1',
      readCredentials: () => {
        throw new Error('must not look for a login');
      },
      sentinelKey: SENTINEL,
    });
    await proxy.start();
    base = `http://127.0.0.1:${proxy.resolvedPort}`;
  });
  afterEach(async () => {
    await proxy.stop();
    upstream.closeAllConnections?.();
    await new Promise<void>((r) => upstream.close(() => r()));
  });

  const call = (
    path = '/v1/messages?beta=true',
    headers: Record<string, string> = {},
    method = 'POST',
  ) =>
    fetch(base + path, {
      ...(method === 'POST' ? { body: '{}' } : {}),
      headers: { 'x-api-key': SENTINEL, ...headers },
      method,
    });

  it('only swaps the key', async () => {
    const res = await call(undefined, {
      'anthropic-beta': 'a-1,b-2',
      'anthropic-version': '2023-06-01',
      'x-app': 'cli',
      'x-http-method-override': 'DELETE',
      'x-original-url': '/admin',
    });
    expect(res.status).toBe(200);
    expect(seen[0]?.url).toBe('/gw/v1/messages?beta=true');
    const headers = seen[0]?.headers ?? {};
    expect(headers['x-api-key']).toBe(KEY);
    expect(headers.authorization).toBeUndefined();
    expect(headers['anthropic-beta']).toBe('a-1,b-2');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['x-app']).toBe('cli');
    expect(headers['x-original-url']).toBeUndefined();
    expect(headers['x-http-method-override']).toBeUndefined();
  });

  it('refuses callers without the sentinel key', async () => {
    expect((await call(undefined, { 'x-api-key': KEY })).status).toBe(401);
    expect(seen).toHaveLength(0);
    expect(proxy.keyRefused).toBe(false);
  });

  it('passes on a refusal once, and tells Claude not to retry', async () => {
    status = 401;
    const res = await call();
    expect(res.status).toBe(401);
    expect(res.headers.get('x-should-retry')).toBe('false');
    expect(await res.text()).toContain('from upstream');
    expect(seen).toHaveLength(1);
    expect(proxy.keyRefused).toBe(true);

    // Nor does a refusal elsewhere say anything about the key.
    status = 200;
    await call();
    status = 401;
    await call('/v1/organizations/me', {}, 'GET');
    expect(proxy.keyRefused).toBe(false);
  });

  it('stays below the path of the gateway, and does not echo the key', async () => {
    // fetch would normalize the path itself.
    const { request } = await import('node:http');
    const raw = (path: string, method: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        request(
          {
            headers: { 'x-api-key': SENTINEL },
            host: '127.0.0.1',
            method,
            path,
            port: proxy.resolvedPort,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        )
          .on('error', reject)
          .end();
      });
    await raw('/../admin', 'GET');
    await raw('/%2e%2e/admin', 'GET');
    await raw('/v1/messages', 'TRACE');
    for (const path of [
      '/v1/..%2fadmin',
      '/v1/%252e%252e%252fadmin',
      '/v1/..%5cadmin',
      '/v1/..;x=1/admin',
      '/v1/%2e.%3bx/admin',
      '/v1/%2e%09%2e%2fadmin',
      '/v1/..%20/admin',
      '/v1/a%2F..%00/admin',
      '/v1/%c0%ae%c0%ae/admin',
      '/v1/%u002e%u002e/admin',
      `/v1/%${'25'.repeat(20)}2e./admin`,
    ]) {
      expect(await raw(path, 'GET')).toBe(400);
    }
    expect(seen).toEqual([]);
    for (const path of [
      '/v1/models/org%2Fmodel..v1',
      '/v1/f/%C3%A9%20a.txt',
      '/v1/x?next=../y%zz',
    ]) {
      expect(await raw(path, 'GET')).toBe(200);
    }
    expect(
      seen.filter((r) => r.method === 'TRACE' || !r.url?.startsWith('/gw/')),
    ).toEqual([]);
  });
});
