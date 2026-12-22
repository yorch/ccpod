import { defineCommand } from 'citty';
import type { GlobalConfig } from '../../../global/config.ts';
import { loadGlobalConfig, saveGlobalConfig } from '../../../global/config.ts';
import { exitWithError } from '../../errors.ts';

export const KNOWN_KEYS = {
  autoCheckUpdates: (v: string): boolean => {
    if (v === 'true' || v === '1') {
      return true;
    }
    if (v === 'false' || v === '0') {
      return false;
    }
    throw new Error('expected boolean (true/false)');
  },
} satisfies Record<keyof GlobalConfig, (v: string) => unknown>;

export default defineCommand({
  args: {
    key: {
      description: 'Config key to set',
      required: true,
      type: 'positional',
    },
    value: { description: 'Value to set', required: true, type: 'positional' },
  },
  meta: {
    description: 'Set a global ccpod config value',
    name: 'set',
  },
  run({ args }) {
    const key = args.key;
    const rawValue = args.value;

    if (!Object.hasOwn(KNOWN_KEYS, key)) {
      exitWithError(
        new Error(
          `unknown config key '${key}'. Known keys: ${Object.keys(KNOWN_KEYS).join(', ')}`,
        ),
      );
    }

    let coerced: unknown;
    try {
      coerced = KNOWN_KEYS[key as keyof GlobalConfig](rawValue);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      exitWithError(new Error(`invalid value for '${key}': ${msg}`));
    }

    const config = loadGlobalConfig();
    saveGlobalConfig({ ...config, [key]: coerced });
    console.log(`${key} = ${coerced}`);
  },
});
