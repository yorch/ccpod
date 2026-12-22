import { describe, expect, it } from 'bun:test';
import { hostBind, mountArgs } from '../../../src/container/mounts.ts';

describe('hostBind', () => {
  it('uses -v for ordinary paths, commas included', () => {
    const bind = hostBind('/a,b', '/w', 'rw');
    expect(mountArgs([bind, 'vol:/p'])).toEqual([
      '-v',
      '/a,b:/w:rw',
      '-v',
      'vol:/p',
    ]);
  });

  it('uses a quoted --mount for a path containing a colon', () => {
    expect(mountArgs([hostBind('/a:b,c "d"', '/w', 'ro')])).toEqual([
      '--mount',
      'type=bind,"source=/a:b,c ""d""",target=/w,readonly',
    ]);
    expect(hostBind('/a:b', '/w', 'rw')).toBe(
      'type=bind,"source=/a:b",target=/w',
    );
  });
});
