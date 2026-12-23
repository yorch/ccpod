export const GITHUB_REPO = 'yorch/ccpod';
export const GITHUB_BASE_URL = `https://github.com/${GITHUB_REPO}`;
export const GITHUB_RAW_BASE_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}`;
export const OFFICIAL_IMAGE = `ghcr.io/${GITHUB_REPO}:latest`;

// Mount points inside the container. docker/entrypoint.sh hardcodes the same
// paths: change both together.
export const CONTAINER_WORKSPACE = '/workspace';
export const CONTAINER_CONFIG_DIR = '/ccpod/config';
// Below a directory that only root in the container can enter.
export const CONTAINER_CREDENTIALS_DIR = '/ccpod/private/credentials';
/** For images without the label `ccpod.credentials`. */
export const CONTAINER_LEGACY_CREDENTIALS_DIR = '/ccpod/credentials';
export const CONTAINER_PLUGINS_DIR = '/ccpod/plugins';
export const CONTAINER_STATE_DIR = '/ccpod/state';
export const CONTAINER_GIT_ROOT = '/ccpod/git';

// Names of the docker objects ccpod creates. Existing installs have objects
// under these names, and `ccpod prune` finds them by prefix.
export const NETWORK_PREFIX = 'ccpod-net-';
export const SIDECAR_PREFIX = 'ccpod-svc-';
export const PLUGINS_VOLUME_PREFIX = 'ccpod-plugins-';

// Temp directory for docker --cidfile, created in container/runner.ts and
// swept in runtime/env-file.ts.
export const OWNED_CID_DIR_PREFIX = 'ccpod-owned-cid-';

// About 20 times what a test runner with 16 workers uses.
export const DEFAULT_PIDS_LIMIT = 4096;
