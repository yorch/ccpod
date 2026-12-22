import { defineCommand } from 'citty';
import { runWizard } from '../../init/wizard.ts';
import { validateProfileArg } from '../validate.ts';

export default defineCommand({
  args: {
    profile: {
      default: 'default',
      description: 'Profile name to create',
      type: 'string',
    },
  },
  meta: {
    description: 'Interactive first-run setup wizard',
    name: 'init',
  },
  async run({ args }) {
    validateProfileArg(args.profile);
    await runWizard(args.profile ?? 'default');
  },
});
