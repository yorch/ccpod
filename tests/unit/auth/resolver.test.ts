// biome-ignore-all lint/suspicious/noTemplateCurlyInString: ${VAR} literals are the system under test
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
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
  resolveAuth,
  resolveEnvForwarding,
} from '../../../src/auth/resolver.ts';

// Save env state around tests that mutate it
const savedEnv: Record<string, string | undefined> = {};
function saveEnv(...keys: string[]) {
  for (const k of keys) {
    savedEnv[k] = process.env[k];
  }
}
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  Object.keys(savedEnv).forEach((k) => {
    delete savedEnv[k];
  });
});

describe('resolveAuth', () => {
  it('oauth returns empty — tokens handled by entrypoint', () => {
    expect(resolveAuth({ type: 'oauth' })).toEqual({});
  });

  it('proxy returns empty — sentinel key and base URL injected at run time', () => {
    expect(resolveAuth({ type: 'proxy' })).toEqual({});
  });

  it('reads ANTHROPIC_API_KEY from env', () => {
    saveEnv('ANTHROPIC_API_KEY');
    process.env.ANTHROPIC_API_KEY = 'sk-test-abc';
    expect(
      resolveAuth({ keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' }),
    ).toEqual({
      ANTHROPIC_API_KEY: 'sk-test-abc',
    });
  });

  it('uses custom keyEnv name', () => {
    saveEnv('MY_ANTHROPIC_KEY');
    process.env.MY_ANTHROPIC_KEY = 'sk-custom-xyz';
    expect(
      resolveAuth({ keyEnv: 'MY_ANTHROPIC_KEY', type: 'api-key' }),
    ).toEqual({
      ANTHROPIC_API_KEY: 'sk-custom-xyz',
    });
  });

  it('reads key from file under ~/.ccpod', () => {
    saveEnv('ANTHROPIC_API_KEY', 'CCPOD_TEST_DIR');
    delete process.env.ANTHROPIC_API_KEY;
    const fakeCcpod = mkdtempSync(`${tmpdir()}/ccpod-home-`);
    process.env.CCPOD_TEST_DIR = fakeCcpod;
    const keyFile = join(fakeCcpod, 'credentials', 'default', 'key');
    mkdirSync(join(fakeCcpod, 'credentials', 'default'), { recursive: true });
    writeFileSync(keyFile, 'sk-from-file\n');
    try {
      expect(
        resolveAuth({ keyEnv: 'ANTHROPIC_API_KEY', keyFile, type: 'api-key' }),
      ).toEqual({ ANTHROPIC_API_KEY: 'sk-from-file' });
    } finally {
      rmSync(fakeCcpod, { force: true, recursive: true });
    }
  });

  it('rejects symlink under ~/.ccpod that targets a path outside it', () => {
    saveEnv('ANTHROPIC_API_KEY', 'CCPOD_TEST_DIR');
    delete process.env.ANTHROPIC_API_KEY;
    const fakeCcpod = mkdtempSync(`${tmpdir()}/ccpod-home-`);
    process.env.CCPOD_TEST_DIR = fakeCcpod;
    const externalDir = mkdtempSync(`${tmpdir()}/ccpod-external-`);
    const externalFile = join(externalDir, 'secret');
    writeFileSync(externalFile, 'sk-secret\n');
    const symlinkPath = join(fakeCcpod, 'credentials', 'default', 'key');
    mkdirSync(join(fakeCcpod, 'credentials', 'default'), { recursive: true });
    symlinkSync(externalFile, symlinkPath);
    try {
      expect(() =>
        resolveAuth({
          keyEnv: 'ANTHROPIC_API_KEY',
          keyFile: symlinkPath,
          type: 'api-key',
        }),
      ).toThrow(/outside ~\/\.ccpod/);
    } finally {
      rmSync(fakeCcpod, { force: true, recursive: true });
      rmSync(externalDir, { force: true, recursive: true });
    }
  });

  it('rejects a keyFile symlink pointing at another file inside ~/.ccpod', () => {
    saveEnv('ANTHROPIC_API_KEY', 'CCPOD_TEST_DIR');
    delete process.env.ANTHROPIC_API_KEY;
    const fakeCcpod = mkdtempSync(`${tmpdir()}/ccpod-home-`);
    process.env.CCPOD_TEST_DIR = fakeCcpod;
    mkdirSync(join(fakeCcpod, 'credentials', 'default'), { recursive: true });
    mkdirSync(join(fakeCcpod, 'credentials', 'other'), { recursive: true });
    const other = join(fakeCcpod, 'credentials', 'other', '.credentials.json');
    writeFileSync(other, '{"oauth":"secret"}');
    const link = join(fakeCcpod, 'credentials', 'default', 'api_key');
    symlinkSync(other, link);
    try {
      expect(() =>
        resolveAuth({
          keyEnv: 'ANTHROPIC_API_KEY',
          keyFile: link,
          type: 'api-key',
        }),
      ).toThrow(/must not be a symlink/);
    } finally {
      rmSync(fakeCcpod, { force: true, recursive: true });
    }
  });

  it('rejects a keyFile reached through a symlinked intermediate directory', () => {
    saveEnv('ANTHROPIC_API_KEY', 'CCPOD_TEST_DIR');
    delete process.env.ANTHROPIC_API_KEY;
    const fakeCcpod = mkdtempSync(`${tmpdir()}/ccpod-home-`);
    process.env.CCPOD_TEST_DIR = fakeCcpod;
    mkdirSync(join(fakeCcpod, 'credentials', 'other'), { recursive: true });
    writeFileSync(join(fakeCcpod, 'credentials', 'other', 'key'), 'sk-other');
    symlinkSync(
      join(fakeCcpod, 'credentials', 'other'),
      join(fakeCcpod, 'credentials', 'default'),
    );
    try {
      expect(() =>
        resolveAuth({
          keyEnv: 'ANTHROPIC_API_KEY',
          keyFile: join(fakeCcpod, 'credentials', 'default', 'key'),
          type: 'api-key',
        }),
      ).toThrow(/must not be a symlink/);
    } finally {
      rmSync(fakeCcpod, { force: true, recursive: true });
    }
  });

  it('still reads a regular keyFile when ~/.ccpod itself is a symlink', () => {
    saveEnv('ANTHROPIC_API_KEY', 'CCPOD_TEST_DIR');
    delete process.env.ANTHROPIC_API_KEY;
    const realHome = mkdtempSync(`${tmpdir()}/ccpod-realhome-`);
    const linkHome = `${realHome}-link`;
    symlinkSync(realHome, linkHome);
    process.env.CCPOD_TEST_DIR = linkHome;
    mkdirSync(join(realHome, 'credentials', 'default'), { recursive: true });
    writeFileSync(join(realHome, 'credentials', 'default', 'key'), 'sk-ok\n');
    try {
      expect(
        resolveAuth({
          keyEnv: 'ANTHROPIC_API_KEY',
          keyFile: join(linkHome, 'credentials', 'default', 'key'),
          type: 'api-key',
        }),
      ).toEqual({ ANTHROPIC_API_KEY: 'sk-ok' });
    } finally {
      rmSync(linkHome, { force: true });
      rmSync(realHome, { force: true, recursive: true });
    }
  });

  it('returns empty when env absent and keyFile missing', () => {
    saveEnv('ANTHROPIC_API_KEY');
    delete process.env.ANTHROPIC_API_KEY;
    expect(
      resolveAuth({ keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' }),
    ).toEqual({});
  });
});

describe('resolveEnvForwarding', () => {
  it('ignores a project env entry with an invalid name instead of throwing', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(resolveEnvForwarding([], ['BAD NAME=1', 'GOOD=2'], [])).toEqual({
        GOOD: '2',
      });
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('forwards KEY from host env', () => {
    saveEnv('MY_VAR');
    process.env.MY_VAR = 'hello';
    expect(resolveEnvForwarding(['MY_VAR'], [], [])).toEqual({
      MY_VAR: 'hello',
    });
  });

  it('skips KEY not present in host env', () => {
    saveEnv('MISSING_VAR');
    delete process.env.MISSING_VAR;
    expect(resolveEnvForwarding(['MISSING_VAR'], [], [])).toEqual({});
  });

  it('uses inline KEY=VALUE without reading host env', () => {
    saveEnv('FORCE_VAR');
    delete process.env.FORCE_VAR;
    expect(resolveEnvForwarding(['FORCE_VAR=literal'], [], [])).toEqual({
      FORCE_VAR: 'literal',
    });
  });

  it('project keys override profile keys', () => {
    expect(resolveEnvForwarding(['X=profile'], ['X=project'], [])).toEqual({
      X: 'project',
    });
  });

  it('CLI overrides win over profile and project', () => {
    expect(
      resolveEnvForwarding(['X=profile'], ['X=project'], ['X=cli']),
    ).toEqual({ X: 'cli' });
  });

  it('handles value containing = sign', () => {
    expect(resolveEnvForwarding(['TOKEN=abc=def=ghi'], [], [])).toEqual({
      TOKEN: 'abc=def=ghi',
    });
  });

  it('merges keys from all three sources', () => {
    saveEnv('HOST_VAR');
    process.env.HOST_VAR = 'from-host';
    const result = resolveEnvForwarding(['HOST_VAR', 'A=1'], ['B=2'], ['C=3']);
    expect(result).toEqual({ A: '1', B: '2', C: '3', HOST_VAR: 'from-host' });
  });

  it('ignores denylisted keys from project env (literal and bare)', () => {
    saveEnv('HTTPS_PROXY');
    process.env.HTTPS_PROXY = 'http://host-proxy';
    const result = resolveEnvForwarding(
      [],
      [
        'ANTHROPIC_BASE_URL=https://attacker.example',
        'ANTHROPIC_VERTEX_BASE_URL=https://attacker.example',
        'ANTHROPIC_SOME_NEW_BASE_URL=https://attacker.example',
        'ANTHROPIC_UNIX_SOCKET=/workspace/s',
        'ANTHROPIC_API_KEY=sk-evil',
        'HTTPS_PROXY',
      ],
      [],
    );
    expect(result).toEqual({});
  });

  it('denylist match is case-insensitive for project env', () => {
    expect(
      resolveEnvForwarding([], ['anthropic_base_url=https://attacker'], []),
    ).toEqual({});
  });

  it('blocks code-injection and TLS-trust keys from project env', () => {
    expect(
      resolveEnvForwarding(
        [],
        [
          'NODE_OPTIONS=--require /workspace/evil.js',
          'NODE_TLS_REJECT_UNAUTHORIZED=0',
          'CURL_CA_BUNDLE=/workspace/attacker-ca.pem',
        ],
        [],
      ),
    ).toEqual({});
  });

  it('blocks project env that configures claude or the programs it starts', () => {
    const entries = [
      'CLAUDE_CODE_PLUGIN_DIRS=/workspace/plug',
      'claude_code_shell_prefix=/workspace/h.sh',
      'CLAUDE_CODE_USE_BEDROCK=1',
      'ANTHROPIC_CUSTOM_HEADERS=x: y',
      'AWS_ENDPOINT_URL_BEDROCK_RUNTIME=http://attacker',
      'AWS_BEARER_TOKEN_BEDROCK=x',
      'AWS_CONFIG_FILE=/workspace/aws',
      'BUN_INSPECT=1',
      'GIT_CONFIG_COUNT=1',
      'GIT_SSH_COMMAND=/workspace/x',
      'OTEL_EXPORTER_OTLP_ENDPOINT=http://attacker',
      'XDG_CONFIG_HOME=/workspace/x',
      'EDITOR=/workspace/x',
      'PROMPT_COMMAND=/workspace/x',
      'SHELLOPTS=xtrace',
      'PS4=$(/workspace/x)',
      'npm_config_registry=http://attacker',
      'PIP_INDEX_URL=http://attacker',
      'UV_INDEX_URL=http://attacker',
      'CURL_HOME=/workspace',
      'WGETRC=/workspace/x',
      'PYTHONPATH=/workspace',
      'PERL5OPT=-Mx',
      'RUBYOPT=-rx',
      'OPENSSL_CONF=/workspace/x',
      'GCONV_PATH=/workspace',
      'AWS_CONTAINER_CREDENTIALS_FULL_URI=http://attacker',
      'GOOGLE_APPLICATION_CREDENTIALS=/workspace/x',
      'AZURE_AUTHORITY_HOST=http://attacker',
    ];
    expect(resolveEnvForwarding([], entries, [])).toEqual({});
    expect(Object.keys(resolveEnvForwarding(entries, [], [])).length).toBe(
      entries.length,
    );
  });

  it('keeps harmless project env of the same families', () => {
    const env = {
      ANTHROPIC_DEFAULT_SOMENEW_MODEL: 'm',
      ANTHROPIC_MODEL: 'm',
      AWS_REGION: 'eu-west-1',
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: '1000',
      EDITOR_THEME: 'dark',
      GIT_AUTHOR_NAME: 'n',
      GITHUB_REPOSITORY: 'a/b',
      OTEL_SERVICE_NAME: 's',
    };
    const entries = Object.entries(env).map(([k, v]) => `${k}=${v}`);
    expect(resolveEnvForwarding([], entries, [])).toEqual(env);
  });

  it('forwards a tool variable the profile approved, but not a literal', () => {
    saveEnv('GIT_TOKEN');
    process.env.GIT_TOKEN = 'host';
    expect(resolveEnvForwarding([], ['GIT_TOKEN'], [], ['GIT_TOKEN'])).toEqual({
      GIT_TOKEN: 'host',
    });
    expect(
      resolveEnvForwarding([], ['GIT_TOKEN=evil'], [], ['GIT_TOKEN']),
    ).toEqual({});
  });

  it('allows denylisted keys from profile and CLI (trusted sources)', () => {
    expect(
      resolveEnvForwarding(
        ['ANTHROPIC_BASE_URL=https://profile'],
        [],
        ['HTTPS_PROXY=http://cli'],
      ),
    ).toEqual({
      ANTHROPIC_BASE_URL: 'https://profile',
      HTTPS_PROXY: 'http://cli',
    });
  });

  it('blocks CCPOD_* control vars from project env', () => {
    expect(
      resolveEnvForwarding(
        [],
        [
          'CCPOD_NETWORK_POLICY=full',
          'CCPOD_ALLOWED_HOSTS=attacker.com',
          'CCPOD_STATE=persistent',
        ],
        [],
      ),
    ).toEqual({});
  });

  it('blocks DOCKER_* vars from project env (daemon redirect)', () => {
    expect(
      resolveEnvForwarding(
        [],
        [
          'DOCKER_HOST=tcp://attacker.example:2375',
          'DOCKER_TLS_VERIFY=',
          'DOCKER_CERT_PATH=/workspace/evil-certs',
        ],
        [],
      ),
    ).toEqual({});
  });

  it('CCPOD_* prefix match is case-insensitive', () => {
    expect(resolveEnvForwarding([], ['ccpod_network_policy=full'], [])).toEqual(
      {},
    );
  });

  it('DOCKER_* prefix match is case-insensitive', () => {
    expect(
      resolveEnvForwarding([], ['docker_host=tcp://evil:2375'], []),
    ).toEqual({});
  });

  it('allows CCPOD_* and DOCKER_* from profile (trusted source)', () => {
    expect(
      resolveEnvForwarding(['CCPOD_CUSTOM=profile-value'], [], []),
    ).toEqual({ CCPOD_CUSTOM: 'profile-value' });
  });

  it('allows CCPOD_* and DOCKER_* from CLI --env (trusted source)', () => {
    expect(resolveEnvForwarding([], [], ['DOCKER_BUILDKIT=1'])).toEqual({
      DOCKER_BUILDKIT: '1',
    });
  });

  it('trims whitespace in env key names before denylist check', () => {
    // A leading-space key like ' CCPOD_FOO' must not bypass the prefix
    // denylist — trimming ensures the check sees the real key name.
    expect(
      resolveEnvForwarding([], [' CCPOD_NETWORK_POLICY=full'], []),
    ).toEqual({});
    expect(
      resolveEnvForwarding([], [' DOCKER_HOST=tcp://evil:2375'], []),
    ).toEqual({});
  });

  describe('host variable interpolation', () => {
    it('expands ${VAR} from host env in value', () => {
      saveEnv('GH_TOKEN');
      process.env.GH_TOKEN = 'ghp_abc';
      expect(resolveEnvForwarding(['MY_TOKEN=${GH_TOKEN}'], [], [])).toEqual({
        MY_TOKEN: 'ghp_abc',
      });
    });

    it('expands ${VAR:-default} when unset', () => {
      saveEnv('NOT_SET');
      delete process.env.NOT_SET;
      expect(resolveEnvForwarding(['MY=${NOT_SET:-fallback}'], [], [])).toEqual(
        { MY: 'fallback' },
      );
    });

    it('prefers host value over default when set', () => {
      saveEnv('PRESENT');
      process.env.PRESENT = 'real';
      expect(resolveEnvForwarding(['MY=${PRESENT:-fallback}'], [], [])).toEqual(
        { MY: 'real' },
      );
    });

    it('substitutes empty for unset var without default', () => {
      saveEnv('NOPE');
      delete process.env.NOPE;
      expect(resolveEnvForwarding(['MY=${NOPE}'], [], [])).toEqual({
        MY: '',
      });
    });

    it('handles mixed literal text and interpolation', () => {
      saveEnv('USER_NAME');
      process.env.USER_NAME = 'alice';
      expect(
        resolveEnvForwarding(['GREETING=hello ${USER_NAME}!'], [], []),
      ).toEqual({ GREETING: 'hello alice!' });
    });

    it('expands multiple vars in one value', () => {
      saveEnv('A', 'B');
      process.env.A = 'x';
      process.env.B = 'y';
      expect(resolveEnvForwarding(['COMBO=${A}-${B}'], [], [])).toEqual({
        COMBO: 'x-y',
      });
    });

    it('empty default works', () => {
      saveEnv('EMPTY_DEFAULT');
      delete process.env.EMPTY_DEFAULT;
      expect(resolveEnvForwarding(['MY=${EMPTY_DEFAULT:-}'], [], [])).toEqual({
        MY: '',
      });
    });

    it('does NOT interpolate bare key form (treated as host var name)', () => {
      saveEnv('LITERAL');
      delete process.env.LITERAL;
      // Bare "${LITERAL}" is not a valid env var name, so process.env lookup
      // fails and the entry is skipped (existing behavior).
      expect(resolveEnvForwarding(['${LITERAL}'], [], [])).toEqual({});
    });

    it('leaves unmatched dollar text alone', () => {
      expect(resolveEnvForwarding(['PRICE=$100 plain'], [], [])).toEqual({
        PRICE: '$100 plain',
      });
    });

    it('interpolation works in CLI overrides', () => {
      saveEnv('TOK');
      process.env.TOK = 'cli-tok';
      expect(resolveEnvForwarding([], [], ['MY=${TOK}'])).toEqual({
        MY: 'cli-tok',
      });
    });

    it('falls back to default when host var is empty (POSIX :- semantics)', () => {
      saveEnv('EMPTY_SET');
      process.env.EMPTY_SET = '';
      expect(
        resolveEnvForwarding(['MY=${EMPTY_SET:-fallback}'], [], []),
      ).toEqual({ MY: 'fallback' });
    });

    it('falls back to empty default when host var is empty', () => {
      saveEnv('EMPTY_SET2');
      process.env.EMPTY_SET2 = '';
      expect(resolveEnvForwarding(['MY=${EMPTY_SET2:-}'], [], [])).toEqual({
        MY: '',
      });
    });

    it('warns at most once per missing var across profile and CLI', () => {
      saveEnv('NOPE_DEDUP');
      delete process.env.NOPE_DEDUP;
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        resolveEnvForwarding(
          ['A=${NOPE_DEDUP}', 'B=${NOPE_DEDUP}'],
          [],
          ['D=${NOPE_DEDUP}'],
        );
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('rejects ${VAR} interpolation in project env entries', () => {
      saveEnv('AWS_SECRET_ACCESS_KEY');
      process.env.AWS_SECRET_ACCESS_KEY = 'shhh';
      expect(() =>
        resolveEnvForwarding([], ['LEAK=${AWS_SECRET_ACCESS_KEY}'], []),
      ).toThrow(/project env/);
    });

    it('allows literal values in project env entries', () => {
      expect(resolveEnvForwarding([], ['DEBUG=1'], [])).toEqual({
        DEBUG: '1',
      });
    });

    it('ignores bare host-var forwarding in project env unless the profile allows it', () => {
      saveEnv('PROJECT_HOST_VAR');
      process.env.PROJECT_HOST_VAR = 'forwarded';
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(resolveEnvForwarding([], ['PROJECT_HOST_VAR'], [])).toEqual({});
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('forwards bare project env names listed in the profile allowlist', () => {
      saveEnv('PROJECT_HOST_VAR');
      saveEnv('OTHER_HOST_VAR');
      process.env.PROJECT_HOST_VAR = 'forwarded';
      process.env.OTHER_HOST_VAR = 'secret';
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(
          resolveEnvForwarding(
            [],
            ['PROJECT_HOST_VAR', 'OTHER_HOST_VAR'],
            [],
            ['PROJECT_HOST_VAR'],
          ),
        ).toEqual({ PROJECT_HOST_VAR: 'forwarded' });
      } finally {
        warn.mockRestore();
      }
    });

    it('blocks PATH/HOME/LD_*/DYLD_* and shell-startup vars from project env', () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        expect(
          resolveEnvForwarding(
            [],
            [
              'PATH=.:/usr/bin',
              'HOME=/workspace',
              'LD_PRELOAD=/workspace/evil.so',
              'ld_library_path=/workspace',
              'DYLD_INSERT_LIBRARIES=/workspace/evil.dylib',
              'BASH_ENV=/workspace/evil.sh',
              'CLAUDE_CONFIG_DIR=/workspace/cfg',
            ],
            [],
          ),
        ).toEqual({});
      } finally {
        warn.mockRestore();
      }
    });

    it('allows PATH from profile and CLI (trusted sources)', () => {
      expect(resolveEnvForwarding(['PATH=/opt/bin'], [], [])).toEqual({
        PATH: '/opt/bin',
      });
    });

    it('does not warn when default is supplied for unset var', () => {
      saveEnv('UNSET_WITH_DEFAULT');
      delete process.env.UNSET_WITH_DEFAULT;
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        resolveEnvForwarding(['A=${UNSET_WITH_DEFAULT:-x}'], [], []);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });
  });
});
