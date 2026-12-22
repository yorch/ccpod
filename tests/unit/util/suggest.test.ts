import { describe, expect, it } from 'bun:test';
import { closest } from '../../../src/util/suggest.ts';

describe('closest', () => {
  it('ignores dashes and case, and finds transposed letters', () => {
    expect(closest('--dryrun', ['--force', '--dry-run'])).toBe('--dry-run');
    expect(closest('netwrok', ['network', 'plugins'])).toBe('network');
  });

  it('returns undefined when nothing is close', () => {
    expect(closest('banana', ['network', 'plugins'])).toBeUndefined();
  });
});
