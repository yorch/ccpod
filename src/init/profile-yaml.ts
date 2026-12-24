import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  type ProfileConfigInput,
  profileConfigSchema,
} from '../config/schema.ts';
import { OFFICIAL_IMAGE } from '../constants.ts';
import { allowedHostGroup } from './allowed-hosts.ts';

export function yamlQuote(val: string): string {
  // JSON string scalars are valid YAML double-quoted scalars and correctly
  // preserve newlines, control characters, quotes, backslashes and indicators.
  return JSON.stringify(val);
}

export function writeValidatedProfile(
  profileDir: string,
  profile: ProfileConfigInput,
  configDir?: string,
): string {
  const yaml = buildAnnotatedProfileYaml(profile);
  profileConfigSchema.parse(parse(yaml));
  mkdirSync(profileDir, { recursive: true });
  if (configDir) {
    mkdirSync(configDir, { recursive: true });
  }
  writeFileSync(join(profileDir, 'profile.yml'), yaml, 'utf8');
  return yaml;
}

function allowList(hosts: string[]): string[] {
  if (hosts.length === 0) {
    return ['  allow: []'];
  }
  const lines = ['  allow:'];
  let previous: string | undefined;
  for (const host of hosts) {
    const group = allowedHostGroup(host);
    if (group && group !== previous) {
      lines.push(...`# ${group}`.split('\n').map((line) => `    ${line}`));
    }
    previous = group;
    lines.push(`    - ${yamlQuote(host)}`);
  }
  return lines;
}

