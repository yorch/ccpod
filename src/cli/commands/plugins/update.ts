import chalk from 'chalk';
import { defineCommand } from 'citty';
import { findProjectRoot, loadProfileConfig } from '../../../config/loader.ts';
import {
  isVolumeInUse,
  listPluginsVolumes,
  type PluginsVolume,
  projectVolumeName,
} from '../../../plugins/profile-volumes.ts';
import { installedPlugins, updatePlugins } from '../../../plugins/update.ts';
import { removeVolume, volumeExists } from '../../../plugins/volume.ts';
import { getProfileDir } from '../../../profile/manager.ts';
import { rejectExtraPositionals } from '../../args.ts';
import { exitWithError, formatCliError } from '../../errors.ts';
import { resolveProfileName } from '../../profile-arg.ts';
import { resolveImage } from '../_setup.ts';

type Target = Pick<PluginsVolume, 'name' | 'projectPath'>;

export default defineCommand({
  args: {
    all: {
      default: false,
      description:
        'Update (or with --reset, remove) the plugins of every project',
      type: 'boolean',
    },
    profile: { description: 'Profile name', type: 'string' },
    reset: {
      default: false,
      description: 'Remove the volume instead; the next run reinstalls',
      type: 'boolean',
    },
  },
  meta: {
    description: 'Update the plugins installed for a project',
    name: 'update',
  },
  async run({ args }) {
    rejectExtraPositionals(args);
    const profileName = resolveProfileName(args.profile);
    const profile = loadProfileConfig(getProfileDir(profileName));
    const projectDir = findProjectRoot(process.cwd());

    let targets: Target[];
    if (args.all) {
      // Updating a volume that no session uses would be wasted; removing it is
      // the point of a reset.
      targets = (await listPluginsVolumes(profileName)).filter(
        (volume) => args.reset || isVolumeInUse(volume, profile),
      );
    } else {
      const name = projectVolumeName(profileName, profile, projectDir);
      targets = (await volumeExists(name)) ? [{ name }] : [];
    }
    if (targets.length === 0) {
      console.log(
        args.all || profile.pluginIsolation === 'per-profile'
          ? `No plugins volume found for '${profileName}'.`
          : `No plugins volume found for '${profileName}' in ${projectDir}. Use --all for every project.`,
      );
      return;
    }

    if (args.reset) {
      const errors: string[] = [];
      for (const { name, projectPath } of targets) {
        process.stdout.write(
          `Removing ${chalk.cyan(name)}${projectPath ? ` (${projectPath})` : ''}... `,
        );
        try {
          await removeVolume(name);
          console.log(chalk.green('done'));
        } catch (err) {
          console.log(chalk.red('failed'));
          errors.push(formatCliError(err));
        }
      }
      if (errors.length > 0) {
        exitWithError(new Error(errors.join('\n')));
      }
      console.log(
        chalk.dim("Plugins will be reinstalled on next 'ccpod run'."),
      );
      return;
    }

    let failed = false;
    let updated = false;
    try {
      const image = await resolveImage(
        {
          dockerfile: profile.image.dockerfile,
          image: profile.image.dockerfile ? 'build' : profile.image.use,
        },
        profileName,
        false,
      );
      for (const { name, projectPath } of targets) {
        if (projectPath) {
          console.log(chalk.bold(`\n${projectPath}`));
        }
        try {
          const plugins = await installedPlugins(name, image);
          if (plugins.length === 0) {
            console.log(`No plugins installed for '${profileName}'.`);
            continue;
          }
          updated = true;
          if ((await updatePlugins(name, image, profile, plugins)) !== 0) {
            failed = true;
          }
        } catch (err) {
          // Container code can break its own volume, but not the update of the
          // others.
          console.error(formatCliError(err));
          failed = true;
        }
      }
    } catch (err) {
      exitWithError(err);
    }
    if (failed) {
      exitWithError(
        new Error('Some plugins could not be updated (see above).'),
      );
    }
    if (updated) {
      console.log(
        chalk.dim('Restart running sessions to use the new versions.'),
      );
    }
  },
});
