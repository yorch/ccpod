import chalk from 'chalk';
import { defineCommand } from 'citty';
import {
  getConfigSourceDir,
  loadProfileConfig,
} from '../../../config/loader.ts';
import { describeShared, withSharedConfig } from '../../../config/shared.ts';
import { syncGitConfig } from '../../../profile/git-sync.ts';
import { getProfileDir, profileExists } from '../../../profile/manager.ts';
import { exitWithError, profileNotFound } from '../../errors.ts';
import { validateProfileArg } from '../../validate.ts';

export default defineCommand({
  args: {
    name: {
      description: 'Profile name',
      required: true,
      type: 'positional',
    },
  },
  meta: {
    description: "Force-sync a profile's config source",
    name: 'update',
  },
  async run({ args }) {
    if (!args.name) {
      exitWithError(new Error('Profile name required.'));
    }
    validateProfileArg(args.name);

    if (!profileExists(args.name)) {
      exitWithError(profileNotFound(args.name));
    }

    const profileDir = getProfileDir(args.name);
    const profile = loadProfileConfig(profileDir);

    if (profile.config.source === 'git') {
      const repo = profile.config.repo;
      if (!repo) {
        exitWithError(new Error('Profile has source=git but no repo URL.'));
      }
      console.log(chalk.dim(`Syncing ${repo}...`));
      // Force sync by using "always" strategy regardless of lock
      try {
        await syncGitConfig(
          profileDir,
          repo,
          profile.config.ref ?? 'main',
          'always',
          { strict: true },
        );
        console.log(chalk.green(`✓ '${args.name}' config synced.`));
        const { shared } = withSharedConfig(profile, profileDir);
        if (shared) {
          console.log(
            chalk.dim(
              `Shared config (${shared.path}) adds: ${describeShared(shared)}`,
            ),
          );
        }
      } catch (err) {
        exitWithError(err);
      }
    } else {
      // Local source — just verify the path exists
      const { existsSync } = await import('node:fs');
      const path = getConfigSourceDir(profile, profileDir);
      if (existsSync(path)) {
        console.log(
          chalk.green(`✓ '${args.name}' local config path exists: ${path}`),
        );
      } else {
        console.log(chalk.yellow(`⚠ Config path not found: ${path}`));
      }
    }
  },
});
