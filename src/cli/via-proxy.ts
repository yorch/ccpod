import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  apiKeyUpstream,
  assertSettingsKeepProxy,
  secretFilePath,
} from '../auth/resolver.ts';
import { isInsideDir } from '../config/project-files.ts';
import { getCcpodHome } from '../profile/manager.ts';
import type { ResolvedConfig } from '../types/index.ts';

/**
 * Throws if the profile would not keep its key out of the container with
 * `auth.viaProxy`, or Claude would not use the proxy. For `run` and
 * `config validate` alike.
 */
export function assertViaProxyWorks(
  auth: ResolvedConfig['auth'],
  used: {
    configSourceDir: string;
    env: Record<string, string>;
    projectDir: string;
    services: ResolvedConfig['services'];
    settings: object;
  },
): void {
  if (!auth.viaProxy) {
    return;
  }
  apiKeyUpstream(used);
  if (auth.keyFile) {
    assertNotMounted(auth.keyFile, [
      used.projectDir,
      used.configSourceDir,
      join(getCcpodHome(), 'state'),
    ]);
  }
  assertSettingsKeepProxy(auth, used.settings);
}

// These directories are visible in the container, whatever the proxy does.
function assertNotMounted(keyFile: string, dirs: string[]): void {
  const path = secretFilePath(keyFile);
  if (!existsSync(path)) {
    return;
  }
  const dir = dirs.find(
    (dir) =>
      existsSync(dir) && isInsideDir(realpathSync(dir), realpathSync(path)),
  );
  if (dir) {
    throw new Error(
      `auth.keyFile ${keyFile} is inside ${dir}, which the container can read, so auth.viaProxy could not hide it. Move it to ~/.ccpod/credentials/<profile>/.`,
    );
  }
}
