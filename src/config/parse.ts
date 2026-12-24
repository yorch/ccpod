import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { type ZodType, z } from 'zod';
import type { ProfileConfig, ProjectConfig } from '../types/index.ts';
import { printableLine } from '../util/printable.ts';
import { closest } from '../util/suggest.ts';
import {
  profileConfigSchema,
  projectConfigSchema,
  type SharedConfig,
  sharedConfigSchema,
} from './schema.ts';

function childSchema(schema: unknown, key: string): unknown {
  if (schema instanceof z.ZodRecord) {
    return unwrap(schema.valueType);
  }
  return schema instanceof z.ZodObject
    ? unwrap((schema.shape as Record<string, unknown>)[key])
    : undefined;
}

/**
 * `init:` with every item commented out parses as null; treat such a list or
 * section as unset. A blank single value (`policy:`) stays null and is rejected
 * by the schema: falling back to the default could silently weaken it.
 */
function dropNullSections(value: unknown, schema: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const target = childSchema(schema, key);
    const isSection =
      target instanceof z.ZodArray ||
      target instanceof z.ZodObject ||
      target instanceof z.ZodRecord;
    if (child !== null || !isSection) {
      out[key] = dropNullSections(child, target);
    }
  }
  return out;
}

function unwrap(schema: unknown): unknown {
  let current = schema;
  while (
    current instanceof z.ZodOptional ||
    current instanceof z.ZodDefault ||
    current instanceof z.ZodPrefault ||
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
      // `x-` keys are the usual place for YAML anchors (as in Compose files).
      if (prefix === '' && key.startsWith('x-')) {
        continue;
      }
      if (!Object.hasOwn(shape, key)) {
        const hint = closest(key, Object.keys(shape));
        out.push(
          `unknown key '${printableLine(prefix + key)}'${hint ? ` (did you mean '${hint}'?)` : ''}`,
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
  text?: string,
): Parsed<T> {
  let raw: unknown;
  try {
    raw = parseYaml(text ?? readFileSync(path, 'utf8')) ?? whenEmpty;
  } catch (err) {
    throw new Error(
      `${path}: ${err instanceof Error ? err.message.trimEnd() : String(err)}`,
    );
  }
  if (raw === undefined) {
    throw new Error(`profile.yml is empty: ${path}`);
  }
  const cleaned = dropNullSections(raw, unwrap(schema));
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

export function parseSharedFile(
  path: string,
  text: string,
): Parsed<SharedConfig> {
  const parsed = parseConfigFile(path, sharedConfigSchema, {}, text);
  const profileKeys = Object.keys(profileConfigSchema.shape);
  return {
    ...parsed,
    unknownKeys: parsed.unknownKeys.map((message) => {
      const key = profileKeys.find((k) =>
        message.startsWith(`unknown key '${k}'`),
      );
      return key
        ? `'${key}': it cannot be shared, set it in profile.yml`
        : message;
    }),
  };
}
