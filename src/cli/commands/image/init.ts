import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { defineCommand } from 'citty';
import {
  downloadOfficialDockerfile,
  OFFICIAL_DOCKERFILE_URL,
  OFFICIAL_ENTRYPOINT_URL,
} from '../../../image/downloader.ts';
import {
  getProfileDir,
  updateProfileDockerfile,
} from '../../../profile/manager.ts';
import { fetchWithTimeout } from '../../../util/fetch.ts';
import { rejectExtraPositionals } from '../../args.ts';
import { exitWithError } from '../../errors.ts';
import { resolveProfileName } from '../../profile-arg.ts';

export default defineCommand({
  args: {
    force: {
      default: false,
      description: 'Overwrite existing Dockerfile',
      type: 'boolean',
    },
    from: {
      description: `URL to download Dockerfile from (default: official ccpod Dockerfile)`,
      type: 'string',
    },
    profile: { description: 'Profile name', type: 'string' },
  },
  meta: {
    description:
      'Download a Dockerfile into the profile directory for local customization',
    name: 'init',
  },
  async run({ args }) {
    rejectExtraPositionals(args);
    const profileName = resolveProfileName(args.profile);

    const profileDir = getProfileDir(profileName);
    const destPath = join(profileDir, 'Dockerfile');

    if (existsSync(destPath) && !args.force) {
      exitWithError(
        new Error(
          `Dockerfile already exists at ${destPath}. Use --force to overwrite.`,
        ),
      );
    }

    const url = args.from ?? OFFICIAL_DOCKERFILE_URL;

    const protocol = URL.parse(url)?.protocol;
    if (!protocol) {
      exitWithError(new Error(`Invalid URL: ${url}`));
    }
    if (protocol !== 'https:' && protocol !== 'http:') {
      exitWithError(
        new Error(
          `Invalid URL scheme '${protocol}'. Only http/https are allowed.`,
        ),
      );
    }

    if (args.from) {
      // Custom URL: only fetch the Dockerfile
      console.log(chalk.dim(`Downloading Dockerfile from ${url}...`));
      const res = await fetchWithTimeout(url);
      if (!res.ok) {
        exitWithError(
          new Error(`Failed to download Dockerfile: HTTP ${res.status}`),
        );
      }
      writeFileSync(destPath, res.text, { mode: 0o644 });
    } else {
      // Official: use shared downloader (fetches Dockerfile + entrypoint.sh)
      console.log(chalk.dim(`Downloading Dockerfile from ${url}...`));
      console.log(
        chalk.dim(
          `Downloading entrypoint.sh from ${OFFICIAL_ENTRYPOINT_URL}...`,
        ),
      );
      await downloadOfficialDockerfile(profileDir);
    }

    updateProfileDockerfile(profileName, '{{profile_dir}}/Dockerfile');

    console.log(chalk.green(`✓ Dockerfile saved to ${destPath}`));
    if (!args.from) {
      console.log(
        chalk.green(
          `✓ entrypoint.sh saved to ${join(profileDir, 'entrypoint.sh')}`,
        ),
      );
    }
    console.log(
      chalk.green(`✓ Profile '${profileName}' image.dockerfile updated`),
    );
    console.log(
      chalk.dim(`\nEdit ${destPath}, then run: ccpod image build --apply`),
    );
  },
});
