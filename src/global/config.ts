import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { z } from 'zod';
import { getCcpodHome } from '../profile/manager.ts';

const GlobalConfigSchema = z
  .object({
    autoCheckUpdates: z.boolean().default(true),
  })
  .default({ autoCheckUpdates: true });

export type GlobalConfig = z.infer<typeof GlobalConfigSchema>;

function globalConfigPath(): string {
  return join(getCcpodHome(), 'config.yml');
}

export function loadGlobalConfig(): GlobalConfig {
  const path = globalConfigPath();
  if (!existsSync(path)) {
    return GlobalConfigSchema.parse({});
  }
  try {
    return GlobalConfigSchema.parse(
      yamlParse(readFileSync(path, 'utf8')) ?? {},
    );
  } catch (err) {
    const reason =
      err instanceof z.ZodError
        ? err.issues
            .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
            .join('; ')
        : String(err instanceof Error ? err.message : err).split('\n')[0];
    console.warn(`Warning: ignoring invalid ${path}: ${reason}`);
    return GlobalConfigSchema.parse({});
  }
}

export function saveGlobalConfig(config: GlobalConfig): void {
  const path = globalConfigPath();
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  // chmod ensures 0o700 even if the dir pre-existed with looser perms
  chmodSync(dirname(path), 0o700);
  writeFileSync(path, yamlStringify(config), 'utf8');
}
