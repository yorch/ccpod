import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  type ProfileConfigInput,
  profileConfigSchema,
} from '../config/schema.ts';
import { getProfileDir, listProfiles } from '../profile/manager.ts';
import {
  readHostCredentialJsonRaw,
  readHostOAuthCredentials,
} from './keychain.ts';
import { DEFAULT_TOKEN_ENV } from './resolver.ts';

export type DetectedAuth = {
  envKey: string | undefined;
  envToken: boolean;
  hostKeychainToken: string | undefined;
  hostCredsFound: boolean;
  profiles: Array<{ name: string; auth: ProfileConfigInput['auth'] }>;
};

/** Auth sources available on this host, for the setup wizard to offer. */
export function detectAuth(currentProfile: string): DetectedAuth {
  const envKey = process.env.ANTHROPIC_API_KEY
    ? 'ANTHROPIC_API_KEY'
    : undefined;

  // Same host-store read (with the -a fallback) the proxy uses at runtime, so
  // the wizard's detection matches. The raw JSON is kept for the copy path.
  const hostKeychainToken = readHostCredentialJsonRaw();
  const hostCreds = hostKeychainToken ? readHostOAuthCredentials() : undefined;

  const profiles: DetectedAuth['profiles'] = [];
  for (const name of listProfiles()) {
    if (name === currentProfile) {
      continue;
    }
    try {
      const raw = readFileSync(
        join(getProfileDir(name), 'profile.yml'),
        'utf8',
      );
      const parsed = parse(raw) as { auth?: unknown };
      const authResult = profileConfigSchema.shape.auth.safeParse(parsed?.auth);
      if (authResult.success) {
        profiles.push({ auth: authResult.data, name });
      }
    } catch {
      // skip unreadable profiles
    }
  }
  return {
    envKey,
    envToken: !!process.env[DEFAULT_TOKEN_ENV],
    hostCredsFound: !!hostCreds,
    hostKeychainToken,
    profiles,
  };
}
