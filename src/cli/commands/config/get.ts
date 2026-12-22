import { defineCommand } from 'citty';
import type { GlobalConfig } from '../../../global/config.ts';
import { loadGlobalConfig } from '../../../global/config.ts';
import { exitWithError } from '../../errors.ts';
import { KNOWN_KEYS } from './set.ts';

export default defineCommand({
  args: {
    key: {
      description: 'Config key to read',
      required: true,
      type: 'positional',
    },
  },
  meta: {
    description: 'Get a global ccpod config value',
    name: 'get',
  },
  run({ args }) {
    const key = args.key;

    if (!Object.hasOwn(KNOWN_KEYS, key)) {
      exitWithError(
        new Error(
          `unknown config key '${key}'. Known keys: ${Object.keys(KNOWN_KEYS).join(', ')}`,
        ),
      );
    }

    const config = loadGlobalConfig();
    console.log(String(config[key as keyof GlobalConfig]));
  },
});
