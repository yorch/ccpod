/** Docker IDs, full or abbreviated. */
export const DOCKER_ID_RE = /^[a-f\d]{12,64}$/i;

/**
 * The container is gone. `docker rm`/`stop` say "No such container", while
 * `docker inspect` says "no such object".
 */
export function isNoSuchContainer(stderr: string): boolean {
  return /no such (container|object)/i.test(stderr);
}

/** Gone, or being removed by someone else right now. */
export function isGoneOrGoing(stderr: string): boolean {
  return (
    isNoSuchContainer(stderr) || /removal .* already in progress/i.test(stderr)
  );
}
