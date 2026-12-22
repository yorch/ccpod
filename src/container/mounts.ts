/**
 * A bind mount of a host path, as a `docker run` value. `-v` splits on `:`, so
 * a path containing one needs the longer `--mount` form. The short one stays
 * the default: it also works for paths only the docker VM can see.
 */
export function hostBind(
  source: string,
  target: string,
  mode: 'ro' | 'rw',
): string {
  if (!`${source}${target}`.includes(':')) {
    return `${source}:${target}:${mode}`;
  }
  // --mount takes one CSV record, in which any quote must be doubled.
  const field = (key: string, value: string) =>
    key === 'source' || /[",]/.test(value)
      ? `"${key}=${value.replaceAll('"', '""')}"`
      : `${key}=${value}`;
  return `type=bind,${field('source', source)},${field('target', target)}${mode === 'ro' ? ',readonly' : ''}`;
}

/** Docker flags for binds made by hostBind, or `volume:target` strings. */
export function mountArgs(binds: string[]): string[] {
  return binds.flatMap((bind) => [
    bind.startsWith('type=bind,') ? '--mount' : '-v',
    bind,
  ]);
}
