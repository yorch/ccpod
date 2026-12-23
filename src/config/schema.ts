import { isIP } from 'node:net';
import { z } from 'zod';
import { DEFAULT_PIDS_LIMIT, OFFICIAL_IMAGE } from '../constants.ts';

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

// What docker/egress-proxy.mjs accepts, so a mistake is reported here instead
// of as a blocked host in the container.
export function isHostnameAllowEntry(entry: string): boolean {
  const [, target = entry, port] =
    /^(\[[^\]]+\]|[^:]+):(\d{1,5})$/.exec(entry) ?? [];
  if (port !== undefined && (Number(port) < 1 || Number(port) > 65535)) {
    return false;
  }
  const host = target.replace(/^\[(.*)\]$/, '$1');
  const [address = '', bits, extra] = host.split('/');
  const family = isIP(address);
  if (family !== 0) {
    return (
      extra === undefined &&
      (bits === undefined ||
        (/^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128)))
    );
  }
  return (
    /^(\*\.)?([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.)*[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?\.?$/i.test(
      host,
    ) && !/(^|\.)(\d+|0x[0-9a-f]*)\.?$/i.test(host)
  );
}

const MEMORY_SIZE_MSG = 'must be a size with a unit, such as 512m or 4g';

export const profileConfigSchema = z
  .object({
    allowProjectClaudeArgs: z.boolean().default(false),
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
        // api-key only: keep the key on the host, behind the auth proxy.
        viaProxy: z.boolean().optional(),
      })
      .default({ keyEnv: 'ANTHROPIC_API_KEY', type: 'api-key' }),
    claudeArgs: z.array(z.string()).default([]),
    config: z.object({
      allowSharedSetup: z.boolean().default(false),
      path: z.string().optional(),
      ref: gitRefSchema.optional(),
      repo: gitRepoSchema.optional(),
      shared: z.boolean().default(true),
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
        filter: z.enum(['address', 'hostname']).default('address'),
        policy: z.enum(['full', 'restricted']).default('full'),
      })
      .default({ allow: [], filter: 'address', policy: 'full' }),
    permissions: z.enum(['conservative', 'moderate', 'permissive']).optional(),
    pluginIsolation: z
      .enum(['per-profile', 'per-project'])
      .default('per-project'),
    plugins: z.array(z.string()).default([]),
    ports: portsConfigSchema,
    // `prefault`, so that the default of `pids` also applies when the section
    // is absent.
    resources: z
      .object({
        // Docker refuses more than the host has.
        cpus: z.number().min(0.01).optional(),
        memory: z
          .string({ error: MEMORY_SIZE_MSG })
          .regex(/^(?!0+(\.0+)?[a-z])\d+(\.\d+)?[mg]b?$/i, MEMORY_SIZE_MSG)
          .optional(),
        // Counts threads: an idle session has about 20.
        pids: z
          .union([z.number().int().min(64), z.literal('unlimited')], {
            error: "expected a whole number of at least 64, or 'unlimited'",
          })
          .default(DEFAULT_PIDS_LIMIT),
      })
      .prefault({}),
    security: z
      .object({
        privileges: z.enum(['docker', 'minimal']).default('minimal'),
      })
      .default({ privileges: 'minimal' }),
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
    // Someone who sets it on another type believes the credential is hidden.
    if (profile.auth.viaProxy && profile.auth.type !== 'api-key') {
      ctx.addIssue({
        code: 'custom',
        message:
          'auth.viaProxy needs auth.type: api-key (a login stays on the host with auth.type: proxy)',
        path: ['auth', 'viaProxy'],
      });
    }
    if (profile.network.filter === 'hostname') {
      if (profile.network.policy !== 'restricted') {
        ctx.addIssue({
          code: 'custom',
          message: 'network.filter: hostname needs network.policy: restricted',
          path: ['network', 'filter'],
        });
      }
      for (const [index, entry] of profile.network.allow.entries()) {
        if (!isHostnameAllowEntry(entry)) {
          ctx.addIssue({
            code: 'custom',
            message: `'${entry}' is not a host name, '*.' wildcard, IP address or CIDR range (optionally with ':port')`,
            path: ['network', 'allow', index],
          });
        }
      }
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
      filter: z.enum(['address', 'hostname']).optional(),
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
  // Owned by the profile; known here only to say so.
  resources: z.unknown().optional(),
  security: z.unknown().optional(),
  services: z.record(serviceNameSchema, serviceConfigSchema).optional(),
});

/** The fields a team can share in `ccpod-shared.yml`, see shared.ts. */
export const sharedConfigSchema = projectConfigSchema
  .pick({ claudeArgs: true, init: true, services: true })
  .extend({
    permissions: profileConfigSchema.shape.permissions,
    plugins: z.array(z.string()).optional(),
  });

export type SharedConfig = z.output<typeof sharedConfigSchema>;
export type ProfileConfigInput = z.input<typeof profileConfigSchema>;
