import { z } from 'zod';
import { OFFICIAL_IMAGE } from '../constants.ts';

export const PROFILE_NAME_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

const portsConfigSchema = z
  .object({
    autoDetectMcp: z.boolean().default(true),
    list: z.array(z.string()).default([]),
  })
  .default({ autoDetectMcp: true, list: [] });

export const SERVICE_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;

const serviceNameSchema = z
  .string()
  .regex(
    SERVICE_NAME_REGEX,
    'Service name must start with a letter or digit and contain only letters, digits, ., _ or - (max 64 chars)',
  );

export const serviceConfigSchema = z.object({
  dependsOn: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  image: z.string().refine((s) => !s.startsWith('-'), {
    message: 'Service image must not start with "-"',
  }),
  ports: z.array(z.string()).optional(),
  ready: z
    .object({
      timeoutSeconds: z.number().int().min(1).max(3600).default(60),
    })
    .optional(),
  volumes: z.array(z.string()).optional(),
});

// Refs starting with `-` are parsed as git options — `--upload-pack=…` is a
// documented RCE vector when refs are user-controlled.
const gitRefSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((s) => !s.startsWith('-'), {
    message: 'git ref must not start with "-"',
  })
  .refine((s) => !s.includes('..'), {
    message: 'git ref must not contain ".."',
  })
  .refine((s) => !/[\s;&|`$<>'"\\]/.test(s), {
    message: 'git ref must not contain whitespace or shell metacharacters',
  });

const gitRepoSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((s) => !s.startsWith('-'), {
    message: 'git repo URL must not start with "-"',
  })
  .refine(
    (s) =>
      /^(https?|ssh|git):\/\//.test(s) ||
      /^[a-zA-Z0-9_.-]+@[a-zA-Z0-9.-]+:/.test(s),
    {
      message:
        'git repo URL must use https://, http://, ssh://, git://, or user@host:path form',
    },
  );

const secretFileSchema = (field: string, envField: string) =>
  z
    .string()
    .min(1)
    .refine(
      (s) =>
        (s === '~/.ccpod' || s.startsWith('~/.ccpod/')) && !s.includes('..'),
      {
        message: `auth.${field} must be a path under ~/.ccpod (e.g. ~/.ccpod/credentials/<profile>/key); use ${envField} for keys elsewhere`,
      },
    );

export const keyFileSchema = secretFileSchema('keyFile', 'keyEnv');
export const tokenFileSchema = secretFileSchema('tokenFile', 'tokenEnv');

export const profileConfigSchema = z
  .object({
    allowProjectEnvForward: z.array(z.string()).default([]),
    allowProjectHostMounts: z.boolean().default(false),
    allowProjectInit: z.boolean().default(false),
    allowProjectServices: z.boolean().default(false),
    auth: z
      .object({
        keyEnv: z.string().default('ANTHROPIC_API_KEY'),
        keyFile: keyFileSchema.optional(),
        tokenEnv: z.string().min(1).optional(),
        tokenFile: tokenFileSchema.optional(),
        type: z
          .enum(['api-key', 'oauth', 'oauth-token', 'proxy'])
          .default('api-key'),
      })
      .default({ keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' }),
    claudeArgs: z.array(z.string()).default([]),
    config: z.object({
      path: z.string().optional(),
      ref: gitRefSchema.optional(),
      repo: gitRepoSchema.optional(),
      source: z.enum(['local', 'git']),
      sync: z.enum(['always', 'daily', 'pin']).default('daily'),
    }),
    description: z.string().optional(),
    env: z.array(z.string()).default([]),
    git: z
      .object({
        identity: z.boolean().default(true),
        // Default: on, unless `isolation` is set.
        worktree: z.boolean().optional(),
      })
      .default({ identity: true }),
    image: z
      .object({
        dockerfile: z.string().optional(),
        use: z.string().default(OFFICIAL_IMAGE),
      })
      .default({ use: OFFICIAL_IMAGE }),
    init: z
      .array(
        z.string().refine((s) => !s.includes('\n'), {
          message: 'init commands must be single-line strings',
        }),
      )
      .default([]),
    isolation: z.boolean().default(false),
    name: z
      .string()
      .regex(
        PROFILE_NAME_REGEX,
        'Profile name may only contain letters, digits, hyphens, and underscores (max 64 chars)',
      ),
    network: z
      .object({
        allow: z.array(z.string()).default([]),
        policy: z.enum(['full', 'restricted']).default('full'),
      })
      .default({ allow: [], policy: 'full' }),
    permissions: z.enum(['conservative', 'moderate', 'permissive']).optional(),
    plugins: z.array(z.string()).default([]),
    ports: portsConfigSchema,
    services: z.record(serviceNameSchema, serviceConfigSchema).default({}),
    ssh: z
      .object({
        agentForward: z.boolean().default(true),
        mountSshDir: z.boolean().default(false),
      })
      .default({ agentForward: true, mountSshDir: false }),
    state: z.enum(['ephemeral', 'persistent']).default('ephemeral'),
    stateIsolation: z
      .enum(['per-profile', 'per-project'])
      .default('per-profile'),
  })
  .superRefine((profile, ctx) => {
    if (profile.config.source === 'git' && !profile.config.repo) {
      ctx.addIssue({
        code: 'custom',
        message: 'config.repo is required when config.source is "git"',
        path: ['config', 'repo'],
      });
    }
  });

export const projectConfigSchema = z.object({
  claudeArgs: z.array(z.string()).optional(),
  config: z
    .object({
      claudeMd: z.enum(['append', 'override']).default('append'),
    })
    .optional(),
  env: z.array(z.string()).optional(),
  init: z
    .array(
      z.string().refine((s) => !s.includes('\n'), {
        message: 'init commands must be single-line strings',
      }),
    )
    .optional(),
  merge: z.enum(['deep', 'override']).default('deep'),
  network: z
    .object({
      allow: z.array(z.string()).optional(),
      policy: z.enum(['full', 'restricted']).optional(),
    })
    .optional(),
  ports: z
    .object({
      autoDetectMcp: z.boolean().optional(),
      list: z.array(z.string()).optional(),
    })
    .optional(),
  profile: z
    .string()
    .regex(
      PROFILE_NAME_REGEX,
      'Profile name may only contain letters, digits, hyphens, and underscores (max 64 chars)',
    )
    .optional(),
  services: z.record(serviceNameSchema, serviceConfigSchema).optional(),
});

export type ProfileConfigInput = z.input<typeof profileConfigSchema>;
