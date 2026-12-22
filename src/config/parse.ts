import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { type ZodType, z } from 'zod';
import type { ProfileConfig, ProjectConfig } from '../types/index.ts';
import { closest } from '../util/suggest.ts';
import { profileConfigSchema, projectConfigSchema } from './schema.ts';

/** `init:` with every item commented out parses as null; treat it as unset. */
function dropNulls(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => [k, dropNulls(v)]),
  );
}

function unwrap(schema: unknown): unknown {
  let current = schema;
  while (
    current instanceof z.ZodOptional ||
    current instanceof z.ZodDefault ||
    current instanceof z.ZodNullable
  ) {
    current = current.unwrap();
  }
  return current;
}

/**
 * Keys the schema does not know. Zod drops them silently, so a typo such as
 * `netwrok:` or `polcy: restricted` would load as the (weaker) default.
 */
export function findUnknownKeys(
  schema: ZodType,
  value: unknown,
  prefix = '',
): string[] {
  const target = unwrap(schema);
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return [];
  }
  const out: string[] = [];
  if (target instanceof z.ZodRecord) {
    for (const [key, child] of Object.entries(value)) {
      out.push(
        ...findUnknownKeys(
          target.valueType as ZodType,
          child,
          `${prefix}${key}.`,
        ),
      );
    }
  } else if (target instanceof z.ZodObject) {
    const shape = target.shape as Record<string, ZodType>;
    for (const [key, child] of Object.entries(value)) {
      if (!Object.hasOwn(shape, key)) {
        const hint = closest(key, Object.keys(shape));
        out.push(
          `unknown key '${prefix}${key}'${hint ? ` (did you mean '${hint}'?)` : ''}`,
        );
        continue;
      }
      out.push(
        ...findUnknownKeys(shape[key] as ZodType, child, `${prefix}${key}.`),
      );
    }
  }
  return out;
}

interface Parsed<T> {
  config: T;
  unknownKeys: string[];
}

function parseConfigFile<T>(
  path: string,
  schema: ZodType<T>,
  whenEmpty?: unknown,
): Parsed<T> {
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, 'utf8')) ?? whenEmpty;
  } catch (err) {
    throw new Error(
      `${path}: ${err instanceof Error ? err.message.trimEnd() : String(err)}`,
    );
  }
  if (raw === undefined) {
    throw new Error(`profile.yml is empty: ${path}`);
  }
  const cleaned = dropNulls(raw);
  const result = schema.safeParse(cleaned);
  if (!result.success) {
    const issues = result.error.issues.map(
      (i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    throw new Error(`${path} is invalid:\n${issues.join('\n')}`);
  }
  return {
    config: result.data,
    unknownKeys: findUnknownKeys(schema, cleaned),
  };
}

export function parseProfileFile(path: string): Parsed<ProfileConfig> {
  return parseConfigFile(path, profileConfigSchema);
}

export function parseProjectFile(path: string): Parsed<ProjectConfig> {
  // An empty .ccpod.yml is a valid "no overrides" file.
  return parseConfigFile(path, projectConfigSchema, {});
}
