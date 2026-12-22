import { defineCommand } from 'citty';
import { runWizard } from '../../init/wizard.ts';
import { requireTerminal, validateProfileArg } from '../validate.ts';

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
    requireTerminal();
    await runWizard(args.profile ?? 'default');
  },
});
