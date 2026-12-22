import { defineCommand } from 'citty';
import { runWizard } from '../../../init/wizard.ts';
import { exitWithError } from '../../errors.ts';
import { requireTerminal, validateProfileArg } from '../../validate.ts';

export default defineCommand({
  args: {
    name: {
      description: 'Profile name',
      required: true,
      type: 'positional',
    },
  },
  meta: { description: 'Create a new profile', name: 'create' },
  async run({ args }) {
    if (!args.name) {
      exitWithError(new Error('Profile name required.'));
    }
    validateProfileArg(args.name);
    requireTerminal();
    await runWizard(args.name);
  },
});
