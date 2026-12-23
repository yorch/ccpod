import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { defineCommand } from 'citty';
import { stringify as yamlStringify } from 'yaml';
import {
  authName,
  DEFAULT_TOKEN_ENV,
  explainProjectEnvEntry,
  outranksProfileAuth,
} from '../../../auth/resolver.ts';
import { planClaudeMd } from '../../../config/claude-md.ts';
import {
  explainConfig,
  redactLiteral,
  redactServiceEnv,
} from '../../../config/explain.ts';
import {
  findProjectRoot,
  getConfigSourceDir,
  loadProfileConfig,
  loadProjectConfig,
} from '../../../config/loader.ts';
import { mergeConfigs } from '../../../config/merger.ts';
import { withSharedConfig } from '../../../config/shared.ts';
import {
  getProfileDir,
  resolveProfileDockerfile,
} from '../../../profile/manager.ts';
import type { ResolvedConfig } from '../../../types/index.ts';
import { rejectExtraPositionals } from '../../args.ts';
import { exitWithError } from '../../errors.ts';
import { resolveProfileName } from '../../profile-arg.ts';

export default defineCommand({
  args: {
    explain: {
      default: false,
      description: 'Include effective sources and ignored project inputs',
      type: 'boolean',
    },
    json: { default: false, description: 'Output as JSON', type: 'boolean' },
    profile: { description: 'Override profile name', type: 'string' },
  },
  meta: {
    description: 'Show effective merged config for the current directory',
    name: 'show',
  },
  run({ args }) {
    rejectExtraPositionals(args);
    const cwd = findProjectRoot(process.cwd());
    const projectConfig = loadProjectConfig(cwd);
    const profileName = resolveProfileName(args.profile, cwd);

    const profileDir = getProfileDir(profileName);
    const localProfile = loadProfileConfig(profileDir);
    if (!existsSync(getConfigSourceDir(localProfile, profileDir))) {
      console.warn(
        `Warning: the profile's config source is not there${localProfile.config.source === 'git' ? ` yet; run 'ccpod profile update ${profileName}' to fetch it` : ''}. What it adds is missing below.`,
      );
    }
    const { profile, shared } = withSharedConfig(localProfile, profileDir);
    const merged = mergeConfigs(profile, projectConfig);

    // Display env forwarding keys (values are resolved at run time from the
    // host env). Mirrors resolveEnvForwarding: isolation drops project env, and
    // a project's bare host-var names only forward when the profile allows them.
    const envDisplay: Record<string, string> = {};
    const addEnv = (entry: string, fromProject: boolean) => {
      const eqIdx = entry.indexOf('=');
      const key = (eqIdx === -1 ? entry : entry.slice(0, eqIdx)).trim();
      if (fromProject) {
        const decision = explainProjectEnvEntry(
          entry,
          profile.allowProjectEnvForward,
        );
        if (!decision.eligible) {
          if (decision.disposition === 'rejected') {
            // Preserve legacy plain output, but --explain reports the shared
            // runtime-blocking error below instead of presenting success.
            if (!args.explain && envDisplay[key] === undefined) {
              envDisplay[key] = redactLiteral(entry.slice(eqIdx + 1));
            }
          } else if (envDisplay[key] === undefined) {
            envDisplay[key] = `<ignored: ${decision.reason}>`;
          }
          return;
        }
      }
      if (profile.auth.viaProxy) {
        if (key === 'ANTHROPIC_BASE_URL') {
          envDisplay[key] = '<used by the auth proxy on the host>';
          return;
        }
        if (key === 'ANTHROPIC_API_KEY' || entry === profile.auth.keyEnv) {
          envDisplay[key] =
            '<ignored: auth.viaProxy keeps the key on the host>';
          return;
        }
      }
      if (outranksProfileAuth(profile.auth, key)) {
        envDisplay[key] =
          `<ignored: Claude would prefer it to the ${authName(profile.auth)}>`;
        return;
      }
      if (eqIdx !== -1) {
        envDisplay[key] = redactLiteral(entry.slice(eqIdx + 1));
      } else {
        envDisplay[key] = '<forwarded from host env>';
      }
    };
    for (const entry of profile.env) {
      addEnv(entry, false);
    }
    for (const entry of profile.isolation ? [] : (projectConfig?.env ?? [])) {
      addEnv(entry, true);
    }

    const display = {
      allowProject: {
        claudeArgs: profile.allowProjectClaudeArgs,
        envForward: profile.allowProjectEnvForward,
        hostMounts: profile.allowProjectHostMounts,
        init: profile.allowProjectInit,
        services: profile.allowProjectServices,
      },
      auth: shownAuth(merged.auth),
      autoDetectMcp: merged.autoDetectMcp,
      claudeArgs: merged.claudeArgs,
      env: envDisplay,
      git: {
        identity: profile.git.identity,
        worktree: profile.git.worktree ?? !profile.isolation,
      },
      image:
        merged.image === 'build'
          ? `build (${resolveProfileDockerfile(merged.dockerfile ?? 'Dockerfile', profileName)})`
          : merged.image,
      init: merged.init,
      isolation: profile.isolation,
      network: merged.network,
      permissions: profile.permissions ?? null,
      pluginIsolation: merged.pluginIsolation,
      plugins: merged.plugins,
      ports: merged.ports,
      profile: merged.profileName,
      resources: merged.resources,
      security: merged.security,
      services: redactServiceEnv(merged.services),
      ssh: merged.ssh,
      state: merged.state,
      stateIsolation: merged.stateIsolation,
    };

    const explanation = args.explain
      ? explainConfig(profile, projectConfig, shared)
      : undefined;
    if (explanation?.errors.length) {
      const details = explanation.errors
        .map(
          (error) =>
            `  ${error.path.replace(/[^\x20-\x7e]/g, '?')}: ${error.reason} (runtime setup rejects this entry)`,
        )
        .join('\n');
      exitWithError(
        new Error(
          `Project config contains runtime-rejected entries:\n${details}`,
        ),
      );
    }

    if (args.json) {
      console.log(
        JSON.stringify(
          explanation ? { ...display, explain: explanation } : display,
          null,
          2,
        ),
      );
      return;
    }
    if (args.explain) {
      console.log(chalk.bold(`\nMerged config — profile '${profileName}'\n`));
      console.log(yamlStringify({ ...display, explain: explanation }));
      return;
    }

    console.log(chalk.bold(`\nMerged config — profile '${profileName}'\n`));
    console.log(yamlStringify(display));

    // Show CLAUDE.md preview
    const configSourceDir = getConfigSourceDir(profile, profileDir);

    const profileMd = readIfExists(join(configSourceDir, 'CLAUDE.md'));
    const claudeMd = planClaudeMd({
      claudeArgs: merged.claudeArgs,
      isolation: profile.isolation,
      mode: projectConfig?.config?.claudeMd,
      profileMd,
      projectDir: cwd,
    });

    if (profileMd || claudeMd.project) {
      const { userLevel } = claudeMd;
      console.log(
        chalk.bold('CLAUDE.md') +
          chalk.dim(
            ` (${claudeMd.mode} mode, ${userLevel.length} chars at user level)`,
          ),
      );
      if (claudeMd.project) {
        console.log(
          chalk.dim(
            claudeMd.project.native
              ? `Project: ${join(cwd, 'CLAUDE.md')} (Claude reads it itself)`
              : `Project: ${join(cwd, 'CLAUDE.md')} is an absolute symlink, which does not exist in the container; its content is included below`,
          ),
        );
      }
      if (userLevel) {
        const lines = userLevel.split('\n');
        console.log(chalk.dim(lines.slice(0, 8).join('\n')));
        if (lines.length > 8) {
          console.log(chalk.dim('...'));
        }
      }
      console.log();
    }
  },
});

function readIfExists(path: string): string | null {
  return existsSync(path) ? readFileSync(path, 'utf8') : null;
}

// keyEnv has a schema default, which means nothing for the other types.
function shownAuth(auth: ResolvedConfig['auth']): ResolvedConfig['auth'] {
  return auth.type === 'oauth-token'
    ? {
        tokenEnv: auth.tokenEnv ?? DEFAULT_TOKEN_ENV,
        ...(auth.tokenFile ? { tokenFile: auth.tokenFile } : {}),
        type: auth.type,
      }
    : auth;
}
