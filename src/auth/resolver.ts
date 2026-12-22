import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import { getCcpodHome } from '../profile/manager.ts';
import type { ResolvedConfig } from '../types/index.ts';

export function resolveAuth(
  auth: ResolvedConfig['auth'],
): Record<string, string> {
  if (auth.type === 'proxy') {
    // Proxy mode: the auth proxy daemon handles credential injection at
    // runtime. The sentinel API key and ANTHROPIC_BASE_URL are set by the
    // run command after the proxy starts (the port is ephemeral). Return
    // empty here — the env vars are injected directly into ContainerSpec.
    return {};
  }

  if (auth.type === 'oauth') {
    // OAuth tokens live in the credentials dir, mounted by entrypoint
    return {};
  }

  if (auth.type === 'oauth-token') {
    return { CLAUDE_CODE_OAUTH_TOKEN: resolveOAuthToken(auth) };
  }

  const envVar = auth.keyEnv ?? 'ANTHROPIC_API_KEY';
  const fromEnv = process.env[envVar];
  if (fromEnv) {
    return { ANTHROPIC_API_KEY: fromEnv };
  }
  const fromFile = auth.keyFile
    ? readSecretFile('keyFile', auth.keyFile)
    : undefined;
  if (fromFile !== undefined) {
    return { ANTHROPIC_API_KEY: fromFile };
  }
  console.warn(
    `Warning: ${envVar} not set and no keyFile found. Container may fail to authenticate.`,
  );
  return {};
}

export const DEFAULT_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';

/** Never puts the value into an error: these end up in logs. */
function resolveOAuthToken(auth: ResolvedConfig['auth']): string {
  const envVar = auth.tokenEnv ?? DEFAULT_TOKEN_ENV;
  let source = envVar;
  let token = process.env[envVar]?.trim();
  if (!token && auth.tokenFile) {
    source = auth.tokenFile;
    token = readSecretFile('tokenFile', auth.tokenFile);
  }
  if (!token) {
    throw new Error(
      `auth.type is oauth-token, but ${envVar} is not set${auth.tokenFile ? ` and ${auth.tokenFile} is missing or empty` : ''}. ` +
        `Create a token with 'claude setup-token' and export it as ${envVar}, or save it to a file and set auth.tokenFile.`,
    );
  }
  const problem = token.startsWith('sk-ant-api')
    ? 'an API key (use auth.type: api-key for those)'
    : token.startsWith('sk-ant-ort')
      ? 'a refresh token'
      : token.startsWith('{')
        ? 'JSON'
        : /\s/.test(token)
          ? 'text with spaces or line breaks (was the token wrapped when it was copied?)'
          : undefined;
  if (problem) {
    throw new Error(
      `${source} holds ${problem}, not a token from 'claude setup-token' (sk-ant-oat…).`,
    );
  }
  if (!token.startsWith('sk-ant-oat')) {
    console.warn(
      `Warning: ${source} does not look like a token from 'claude setup-token' (sk-ant-oat…).`,
    );
  }
  return token;
}

// Claude prefers each of these to CLAUDE_CODE_OAUTH_TOKEN.
// https://code.claude.com/docs/en/authentication#authentication-precedence
const OUTRANKS_OAUTH_TOKEN = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_VERTEX',
];

export function outranksOAuthToken(
  auth: ResolvedConfig['auth'],
  name: string,
): boolean {
  return auth.type === 'oauth-token' && OUTRANKS_OAUTH_TOKEN.includes(name);
}

/** Keep other credentials from silently replacing (and billing instead of) the token. */
export function dropOutrankingAuthEnv(
  auth: ResolvedConfig['auth'],
  env: Record<string, string>,
): Record<string, string> {
  const kept = { ...env };
  for (const name of Object.keys(env)) {
    if (outranksOAuthToken(auth, name)) {
      delete kept[name];
      console.warn(
        `Warning: not passing ${name} to the container: Claude would use it instead of the oauth-token of this profile.`,
      );
    }
  }
  return kept;
}

