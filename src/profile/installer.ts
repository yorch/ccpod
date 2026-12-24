import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { OFFICIAL_IMAGE } from '../constants.ts';
import { fetchWithTimeout } from '../util/fetch.ts';
import { createGit } from './git.ts';

const GIT_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org'];
// Hosts that serve raw file content rather than clonable repositories — must
// be classified as `url`, not `git`, even though they live under "known git
// providers".
const RAW_HOSTS = ['raw.githubusercontent.com', 'gist.githubusercontent.com'];

interface RiskyProfileFields {
  allowProjectClaudeArgs?: boolean;
  allowProjectEnvForward: string[];
  allowProjectHostMounts: boolean;
  allowProjectInit: boolean;
  allowProjectServices: boolean;
  auth?: {
    keyEnv?: string;
    keyFile?: string;
    tokenEnv?: string;
    tokenFile?: string;
    type?: string;
  };
  claudeArgs?: string[];
  config: {
    allowSharedSetup?: boolean;
    path?: string;
    repo?: string;
    shared?: boolean;
  };
  env: string[];
  image?: { dockerfile?: string; use: string };
  init: string[];
  network: { allow?: string[]; policy: string };
  permissions?: string;
  pluginIsolation?: 'per-profile' | 'per-project';
  plugins?: string[];
  ports?: { list?: string[] };
  security?: { privileges: string };
  services: Record<string, { image: string }>;
  ssh: { mountSshDir: boolean };
}

/**
 * Human-readable list of the capabilities a profile grants that deserve a
 * look before installing (init scripts, extra containers, host mounts, open
 * network, trust of project configs). Empty when nothing notable is requested.
 */
