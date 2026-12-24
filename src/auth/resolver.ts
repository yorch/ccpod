import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import { getCcpodHome } from '../profile/manager.ts';
import type { ResolvedConfig } from '../types/index.ts';
import { printableLine } from '../util/printable.ts';

/** The container gets a sentinel key; the credential stays with src/auth/proxy.ts. */
export function usesAuthProxy(
  auth: { type?: string; viaProxy?: boolean } | undefined,
): boolean {
  return auth?.type === 'proxy' || auth?.viaProxy === true;
}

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

  if (auth.viaProxy) {
    // Only a check: the key itself goes to the proxy, see withAuthProxy.
    requireHostApiKey(auth);
    return {};
  }

  const found = readApiKey(auth);
  if (found) {
    return { ANTHROPIC_API_KEY: found.key };
  }
  console.warn(
    `Warning: ${auth.keyEnv ?? DEFAULT_KEY_ENV} not set and no keyFile found. Container may fail to authenticate.`,
  );
  return {};
}

const DEFAULT_KEY_ENV = 'ANTHROPIC_API_KEY';

interface ApiKey {
  key: string;
  /** Where it came from, for messages. */
  source: string;
}

function readApiKey(auth: ResolvedConfig['auth']): ApiKey | undefined {
  const envVar = auth.keyEnv ?? DEFAULT_KEY_ENV;
  const fromEnv = process.env[envVar];
  if (fromEnv) {
    return { key: fromEnv, source: envVar };
  }
  const fromFile = auth.keyFile
    ? readSecretFile('keyFile', auth.keyFile)
    : undefined;
  return fromFile !== undefined && auth.keyFile
    ? { key: fromFile, source: auth.keyFile }
    : undefined;
}

/** The key for `auth.viaProxy`. Never puts the value into an error. */
export function requireHostApiKey(auth: ResolvedConfig['auth']): ApiKey {
  const found = readApiKey(auth);
  const key = found?.key.trim();
  if (!found || !key) {
    throw new Error(
      `auth.viaProxy needs an API key: set ${auth.keyEnv ?? DEFAULT_KEY_ENV}${auth.keyFile ? ` or write it to ${auth.keyFile}` : ' or configure auth.keyFile'}.`,
    );
  }
  if (!/^[\x21-\x7e]+$/.test(key)) {
    throw new Error(
      `${found.source} holds spaces, line breaks or special characters, so it is not an API key.`,
    );
  }
  return { key, source: found.source };
}

/**
 * Where the proxy sends the requests of `auth.viaProxy`: the ANTHROPIC_BASE_URL
 * of the profile (or --env; a project cannot set it), such as an LLM gateway.
 * It is contacted from the host. Undefined means Anthropic.
 */
export function apiKeyUpstream(
  config: Pick<ResolvedConfig, 'env' | 'services'>,
): string | undefined {
  const value = config.env.ANTHROPIC_BASE_URL?.trim();
  if (!value) {
    return undefined;
  }
  const problem = (reason: string) =>
    new Error(
      `ANTHROPIC_BASE_URL ${reason}. With auth.viaProxy, ccpod itself sends the requests there, from the host.`,
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw problem('is not a URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw problem('must start with https:// or http://');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw problem('may not contain a user name, password, query or fragment');
  }
  if (url.hostname === 'host.docker.internal') {
    throw problem(
      'names host.docker.internal, which only exists in containers; use localhost',
    );
  }
  if (Object.hasOwn(config.services, url.hostname)) {
    throw problem(
      `names the sidecar '${url.hostname}', which the host cannot reach by that name; publish its port on 127.0.0.1 and use that address`,
    );
  }
  return url.href.replace(/\/+$/, '');
}

/** Drop what would bring the key of `auth.viaProxy` into the container anyway. */
export function withholdApiKey(
  auth: ResolvedConfig['auth'],
  env: Record<string, string>,
): Record<string, string> {
  const key = auth.viaProxy ? readApiKey(auth)?.key.trim() : undefined;
  if (!key) {
    return env;
  }
  return Object.fromEntries(
    Object.entries(env).filter(([name, value]) => {
      if (!value.includes(key)) {
        return true;
      }
      // This one becomes the sentinel key, which needs no mention.
      if (name !== 'ANTHROPIC_API_KEY') {
        console.warn(
          `Warning: not passing ${name} to the container: it holds the API key that auth.viaProxy keeps on the host.`,
        );
      }
      return false;
    }),
  );
}

const VIA_PROXY_SETTINGS_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
];

/** settings.json is applied over the environment, so it would undo the proxy. */
export function assertSettingsKeepProxy(
  auth: ResolvedConfig['auth'],
  settings: { env?: unknown },
): void {
  const { env } = settings;
  if (!auth.viaProxy || !env || typeof env !== 'object') {
    return;
  }
  const found = VIA_PROXY_SETTINGS_ENV.filter((name) => name in env);
  if (found.length > 0) {
    throw new Error(
      `The profile's settings.json sets env.${found.join(', env.')}, so Claude would not use the proxy that auth.viaProxy starts. Remove it there; for a gateway, put ANTHROPIC_BASE_URL under 'env:' in profile.yml.`,
    );
  }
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

// Claude prefers each of these to CLAUDE_CODE_OAUTH_TOKEN, and all but the
// first to ANTHROPIC_API_KEY.
// https://code.claude.com/docs/en/authentication#authentication-precedence
const OUTRANKS_OAUTH_TOKEN = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_VERTEX',
];

export function outranksProfileAuth(
  auth: ResolvedConfig['auth'],
  name: string,
): boolean {
  return (
    OUTRANKS_OAUTH_TOKEN.includes(name) &&
    (auth.type === 'oauth-token' ||
      (auth.viaProxy === true && name !== 'ANTHROPIC_API_KEY'))
  );
}

/** Keep other credentials from silently replacing (and billing instead of) the profile's. */
export function dropOutrankingAuthEnv(
  auth: ResolvedConfig['auth'],
  env: Record<string, string>,
): Record<string, string> {
  const kept = { ...env };
  for (const name of Object.keys(env)) {
    if (outranksProfileAuth(auth, name)) {
      delete kept[name];
      console.warn(
        `Warning: not passing ${name} to the container: Claude would use it instead of the ${authName(auth)} of this profile.`,
      );
    }
  }
  return kept;
}

export function authName(auth: ResolvedConfig['auth']): string {
  return auth.type === 'oauth-token' ? 'oauth-token' : 'API key';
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

export function secretFilePath(configured: string): string {
  return resolvePath(
    configured
      .replace(/^~\/\.ccpod(?=\/|$)/, getCcpodHome())
      .replace(/^~/, homedir()),
  );
}

/** Contents of auth.keyFile / auth.tokenFile, or undefined when it is absent. */
function readSecretFile(
  field: 'keyFile' | 'tokenFile',
  configured: string,
): string | undefined {
  const path = secretFilePath(configured);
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
          `Warning: project .ccpod.yml env entry '${printableLine(name)}' is not a valid variable name — ignoring it.`,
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
            `Warning: project .ccpod.yml env entry '${printableLine(name)}' is not allowed ` +
              '(it could redirect API traffic, run code inside Claude, or ' +
              'bypass sandbox controls). Set it in the profile if you need it — ignoring it.',
          );
        } else {
          console.warn(
            `Warning: project .ccpod.yml env entry '${printableLine(name)}' forwards a host variable, ` +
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
          `Warning: project .ccpod.yml env entry '${printableLine(name)}' forwards a host variable, ` +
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