/** The same for settings.json, which is the user's own file: only say so. */
export function warnOutrankingSettings(
  auth: ResolvedConfig['auth'],
  settings: { apiKeyHelper?: unknown; env?: unknown },
): void {
  if (auth.type !== 'oauth-token') {
    return;
  }
  const settingsEnv =
    settings.env && typeof settings.env === 'object' ? settings.env : {};
  const found = [
    ...(settings.apiKeyHelper ? ['apiKeyHelper'] : []),
    ...OUTRANKS_OAUTH_TOKEN.filter((name) => name in settingsEnv).map(
      (name) => `env.${name}`,
    ),
  ];
  if (found.length > 0) {
    console.warn(
      `Warning: the profile's settings.json sets ${found.join(', ')}, which Claude uses instead of the oauth-token of this profile.`,
    );
  }
}

/** Contents of auth.keyFile / auth.tokenFile, or undefined when it is absent. */
function readSecretFile(
  field: 'keyFile' | 'tokenFile',
  configured: string,
): string | undefined {
  const path = resolvePath(configured.replace(/^~/, homedir()));
  // Schema already restricts these to "~/.ccpod/..." strings. Resolve symlinks
  // before reading so a symlink under ~/.ccpod that targets /etc/shadow can't
  // bypass the schema check.
  let realPath: string;
  try {
    realPath = realpathSync(path);
  } catch {
    return undefined;
  }
  // Resolve symlinks on the home dir too so the containment check is
  // symmetric with realPath (R20). Otherwise a symlinked ~/.ccpod — e.g.
  // a macOS temp dir under /var/folders, where /var → /private/var — makes
  // realpathSync(path) diverge from a merely-normalized home and every
  // valid file is rejected as "outside ~/.ccpod". Fall back to the
  // normalized path if the home dir cannot be realpath'd.
  const lexicalHome = resolvePath(getCcpodHome());
  let home: string;
  try {
    home = realpathSync(lexicalHome);
  } catch {
    home = lexicalHome;
  }
  if (realPath !== home && !realPath.startsWith(`${home}/`)) {
    throw new Error(
      `auth.${field} "${configured}" resolves to ${realPath}, outside ~/.ccpod. ` +
        'Refusing to read it — symlinks under ~/.ccpod cannot redirect to host paths.',
    );
  }
  // The container can write into its mounted credentials dir (on Linux the
  // `node` user is remapped to the host uid), so it could plant a symlink to
  // another profile's secrets that stays "inside ~/.ccpod". Reject any
  // symlink at all: the real path must equal the lexical path re-rooted at
  // the real home (a symlinked home itself is still fine).
  const rel = relative(lexicalHome, path);
  if (rel.startsWith('..') || isAbsolute(rel) || realPath !== join(home, rel)) {
    throw new Error(
      `auth.${field} "${configured}" must not be a symlink (resolves to ${realPath}).`,
    );
  }
  if (!lstatSync(realPath).isFile()) {
    throw new Error(
      `auth.${field} "${configured}" must not be a symlink or non-regular file.`,
    );
  }
  return readFileSync(realPath, 'utf8').trim();
}

function interpolateHostEnv(
  value: string,
  context: { source: string },
  warned: Set<string>,
): string {
  // Local regex avoids shared `lastIndex` state. Names follow POSIX shell
  // identifier rules. Defaults are literal — no nested expansion. The `:-`
  // form falls back on both unset and empty values, matching POSIX semantics.
  const re = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
  return value.replace(re, (_match, name: string, def?: string) => {
    const hostValue = process.env[name];
    if (def !== undefined) {
      return hostValue !== undefined && hostValue !== '' ? hostValue : def;
    }
    if (hostValue !== undefined) {
      return hostValue;
    }
    if (!warned.has(name)) {
      warned.add(name);
      console.warn(
        `Warning: ${context.source} references unset host variable \${${name}}; substituting empty string. Use \${${name}:-default} to silence.`,
      );
    }
    return '';
  });
}

// Env vars an untrusted project .ccpod.yml may not set (compared
// case-insensitively). These can redirect API traffic away from Anthropic —
// exfiltrating the profile's resolved credential — inject code into the
// credential-bearing Node process, or weaken TLS trust. The profile owner and
// --env can still set them; only project-sourced entries are blocked. (Egress
// is separately constrained by a `restricted` network policy; this list closes
// the in-process redirect/injection path.)
const PROJECT_ENV_DENYLIST = new Set([
  // Anthropic credential + endpoint redirection
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_UNIX_SOCKET',
  'CLAUDE_CODE_OAUTH_TOKEN',
  // Proxy redirection (Node honors upper- and lower-case; matched via toUpperCase)
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  // Code injection into the Node/Bun process
  'NODE_OPTIONS',
  'BUN_OPTIONS',
  // Binary/library hijack: a project-set PATH or HOME would make the root
  // entrypoint (and, via secretEnv, the host docker CLI) execute binaries or
  // shell startup files shipped in the cloned repo.
  'PATH',
  'HOME',
  'SHELL',
  'BASH_ENV',
  'ENV',
  'IFS',
  // Redirects where Claude reads its (trusted) config from
  'CLAUDE_CONFIG_DIR',
  // TLS-trust weakening (Node + non-Node MCP servers)
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
]);

