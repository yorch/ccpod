import chalk from 'chalk';
import { defineCommand } from 'citty';
import { loadProfileConfig } from '../../../config/loader.ts';
import { ensureImage, updateImage } from '../../../image/manager.ts';
import { getProfileDir } from '../../../profile/manager.ts';
import { rejectExtraPositionals } from '../../args.ts';
import { exitWithError } from '../../errors.ts';
import { resolveProfileName } from '../../profile-arg.ts';

export default defineCommand({
  args: {
    force: {
      default: false,
      description: 'Fail if the pull fails, even if a local copy exists',
      type: 'boolean',
    },
    profile: { description: 'Profile name', type: 'string' },
  },
  meta: {
    description: 'Pull the Docker image for a profile',
    name: 'pull',
  },
  async run({ args }) {
    rejectExtraPositionals(args);
    const profileName = resolveProfileName(args.profile);

    const profile = loadProfileConfig(getProfileDir(profileName));
    const image = profile.image.use;

    if (profile.image.dockerfile || image === 'build') {
      exitWithError(
        new Error(
          `Profile '${profileName}' builds its image from a Dockerfile. Use 'ccpod image build' instead.`,
        ),
      );
    }

    await (args.force ? ensureImage(image, true) : updateImage(image));
    console.log(chalk.green(`\n✓ Image ready: ${image}`));
  },
});