export function buildAnnotatedProfileYaml(profile: ProfileConfigInput): string {
  const s: string[] = [];

  s.push(
    '# Profile identifier — used in container/volume names and credential paths.',
  );
  s.push(`name: ${yamlQuote(profile.name)}`);
  s.push('');

  s.push(
    '# Optional human-readable description shown in `ccpod profile list`.',
  );
  s.push(
    `description: ${profile.description ? yamlQuote(profile.description) : '""'}`,
  );
  s.push('');

  s.push('# Authentication with the Anthropic API.');
  s.push(
    '# type: api-key (env var or file on disk) | oauth (browser login via claude) | oauth-token (long-lived token from `claude setup-token`) | proxy (share host OAuth session)',
  );
  if (profile.auth?.type === 'api-key') {
    if (profile.auth.keyFile) {
      s.push('# keyFile: path to a plaintext file containing the API key');
    } else {
      s.push('# keyEnv: name of the host env var that holds the API key');
    }
  }
  s.push('auth:');
  s.push(`  type: ${profile.auth?.type ?? 'api-key'}`);
  if (profile.auth?.type === 'api-key') {
    if (profile.auth.keyFile) {
      s.push(`  keyFile: ${yamlQuote(profile.auth.keyFile)}`);
    } else {
      s.push(
        `  keyEnv: ${yamlQuote(profile.auth?.keyEnv ?? 'ANTHROPIC_API_KEY')}`,
      );
    }
    if (profile.auth.viaProxy) {
      s.push(
        '  # The key stays on the host; a local proxy adds it to requests.',
      );
      s.push('  viaProxy: true');
    }
  }
  if (profile.auth?.type === 'oauth-token') {
    if (profile.auth.tokenFile) {
      s.push(`  tokenFile: ${yamlQuote(profile.auth.tokenFile)}`);
    }
    if (profile.auth.tokenEnv || !profile.auth.tokenFile) {
      s.push(
        `  tokenEnv: ${yamlQuote(profile.auth.tokenEnv ?? 'CLAUDE_CODE_OAUTH_TOKEN')}`,
      );
    }
  }
  s.push('');

  s.push(
    '# Extra CLI flags passed to the claude command on every run (profile-level baseline).',
  );
  s.push('# Example: ["--verbose", "--model", "claude-opus-4-5"]');
  s.push(
    `claudeArgs: ${profile.claudeArgs?.length ? JSON.stringify(profile.claudeArgs) : '[]'}`,
  );
  s.push('');

  s.push(
    '# Source for Claude config files (CLAUDE.md, settings.json, skills, extensions).',
  );
  s.push('# source: local — read from a directory on disk');
  s.push(
    '# source: git   — clone/pull from a git repo; supports ref and sync strategy',
  );
  s.push('# sync: always | daily | pin — how often to pull updates (git only)');
  s.push('config:');
  s.push(`  source: ${profile.config?.source}`);
  if (profile.config?.path) {
    s.push(`  path: ${yamlQuote(profile.config.path)}`);
  }
  if (profile.config?.repo) {
    s.push(`  repo: ${yamlQuote(profile.config.repo)}`);
  }
  if (profile.config?.ref) {
    s.push(`  ref: ${yamlQuote(profile.config.ref)}`);
  }
  if (profile.config?.sync) {
    s.push(`  sync: ${profile.config.sync}`);
  }
  s.push('');

  s.push('# Extra environment variables passed into the container.');
  s.push('# Format: KEY=VALUE (explicit) or KEY (inherit value from host).');
  s.push(`env: []`);
  s.push('');

  s.push('# Docker image used to run Claude Code.');
  s.push('# use: image reference (registry/repo:tag)');
  s.push(
    '# dockerfile: path to a local Dockerfile to build instead of pulling.',
  );
  s.push('image:');
  s.push(`  use: ${yamlQuote(profile.image?.use ?? OFFICIAL_IMAGE)}`);
  if (profile.image?.dockerfile) {
    s.push(`  dockerfile: ${yamlQuote(profile.image.dockerfile)}`);
  }
  s.push('');

  s.push(
    '# Shell commands run inside the container as the node user in /workspace',
  );
  s.push('# after config is seeded and before Claude starts. Exit on error.');
  s.push(
    '# Example: ["npm install", "git config --global user.email dev@example.com"]',
  );
  s.push(`init: ${profile.init?.length ? JSON.stringify(profile.init) : '[]'}`);
  s.push('');

  s.push('# Network policy applied to the container.');
  s.push('# policy: full — unrestricted outbound access');
  s.push(
    "# policy: restricted — only the hosts in 'allow' (plus what Claude itself needs)",
  );
  s.push(
    '# filter: address (default) | hostname — hostname sends all traffic through a filtering',
  );
  s.push(
    '#   proxy and closes DNS as a way out; HTTP(S) only (needs policy: restricted)',
  );
  s.push(
    '# allow: with filter: hostname also "*.example.com" and "example.com:8443".',
  );
  s.push('#   See what was refused: ccpod exec -- cat /run/ccpod/egress.log');
  s.push('network:');
  s.push(`  policy: ${profile.network?.policy ?? 'full'}`);
  s.push(`  filter: ${profile.network?.filter ?? 'address'}`);
  s.push(...allowList(profile.network?.allow ?? []));
  s.push('');

  s.push(
    '# Claude Code plugins to install on first run (delta-installed; no reinstall if already present).',
  );
  s.push('# Example: ["mcp-server-brave-search", "mcp-server-filesystem"]');
  s.push(`plugins: []`);
  s.push(
    '# per-project: each project has its own installed plugins. per-profile: all projects',
  );
  s.push(
    '# share them, so code in one project can alter a plugin that runs in the next.',
  );
  s.push(`pluginIsolation: ${profile.pluginIsolation ?? 'per-project'}`);
  s.push('');

  s.push('# Port mappings and MCP server discovery.');
  s.push('# autoDetectMcp: automatically expose ports declared in .mcp.json');
  s.push('# list: additional host:container port pairs, e.g. "8080:8080"');
  s.push('ports:');
  s.push(`  autoDetectMcp: ${profile.ports?.autoDetectMcp ?? true}`);
  s.push(`  list: []`);
  s.push('');

  s.push(
    '# Sidecar containers started alongside Claude Code (databases, proxies, etc.).',
  );
  s.push(
    '# Each key is a service name. Fields: image (required), ports, volumes, env.',
  );
  s.push('services: {}');
  s.push('');

  s.push('# SSH configuration.');
  s.push(
    '# agentForward: forward the host SSH agent socket into the container.',
  );
  s.push(
    '#   network.filter: hostname blocks SSH; use git over HTTPS with it.',
  );
  s.push('# mountSshDir: bind-mount ~/.ssh (read-only) for direct key access');
  s.push('ssh:');
  s.push(`  agentForward: ${profile.ssh?.agentForward ?? true}`);
  s.push(`  mountSshDir: ${profile.ssh?.mountSshDir ?? false}`);
  s.push('');

  s.push('# Git in the container.');
  s.push(
    "# identity: use the host's global user.name and user.email for commits",
  );
  s.push(
    '# worktree: mount the repository when the project is a git worktree or submodule',
  );
  s.push('#           (default: true, or false with isolation: true)');
  s.push('git:');
  s.push(`  identity: ${profile.git?.identity ?? true}`);
  if (profile.git?.worktree !== undefined) {
    s.push(`  worktree: ${profile.git.worktree}`);
  }
  s.push('');

  s.push(
    '# Limits for the container. pids counts processes and threads; it is 4096 unless you',
  );
  s.push(
    '# set another number or unlimited. The others have no limit unless set.',
  );
  s.push('# resources:');
  s.push('#   memory: 8g');
  s.push('#   cpus: 4');
  s.push('#   pids: 4096');
  s.push('');

  s.push(
    "# minimal: nothing in the container can become root. docker: Docker's defaults, for",
  );
  s.push(
    '# images and init commands that need sudo; it helps them only with network.policy: full.',
  );
  s.push('security:');
  s.push(`  privileges: ${profile.security?.privileges ?? 'minimal'}`);
  s.push('');

  s.push('# Session state persistence across container restarts.');
  s.push(
    '# ephemeral:  conversation history and todos lost when container is removed',
  );
  s.push(
    '# persistent: stored on the host in ~/.ccpod/state; survives container removal',
  );
  s.push(`state: ${profile.state ?? 'ephemeral'}`);
  s.push(
    '# per-project: each project keeps its own history. per-profile: all projects share one.',
  );
  s.push(`stateIsolation: ${profile.stateIsolation ?? 'per-project'}`);
  s.push('');

  s.push(
    '# When true, project .ccpod.yml, CLAUDE.md, and .claude/settings.json are ignored.',
  );
  s.push(
    '# The profile config is used as-is, regardless of the project being run.',
  );
  s.push(`isolation: ${profile.isolation ?? false}`);
  s.push('');

  s.push(
    '# Injects a Claude Code permissions preset as the lowest-priority layer.',
  );
  s.push('# Profile and project settings.json always override the preset.');
  s.push(
    '# conservative: allow Edit, Write (file edits skip prompts; Bash still prompts)',
  );
  s.push(
    '# moderate:     allow Bash, Edit, Write (no prompts for typical dev work)',
  );
  s.push(
    '# permissive:   bypassPermissions mode — skips all prompts (Docker is the trust boundary)',
  );
  if (profile.permissions) {
    s.push(`permissions: ${profile.permissions}`);
  } else {
    s.push('# permissions: moderate');
  }
  s.push('');

  return s.join('\n');
}