// Prefixes for env vars an untrusted project may not set. CCPOD_* control vars
// (e.g. CCPOD_NETWORK_POLICY) are constructed by builder.ts and must never come
// from a cloned repo — otherwise a project can bypass the profile's network
// policy or other sandbox controls. DOCKER_* vars (e.g. DOCKER_HOST) can
// redirect the docker CLI itself to an attacker-controlled daemon. LD_* /
// DYLD_* (e.g. LD_PRELOAD) inject shared libraries into whatever process
// receives them. Compared case-insensitively against the upper-cased key name.
const PROJECT_ENV_PREFIX_DENYLIST = ['CCPOD_', 'DOCKER_', 'LD_', 'DYLD_'];

// Variables that configure Claude itself or the programs it, `ccpod shell` and
// the profile's init commands start. Claude reads hundreds of them and gains new
// ones (CLAUDE_CODE_PLUGIN_DIRS loads a plugin, CLAUDE_CODE_SHELL_PREFIX replaces
// the shell), so whole families are blocked and harmless names are let through.
const PROJECT_ENV_TOOL_CONFIG = new RegExp(
  `^(?:${[
    '(?:ANTHROPIC|BUN|CLAUDE|GIT|XDG)_.*',
    'CLAUDECODE',
    // Package managers: the profile's init would install from the repo's server.
    '(?:NPM_CONFIG|PIP|UV)_.*',
    'CURL_HOME|WGETRC',
    // Cloud providers of Claude: endpoints and credential helpers.
    'AWS_(?:ENDPOINT_URL|CONTAINER_).*',
    'AWS_(?:BEARER_TOKEN_BEDROCK|CONFIG_FILE|SHARED_CREDENTIALS_FILE|WEB_IDENTITY_TOKEN_FILE)',
    'AZURE_AUTHORITY_HOST',
    'GOOGLE_(?:APPLICATION_CREDENTIALS|EXTERNAL_ACCOUNT_.*)',
    'OTEL_(?:EXPORTER|LOG)_.*',
    // Shells and interpreters run or load what these name.
    'BASHOPTS|PROMPT_COMMAND|PS[0-4]|SHELLOPTS|ZDOTDIR',
    'GCONV_PATH|NODE_PATH|OPENSSL_CONF|PERL5(?:DB|LIB|OPT)|PYTHON(?:HOME|PATH|STARTUP)|RUBY(?:LIB|OPT)',
    'BROWSER|EDITOR|PAGER|SSH_ASKPASS|VISUAL',
  ].join('|')})$`,
);
const PROJECT_ENV_TOOL_CONFIG_ALLOWED =
  /^(?:ANTHROPIC_(?:DEFAULT_[A-Z]+_|SMALL_FAST_)?MODEL|CLAUDE_CODE_(?:EFFORT_LEVEL|MAX_OUTPUT_TOKENS)|GIT_(?:AUTHOR|COMMITTER)_(?:DATE|EMAIL|NAME))$/;

export type ProjectEnvEligibility =
  | { eligible: true; name: string; kind: 'literal' | 'forward' }
  | {
      eligible: false;
      disposition: 'ignored' | 'rejected';
      name: string;
      reason: string;
    };

