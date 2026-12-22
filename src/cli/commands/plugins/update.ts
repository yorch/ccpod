import chalk from 'chalk';
import { defineCommand } from 'citty';
import { loadProfileConfig } from '../../../config/loader.ts';
import { installedPlugins, updatePlugins } from '../../../plugins/update.ts';
import {
  pluginsVolumeName,
  removeVolume,
  volumeExists,
} from '../../../plugins/volume.ts';
import { getProfileDir } from '../../../profile/manager.ts';
import { rejectExtraPositionals } from '../../args.ts';
import { exitWithError } from '../../errors.ts';
import { resolveProfileName } from '../../profile-arg.ts';
import { resolveImage } from '../_setup.ts';

export default defineCommand({
  args: {
    profile: { description: 'Profile name', type: 'string' },
    reset: {
      default: false,
      description: 'Remove the volume instead; the next run reinstalls',
      type: 'boolean',
    },
  },
  meta: {
    description: 'Update the plugins installed for a profile',
    name: 'update',
  },
  async run({ args }) {
    rejectExtraPositionals(args);
    const profileName = resolveProfileName(args.profile);

    const volName = pluginsVolumeName(profileName);

    const exists = await volumeExists(volName);
    if (!exists) {
      console.log(`No plugins volume found for '${profileName}'.`);
      return;
    }

    if (args.reset) {
      process.stdout.write(`Removing ${chalk.cyan(volName)}... `);
      await removeVolume(volName);
      console.log(chalk.green('done'));
      console.log(
        chalk.dim("Plugins will be reinstalled on next 'ccpod run'."),
      );
      return;
    }

    let exitCode: number;
    try {
      const profile = loadProfileConfig(getProfileDir(profileName));
      const image = await resolveImage(
        {
          dockerfile: profile.image.dockerfile,
          image: profile.image.dockerfile ? 'build' : profile.image.use,
        },
        profileName,
        false,
      );
      const plugins = await installedPlugins(volName, image);
      if (plugins.length === 0) {
        console.log(`No plugins installed for '${profileName}'.`);
        return;
      }
      exitCode = await updatePlugins(volName, image, profile, plugins);
    } catch (err) {
      exitWithError(err);
    }
    if (exitCode !== 0) {
      exitWithError(
        new Error('Some plugins could not be updated (see above).'),
      );
    }
    console.log(chalk.dim('Restart running sessions to use the new versions.'));
  },
});