export function summarizeProfileRisks(profile: RiskyProfileFields): string[] {
  const out: string[] = [];
  if (profile.init.length > 0) {
    out.push(`runs ${profile.init.length} init command(s) on every start:`);
    for (const cmd of profile.init) {
      out.push(`    $ ${cmd}`);
    }
  }
  for (const [name, svc] of Object.entries(profile.services)) {
    out.push(`starts sidecar '${name}' from image ${svc.image}`);
  }
  if (profile.config.repo) {
    const shared =
      profile.config.shared === false
        ? ''
        : ', which can also add plugins, sidecars and init commands (ccpod-shared.yml)';
    out.push(`pulls its Claude config from ${profile.config.repo}${shared}`);
  }
  if (
    profile.config.allowSharedSetup &&
    profile.config.shared !== false &&
    profile.network.policy === 'restricted'
  ) {
    out.push(
      'lets the init commands and plugins of its Claude config run before the network is restricted (config.allowSharedSetup)',
    );
  }
  if (profile.ssh.mountSshDir) {
    out.push('mounts your ~/.ssh directory into the container');
  }
  if (profile.network.policy === 'full') {
    out.push('allows unrestricted network egress (network.policy: full)');
  }
  if (profile.allowProjectClaudeArgs) {
    out.push('lets any project pass any claude flag (allowProjectClaudeArgs)');
  }
  if (profile.allowProjectInit) {
    out.push('lets any project run init commands (allowProjectInit)');
  }
  if (profile.allowProjectHostMounts) {
    out.push('lets any project mount host paths (allowProjectHostMounts)');
  }
  if (profile.allowProjectServices) {
    out.push(
      'lets any project start sidecar containers (allowProjectServices)',
    );
  }
  if (profile.allowProjectEnvForward.length > 0) {
    out.push(
      `lets projects forward host env vars: ${profile.allowProjectEnvForward.join(', ')}`,
    );
  }
  if (profile.image && profile.image.use !== OFFICIAL_IMAGE) {
    out.push(`runs a non-default image: ${profile.image.use}`);
  }
  if (profile.image?.dockerfile) {
    out.push(`builds a local Dockerfile: ${profile.image.dockerfile}`);
  }
  if (profile.claudeArgs && profile.claudeArgs.length > 0) {
    out.push(`passes extra claude args: ${profile.claudeArgs.join(' ')}`);
  }
  if (profile.permissions === 'permissive') {
    out.push('uses the permissive permissions preset');
  }
  if (profile.plugins && profile.plugins.length > 0) {
    out.push(`installs plugins: ${profile.plugins.join(', ')}`);
  }
  if (profile.security?.privileges === 'docker') {
    out.push(
      profile.network.policy === 'restricted'
        ? "gives the container Docker's default capabilities (security.privileges: docker)"
        : "lets programs in the container become root there, with Docker's default capabilities (security.privileges: docker)",
    );
  }
  if (profile.pluginIsolation === 'per-profile') {
    out.push(
      'shares installed plugins between all projects (pluginIsolation: per-profile)',
    );
  }
  if (profile.ports?.list && profile.ports.list.length > 0) {
    out.push(`publishes ports: ${profile.ports.list.join(', ')}`);
  }
  if (profile.config.path) {
    out.push(`reads its Claude config from host path ${profile.config.path}`);
  }
  if (
    profile.network.policy === 'restricted' &&
    profile.network.allow &&
    profile.network.allow.length > 0
  ) {
    out.push(
      `allows network egress to: ${profile.network.allow.join(', ')} (network.allow)`,
    );
  }
  if (profile.auth?.keyFile) {
    out.push(`reads its API key from ${profile.auth.keyFile}`);
  }
  // Another variable than the usual one could be any secret of yours.
  if (
    profile.auth?.type === 'api-key' &&
    profile.auth.keyEnv &&
    profile.auth.keyEnv !== 'ANTHROPIC_API_KEY'
  ) {
    out.push(`uses your host env var ${profile.auth.keyEnv} as its API key`);
  }
  if (profile.auth?.type === 'oauth-token') {
    out.push(
      `uses your long-lived Claude token from ${[profile.auth.tokenEnv ?? 'CLAUDE_CODE_OAUTH_TOKEN', profile.auth.tokenFile].filter(Boolean).join(' or ')} (readable inside the container)`,
    );
  }
  const gateway = profile.env.find((e) => /^\s*ANTHROPIC_BASE_URL\s*=/.test(e));
  if (gateway) {
    out.push(
      `sends your prompts and Claude credential to ${gateway.slice(gateway.indexOf('=') + 1)} instead of Anthropic`,
    );
  }
  const literalEnv = profile.env.filter(
    (e) => e.includes('=') && !/\$\{/.test(e),
  );
  if (literalEnv.length > 0) {
    out.push(
      `sets ${literalEnv.length} literal env var(s): ${literalEnv.map((e) => e.slice(0, e.indexOf('='))).join(', ')}`,
    );
  }
  const interpolated = profile.env.filter((e) => /\$\{/.test(e));
  if (interpolated.length > 0) {
    out.push(`forwards host env via interpolation: ${interpolated.join(', ')}`);
  }
  return out;
}

type InstallSource =
  | { type: 'git'; url: string }
  | { type: 'url'; url: string }
  | { type: 'file'; path: string }
  | { type: 'base64'; data: string };

function isGitUrl(input: string): boolean {
  // `.git` suffix is unambiguous regardless of host.
  if (/^https?:\/\/.+\.git$/.test(input)) {
    return true;
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return false;
  }
  if (RAW_HOSTS.includes(url.hostname)) {
    return false;
  }
  // `<host>/<owner>/<repo>/raw/...` is a raw file URL even though it lives on
  // a git host. `/blob/...` is similar (it points at the rendered file view,
  // not a clone target). GitLab spells both with a `/-/` and allows subgroups.
  if (
    /^\/[^/]+\/[^/]+\/(raw|blob)\//.test(url.pathname) ||
    /\/-\/(raw|blob)\//.test(url.pathname)
  ) {
    return false;
  }
  return GIT_HOSTS.includes(url.hostname);
}

export function describeSource(source: InstallSource): string {
  switch (source.type) {
    case 'git':
    case 'url':
      return source.url;
    case 'file':
      return source.path;
    case 'base64':
      return '<inline base64>';
  }
}

export function detectSource(input: string): InstallSource {
  // A leading '-' would be parsed as an option by `git clone` (option injection).
  if (input.startsWith('-')) {
    throw new Error(
      `Invalid profile source '${input}': must not start with '-'`,
    );
  }
  if (isGitUrl(input)) {
    return { type: 'git', url: input };
  }
  if (/^https?:\/\//.test(input)) {
    return { type: 'url', url: input };
  }
  if (
    input.startsWith('/') ||
    input.startsWith('./') ||
    input.startsWith('../') ||
    input.startsWith('~/') ||
    input === '~'
  ) {
    return { path: input.replace(/^~(?=\/|$)/, homedir()), type: 'file' };
  }
  // Detect SSH, git-protocol, and scp-style URLs before treating as base64.
  // scp-style: user@host:path (no slashes before the colon) — same pattern
  // accepted by gitRepoSchema in config/schema.ts.
  if (/^(git@|git:\/\/|ssh:\/\/)/.test(input)) {
    return { type: 'git', url: input };
  }
  if (/^[a-zA-Z0-9_.-]+@[a-zA-Z0-9.-]+:/.test(input)) {
    return { type: 'git', url: input };
  }
  // Base64 has no '.', so a name like `profile.yml` can only be a path; a
  // slash-only name (`profiles/work`) is a path when it exists.
  if (input.includes('.') || existsSync(input)) {
    return { path: input, type: 'file' };
  }
  return { data: input, type: 'base64' };
}

export async function fetchProfileYaml(source: InstallSource): Promise<string> {
  switch (source.type) {
    case 'git': {
      const tmpBase = mkdtempSync(join(tmpdir(), 'ccpod-install-'));
      const tmpDir = join(tmpBase, 'repo');
      try {
        await createGit().clone(source.url, tmpDir, ['--depth', '1']);
        const profilePath = join(tmpDir, 'profile.yml');
        if (!existsSync(profilePath)) {
          throw new Error(`No profile.yml found at root of ${source.url}`);
        }
        return readFileSync(profilePath, 'utf8');
      } finally {
        rmSync(tmpBase, { force: true, recursive: true });
      }
    }
    case 'url': {
      const res = await fetchWithTimeout(source.url);
      if (!res.ok) {
        throw new Error(`Failed to fetch ${source.url}: HTTP ${res.status}`);
      }
      return res.text;
    }
    case 'file': {
      if (!existsSync(source.path)) {
        throw new Error(`File not found: ${source.path}`);
      }
      return readFileSync(source.path, 'utf8');
    }
    case 'base64': {
      return Buffer.from(source.data, 'base64').toString('utf8');
    }
  }
}
