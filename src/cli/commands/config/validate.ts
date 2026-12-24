import { existsSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { defineCommand } from 'citty';
import { resolveEnvForwarding } from '../../../auth/resolver.ts';
import { explainConfig } from '../../../config/explain.ts';
import {
  findProjectConfig,
  findProjectRoot,
  getConfigSourceDir,
  resolveConfigPath,
} from '../../../config/loader.ts';
import { mergeConfigs } from '../../../config/merger.ts';
import { parseProfileFile, parseProjectFile } from '../../../config/parse.ts';
import { PROFILE_NAME_REGEX } from '../../../config/schema.ts';
import { readProfileSettings } from '../../../config/settings.ts';
import {
  applySharedConfig,
  describeShared,
  type SharedReport,
  sharedWarnings,
  unlistedServices,
} from '../../../config/shared.ts';
import { validateServiceDependencies } from '../../../container/sidecars.ts';
import { getProfileDir } from '../../../profile/manager.ts';
import type {
  ProfileConfig,
  ProjectConfig,
  ResolvedConfig,
} from '../../../types/index.ts';
import { printable } from '../../../util/printable.ts';
import { rejectExtraPositionals } from '../../args.ts';
import { formatCliError } from '../../errors.ts';
import { validateProfileArg } from '../../validate.ts';
import { assertViaProxyWorks } from '../../via-proxy.ts';

export default defineCommand({
  args: {
    profile: { description: 'Profile name to validate', type: 'string' },
  },
  meta: {
    description: 'Validate profile and project config files',
    name: 'validate',
  },
  run({ args }) {
    rejectExtraPositionals(args);
    const cwd = process.cwd();
    validateProfileArg(args.profile);
    let allOk = true;
    let projectConfigPath: string | null = null;
    let projectConfig: ProjectConfig | undefined;

    try {
      projectConfigPath = findProjectConfig(cwd);
      if (projectConfigPath) {
        const parsed = parseProjectFile(projectConfigPath);
        projectConfig = parsed.config;
        const ok = parsed.unknownKeys.length === 0;
        report(
          `.ccpod.yml (${projectConfigPath})`,
          ok,
          parsed.unknownKeys.join('; '),
        );
        allOk &&= ok;
      }
    } catch (error) {
      report(
        `.ccpod.yml${projectConfigPath ? ` (${projectConfigPath})` : ''}`,
        false,
        errorMessage(error),
      );
      allOk = false;
    }
    if (!projectConfigPath) {
      console.log(chalk.dim('  .ccpod.yml  — not found (optional)'));
    }

    // Use only schema-validated project data for profile selection; never touch a
    // path derived from an invalid or unvalidated project profile string.
    let profileName = args.profile ?? projectConfig?.profile ?? 'default';
    if (!PROFILE_NAME_REGEX.test(profileName)) {
      report(
        'project profile selection',
        false,
        'Invalid profile name; refusing profile path access.',
      );
      allOk = false;
      profileName = 'default';
    }
    console.log(
      chalk.bold(`\nValidating config for profile '${profileName}'\n`),
    );

    const profileDir = getProfileDir(profileName);
    const profilePath = join(profileDir, 'profile.yml');
    let profileConfig: ProfileConfig | undefined;
    try {
      if (!existsSync(profilePath)) {
        throw new Error('File not found');
      }
      const parsed = parseProfileFile(profilePath);
      profileConfig = parsed.config;
      const ok = parsed.unknownKeys.length === 0;
      report(`profile.yml (${profilePath})`, ok, parsed.unknownKeys.join('; '));
      allOk &&= ok;
    } catch (error) {
      report(`profile.yml (${profilePath})`, false, errorMessage(error));
      allOk = false;
    }

    if (profileConfig?.config.source === 'local' && profileConfig.config.path) {
      const sourcePath = resolveConfigPath(
        profileConfig.config.path,
        profileDir,
      );
      if (existsSync(sourcePath)) {
        console.log(
          `${chalk.green('  ✓')}  config source path (${sourcePath})`,
        );
      } else {
        report(
          `config source path (${sourcePath})`,
          false,
          'Directory not found',
        );
        allOk = false;
      }
    } else if (
      profileConfig?.config.source === 'git' &&
      profileConfig.config.repo
    ) {
      console.log(
        chalk.dim(
          `  git repo    — ${profileConfig.config.repo} (not fetched; run 'ccpod profile update ${profileName}' to sync)`,
        ),
      );
    }

    let shared: SharedReport | undefined;
    if (profileConfig) {
      try {
        const applied = applySharedConfig(profileConfig, profileDir);
        shared = applied.shared;
        profileConfig = applied.profile;
        if (shared) {
          const ok = shared.unknownKeys.length === 0;
          report(
            `shared config (${shared.path})`,
            ok,
            [`adds ${describeShared(shared)}`, ...sharedWarnings(shared)].join(
              '\n       ',
            ),
          );
          allOk &&= ok;
        }
      } catch (error) {
        report('shared config', false, errorMessage(error));
        allOk = false;
      }
    }

    // Schema checks alone miss errors that only surface when profile and project
    // are merged (bad port mappings, unknown dependsOn, ...). Run the same
    // merge `ccpod run` does so validate agrees with it.
    if (profileConfig) {
      try {
        const merged = mergeConfigs(profileConfig, projectConfig ?? null);
        validateServiceDependencies(
          merged.services,
          unlistedServices(profileConfig, projectConfig ?? null, shared),
        );
        const rejected = explainConfig(profileConfig, projectConfig ?? null);
        if (rejected.errors.length > 0) {
          throw new Error(
            rejected.errors.map((e) => `${e.path}: ${e.reason}`).join('; '),
          );
        }
        report('merged config (ports, service dependencies)', true);
        allOk =
          checkViaProxy(profileConfig, merged.services, profileDir, cwd) &&
          allOk;
      } catch (error) {
        report('merged config', false, formatCliError(error));
        allOk = false;
      }
    }

    console.log();
    if (allOk) {
      console.log(chalk.green('✓ All checks passed.'));
    } else {
      console.log(chalk.red('✗ Some checks failed.'));
      process.exitCode = 1;
    }
    console.log();
  },
});

function checkViaProxy(
  profile: ProfileConfig,
  services: ResolvedConfig['services'],
  profileDir: string,
  cwd: string,
): boolean {
  if (!profile.auth.viaProxy) {
    return true;
  }
  const label = 'auth.viaProxy (upstream, key file, settings.json)';
  try {
    const configSourceDir = getConfigSourceDir(profile, profileDir);
    assertViaProxyWorks(profile.auth, {
      configSourceDir,
      // The only variable it looks at, which a project cannot set.
      env: resolveEnvForwarding(
        profile.env.filter((e) => /^\s*ANTHROPIC_BASE_URL\s*(=|$)/.test(e)),
        [],
        [],
      ),
      projectDir: findProjectRoot(cwd),
      services,
      settings: readProfileSettings(profile, configSourceDir),
    });
    report(label, true);
    return true;
  } catch (error) {
    report(label, false, errorMessage(error));
    return false;
  }
}

function report(label: string, ok: boolean, detail?: string): void {
  console.log(`${ok ? chalk.green('  ✓') : chalk.red('  ✗')}  ${label}`);
  if (detail) {
    console.log(chalk.dim(`       ${printable(detail)}`));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
