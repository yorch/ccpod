import { describe, expect, it } from 'bun:test';
import { formatCliError } from '../../../src/cli/errors.ts';
import { printable, printableLine } from '../../../src/util/printable.ts';

const ESC = String.fromCharCode(27);

describe('text from elsewhere', () => {
  it('loses control characters, but not line breaks, tabs or letters', () => {
    expect(printable(`é\ta\r\nb${ESC}[2J\r\u009b\u202ec`)).toBe(
      'é\ta\nb?[2J???c',
    );
    expect(printableLine('a\nb')).toBe('a?b');
  });

  it('cannot style an error message, unlike ccpod', () => {
    const dim = `${ESC}[2mhint${ESC}[22m`;
    expect(formatCliError(new Error(`x${ESC}[31m\n${dim}`))).toBe(
      `x?[31m\n${dim}`,
    );
    expect(formatCliError(`${ESC}]0;title`)).toBe('?]0;title');
  });
});
