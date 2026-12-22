import { confirm } from '@inquirer/prompts';
import chalk from 'chalk';
import { defineCommand } from 'citty';
import { isActiveState, listCcpodContainers } from '../../../container/list.ts';
import { listPluginsVolumes } from '../../../plugins/profile-volumes.ts';
import { removeVolume } from '../../../plugins/volume.ts';
import { deleteProfile, profileExists } from '../../../profile/manager.ts';
import {
  exitWithError,
  formatCliError,
  profileNotFound,
} from '../../errors.ts';
import { validateProfileArg } from '../../validate.ts';

export default defineCommand({
  args: {
    force: {
      alias: ['y', 'yes'],
      default: false,
      description: 'Skip confirmation prompt',
      type: 'boolean',
    },
    name: {
      description: 'Profile name',
      required: true,
      type: 'positional',
    },
  },
  meta: { description: 'Delete a profile', name: 'delete' },
  async run({ args }) {
    if (!args.name) {
      exitWithError(new Error('Profile name required.'));
    }
    validateProfileArg(args.name);

    if (!profileExists(args.name)) {
      exitWithError(profileNotFound(args.name));
    }

    // A container using this profile's credentials/state must not be left
    // running against directories we're about to delete. If docker is
    // unreachable we can't tell, so don't guess: ask the user to retry.
    let containers: Awaited<ReturnType<typeof listCcpodContainers>>;
    try {
      containers = await listCcpodContainers({
        all: true,
        profile: args.name,
      });
    } catch (err) {
      exitWithError(
        new Error(
          `Cannot check for containers that use this profile: ${formatCliError(err)}. Start the container runtime and try again.`,
        ),
      );
    }
    if (containers.some((c) => isActiveState(c.state))) {
      exitWithError(
        new Error(
          `Profile '${args.name}' has running containers. Stop them first with: ccpod down --profile ${args.name}`,
        ),
      );
    }

    if (!args.force) {
      const ok = await confirm({
        default: false,
        message: `Delete profile ${chalk.cyan(args.name)}? This removes the profile config and cannot be undone.`,
      });
      if (!ok) {
        console.log('Aborted.');
        return;
      }
    }

    deleteProfile(args.name);
    console.log(`Profile ${chalk.cyan(args.name)} deleted.`);

    // Leave nothing behind (best effort: `ccpod prune` removes what is left).
    let failed = false;
    const volumes = await listPluginsVolumes(args.name).catch(() => {
      failed = true;
      return [];
    });
    for (const { name } of volumes) {
      try {
        await removeVolume(name);
        console.log(chalk.dim(`Removed plugins volume ${name}.`));
      } catch {
        failed = true;
      }
    }
    if (failed) {
      console.log(
        chalk.dim(
          "Could not remove all plugins volumes of the profile; run 'ccpod prune'.",
        ),
      );
    }
  },
});
