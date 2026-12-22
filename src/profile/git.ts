import { type SimpleGit, simpleGit } from 'simple-git';

/**
 * Transport, credential and config vars the user may have exported in their own
 * shell to reach a private config repo. simple-git v4 drops every git-related
 * var it was not told about, which would silently break those clones.
 *
 * Repository-location vars (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...) are
 * deliberately left out: ccpod run from a git hook inherits them, and they would
 * point clone/fetch/reset at the user's project instead of the config checkout.
 */
const FORWARDED_GIT_ENV =
  /^(GIT_SSH|GIT_SSH_COMMAND|GIT_SSH_VARIANT|GIT_ASKPASS|SSH_ASKPASS|GIT_TERMINAL_PROMPT|GIT_PROXY_COMMAND|GIT_HTTP_USER_AGENT|GIT_SSL_\w+|GIT_CONFIG_(GLOBAL|SYSTEM|NOSYSTEM|COUNT|KEY_\d+|VALUE_\d+)|GIT_TRACE\w*)$/;

export function createGit(baseDir?: string): SimpleGit {
  return simpleGit({
    allowEnvironment: Object.keys(process.env).filter((key) =>
      FORWARDED_GIT_ENV.test(key),
    ),
    // Give up on an http(s) server that sends nothing for a minute.
    config: ['http.lowSpeedLimit=1', 'http.lowSpeedTime=60'],
    ...(baseDir === undefined ? {} : { baseDir }),
  });
}
