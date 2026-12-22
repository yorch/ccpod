import { describe, expect, it } from 'bun:test';
import { filterProjectClaudeArgs } from '../../../src/config/claude-args.ts';

describe('filterProjectClaudeArgs', () => {
  it('accepts the harmless flags in both forms', () => {
    expect(
      filterProjectClaudeArgs([
        '--model',
        'claude-opus-4-5[1m]',
        '--effort=high',
        '--fallback-model',
        'sonnet,haiku',
        '--verbose',
      ]),
    ).toEqual({
      accepted: [
        '--model',
        'claude-opus-4-5[1m]',
        '--effort',
        'high',
        '--fallback-model',
        'sonnet,haiku',
        '--verbose',
      ],
      refused: [],
    });
  });

  it.each([
    [['--model', '--settings', '{}']],
    [['--model']],
    [['--model=']],
    [['--model=--settings']],
    [['--verbose=x']],
    [['--Model', 'opus']],
    [['--mod', 'opus']],
    [['--']],
    [['-p', 'do this']],
    [['a prompt']],
    [['-c']],
    [['--verbose --settings {}']],
  ])('refuses %p', (args) => {
    const { accepted, refused } = filterProjectClaudeArgs(args);
    expect(accepted).toEqual([]);
    expect(refused.length).toBeGreaterThan(0);
  });

  it('does not report raw text from the repo', () => {
    expect(
      filterProjectClaudeArgs(['--x\u001b[2J', 'secret', '--settings=secret'])
        .refused,
    ).toEqual(['(value)', '--settings']);
  });
});