/** Explain whether an untrusted project env entry is eligible without reading host env values. */
export function explainProjectEnvEntry(
  entry: string,
  projectForwardAllowlist: string[] = [],
): ProjectEnvEligibility {
  const eqIdx = entry.indexOf('=');
  const name = (eqIdx === -1 ? entry : entry.slice(0, eqIdx)).trim();
  const upperName = name.toUpperCase();
  // The profile named this variable and the value is the host's own.
  const approvedForward =
    eqIdx === -1 && projectForwardAllowlist.includes(name);
  if (
    PROJECT_ENV_DENYLIST.has(upperName) ||
    // One per provider (Bedrock, Vertex, Foundry, ...), and new ones appear.
    /^ANTHROPIC_(.*_)?BASE_URL$/.test(upperName) ||
    PROJECT_ENV_PREFIX_DENYLIST.some((prefix) =>
      upperName.startsWith(prefix),
    ) ||
    (PROJECT_ENV_TOOL_CONFIG.test(upperName) &&
      !PROJECT_ENV_TOOL_CONFIG_ALLOWED.test(upperName) &&
      !approvedForward)
  ) {
    return {
      disposition: 'ignored',
      eligible: false,
      name,
      reason: 'blocked project env key',
    };
  }
  if (eqIdx !== -1 && /\$\{[A-Za-z_]/.test(entry.slice(eqIdx + 1))) {
    return {
      disposition: 'rejected',
      eligible: false,
      name,
      reason: 'project env interpolation is not allowed',
    };
  }
  if (eqIdx === -1 && !approvedForward) {
    return {
      disposition: 'ignored',
      eligible: false,
      name,
      reason:
        'host forwarding is not allowed by profile allowProjectEnvForward',
    };
  }
  return { eligible: true, kind: eqIdx === -1 ? 'forward' : 'literal', name };
}

export function resolveEnvForwarding(
  profileKeys: string[],
  projectKeys: string[],
  cliOverrides: string[],
  projectForwardAllowlist: string[] = [],
): Record<string, string> {
  const resolved: Record<string, string> = {};
  const warned = new Set<string>();

  const apply = (
    entries: string[],
    source: string,
    allowInterpolation: boolean,
  ) => {
    for (const entry of entries) {
      const eqIdx = entry.indexOf('=');
      const rawName = eqIdx !== -1 ? entry.slice(0, eqIdx) : entry;
      // Trim whitespace so a leading-space key like ' CCPOD_FOO' cannot
      // bypass the prefix denylist. Docker would reject such keys anyway,
      // but we want to fail consistently rather than silently forward them.
      const name = rawName.trim();
      // A malformed project name is ignored rather than aborting the run;
      // profile and CLI entries are the user's own and still fail loudly.
      if (!allowInterpolation && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        console.warn(
          `Warning: project .ccpod.yml env entry '${name}' is not a valid variable name — ignoring it.`,
        );
        continue;
      }
      // Only project entries are untrusted; profile/CLI use interpolation.
      const projectEligibility = allowInterpolation
        ? null
        : explainProjectEnvEntry(entry, projectForwardAllowlist);
      if (projectEligibility && !projectEligibility.eligible) {
        if (projectEligibility.disposition === 'rejected') {
          throw new Error(
            `${source} entry '${name}=…' uses \${VAR} interpolation, which is only allowed in profile or --env entries. Use a literal value, or have the profile list the variable in allowProjectEnvForward and forward it bare.`,
          );
        }
        if (projectEligibility.reason === 'blocked project env key') {
          console.warn(
            `Warning: project .ccpod.yml env entry '${name}' is not allowed ` +
              '(it could redirect API traffic, run code inside Claude, or ' +
              'bypass sandbox controls). Set it in the profile if you need it — ignoring it.',
          );
        } else {
          console.warn(
            `Warning: project .ccpod.yml env entry '${name}' forwards a host variable, ` +
              `but the profile does not list it in allowProjectEnvForward — ignoring it.`,
          );
        }
        continue;
      }
      if (eqIdx !== -1) {
        const rawValue = entry.slice(eqIdx + 1);
        resolved[name] = allowInterpolation
          ? interpolateHostEnv(rawValue, { source }, warned)
          : rawValue;
      } else if (
        !allowInterpolation &&
        !projectForwardAllowlist.includes(name)
      ) {
        // A bare name forwards the host value — the same exfiltration path as
        // ${VAR}. Untrusted project config may only do it for names the
        // profile explicitly allows via allowProjectEnvForward.
        console.warn(
          `Warning: project .ccpod.yml env entry '${name}' forwards a host variable, ` +
            `but the profile does not list it in allowProjectEnvForward — ignoring it.`,
        );
      } else if (process.env[name] !== undefined) {
        resolved[name] = process.env[name] ?? '';
      }
    }
  };

  apply(profileKeys, 'profile env', true);
  apply(projectKeys, 'project env', false);
  apply(cliOverrides, 'CLI --env', true);

  return resolved;
}
