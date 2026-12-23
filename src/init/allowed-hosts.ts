import { usesAuthProxy } from '../auth/resolver.ts';
import type { ProfileConfigInput } from '../config/schema.ts';

/**
 * What a new filtered profile allows, by the comment written above it. Exact
 * names, so that the list also works with `filter: address`. Hosts where anyone
 * can store data are left out unless the tools are useless without them.
 */
const GROUPS: Record<string, string[]> = {
  'Claude Code: updates, plugin downloads, documentation': [
    'downloads.claude.ai',
    'code.claude.com',
  ],
  'GitHub: clones over HTTPS, API, source and release downloads, LFS': [
    'github.com',
    'api.github.com',
    'codeload.github.com',
    'raw.githubusercontent.com',
    'objects.githubusercontent.com',
    'release-assets.githubusercontent.com',
    'github-cloud.githubusercontent.com',
  ],
  GitLab: ['gitlab.com'],
  'Go. Large modules and toolchains also need storage.googleapis.com, which\n# is not listed because anyone can store data there':
    ['proxy.golang.org', 'sum.golang.org'],
  'npm, bun, pnpm, yarn; headers for native modules': [
    'registry.npmjs.org',
    'registry.yarnpkg.com',
    'repo.yarnpkg.com',
    'nodejs.org',
  ],
  'Python: pip, uv': [
    'pypi.org',
    'files.pythonhosted.org',
    'releases.astral.sh',
  ],
  'Rust: cargo, rustup': [
    'index.crates.io',
    'static.crates.io',
    'static.rust-lang.org',
  ],
};

const PROXY_AUTH_GROUP = 'Claude Code: the check it makes before a WebFetch';
// The other auth types always get this host (ANTHROPIC_HOSTS in builder.ts).
const PROXY_AUTH_HOST = 'api.anthropic.com';

export function defaultAllowedHosts(
  auth: ProfileConfigInput['auth'],
): string[] {
  return [
    ...(usesAuthProxy(auth) ? [PROXY_AUTH_HOST] : []),
    ...Object.values(GROUPS).flat(),
  ];
}

/** The comment for a host of the default list. */
export function allowedHostGroup(host: string): string | undefined {
  return host === PROXY_AUTH_HOST
    ? PROXY_AUTH_GROUP
    : Object.keys(GROUPS).find((group) => GROUPS[group]?.includes(host));
}
