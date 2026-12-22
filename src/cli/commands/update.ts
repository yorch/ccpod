import chalk from 'chalk';
import { defineCommand } from 'citty';
import { GITHUB_BASE_URL } from '../../constants.ts';
import { isNewer } from '../../update/checker.ts';
import {
  downloadAndReplace,
  fetchLatestRelease,
  getAssetName,
  isCompiledBinary,
} from '../../update/updater.ts';
import { VERSION } from '../../version.ts';
import { exitWithError } from '../errors.ts';

export default defineCommand({
  meta: {
    description: 'Update ccpod to the latest release',
    name: 'update',
  },
  async run() {
    if (!isCompiledBinary()) {
      exitWithError(
        new Error(
          `ccpod is not running as a compiled binary (process.execPath is ${process.execPath}); refusing to overwrite it. Update your checkout instead, or install a release binary.`,
        ),
      );
    }
    const assetName = getAssetName();
    if (!assetName) {
      exitWithError(
        new Error(
          `Unsupported platform (${process.platform}/${process.arch}). Download manually from ${GITHUB_BASE_URL}/releases`,
        ),
      );
    }

    console.log(chalk.dim(`Current version: ${VERSION}`));
    process.stdout.write(chalk.dim('Checking for latest release...'));

    const latest = await fetchLatestRelease();
    process.stdout.write('\r\x1b[K');

    if (!latest) {
      exitWithError(new Error(`No release asset found for ${assetName}`));
    }

    if (!isNewer(latest.version, VERSION)) {
      console.log(chalk.green(`✓ Already up to date (${VERSION})`));
      return;
    }

    console.log(`New version available: ${chalk.bold(latest.version)}`);
    process.stdout.write(chalk.dim(`Downloading ${latest.version}...`));

    try {
      await downloadAndReplace(latest, process.execPath);
    } catch (err) {
      process.stdout.write('\r\x1b[K');
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        exitWithError(
          new Error(
            `Permission denied. Try: ${chalk.bold('sudo ccpod update')}`,
          ),
        );
      }
      throw err;
    }

    process.stdout.write('\r\x1b[K');
    console.log(chalk.green(`✓ Updated to ${latest.version}`));
    console.log(chalk.dim(`  ${process.execPath}`));
  },
});
