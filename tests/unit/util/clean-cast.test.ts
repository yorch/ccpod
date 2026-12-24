import { describe, expect, test } from 'bun:test';
import { Screen } from '../../../website/scripts/cast-screen.mjs';
import { cleanCast } from '../../../website/scripts/clean-cast.mjs';

const SECRETS = [
  ['user name', 'jorge'],
  ['organisation name', 'Example Organisation'],
];

function cast(chunks: string[], gap = 0.1): string {
  const header = { height: 6, version: 2, width: 40 };
  const events = chunks.map((data, i) => [i * gap, 'o', data]);
  return [header, ...events].map((line) => JSON.stringify(line)).join('\n');
}

function screenOf(text: string): string {
  const screen = new Screen(40, 6);
  for (const line of text.trim().split('\n').slice(1)) {
    screen.write(JSON.parse(line)[2]);
  }
  return screen.text().trimEnd();
}

describe('cleanCast', () => {
  test('hides a name that was typed or drawn in pieces, and keeps the layout', () => {
    const { cast: clean, found } = cleanCast(
      cast(['Hi j', 'o', '\x1b[1mrge\x1b[0m! |', '\r\nbye JORGE']),
      SECRETS,
    );
    expect(screenOf(clean)).toBe('Hi xxxxx! |\nbye xxxxx');
    expect(clean).toContain('\\u001b[1m');
    expect(found).toEqual(['user name']);
  });

  test('sees words that are placed with cursor moves', () => {
    const { cast: clean } = cleanCast(
      cast(['Organisation\x1b[1;1HExample\r\n']),
      SECRETS,
    );
    expect(screenOf(clean)).not.toContain('xxx');
    const { cast: moved } = cleanCast(
      cast(['Example\x1b[1COrganisation', '\x1b[3;1HExample Organi… |']),
      SECRETS,
    );
    expect(screenOf(moved)).toBe('xxxxxxx xxxxxxxxxxxx\n\nxxxxxxx xxxxxxx |');
  });

  test('hides e-mail addresses, keys and home directories nobody told it about', () => {
    const { cast: clean, left } = cleanCast(
      cast([
        'jo@acme.test\r\n',
        'sk-ant-oat01-abcdefghijklmnop\r\n',
        '/Users/jo/code demo@example.com',
      ]),
    );
    expect(clean).not.toMatch(/acme|oat01|Users/);
    expect(clean).toContain('/code demo@example.com');
    expect(left).toEqual([]);
  });

  test('finds a key that the terminal wrapped', () => {
    const key = `sk-ant-${'k'.repeat(50)}`;
    const { cast: clean } = cleanCast(cast([`key: ${key} end`]));
    expect(clean).not.toContain('kk');
    expect(clean).toContain(' end');
  });

  test('does not touch longer words', () => {
    const { found } = cleanCast(cast(['jorgensen']), SECRETS);
    expect(found).toEqual([]);
  });

  test('drops window titles, also when split over two events', () => {
    const { cast: clean } = cleanCast(
      cast(['a\x1b]0;jorge at ', 'work\x07b']),
      SECRETS,
    );
    expect(clean).not.toMatch(/jorge|work/);
    expect(screenOf(clean)).toBe('ab');
  });

  test('cuts pauses, reads version 3 and drops key presses', () => {
    const { cast: clean, seconds } = cleanCast(
      [
        '{"version":3,"term":{"cols":40,"rows":6},"command":"private"}',
        '[1, "o", "a"]',
        '[0.5, "i", "typed"]',
        '[60, "o", "b"]',
        '[0, "x", "0"]',
      ].join('\n'),
    );
    expect(seconds).toBe(3.5);
    expect(clean).not.toMatch(/private|typed/);
    expect(JSON.parse(clean.split('\n')[0] ?? '')).toMatchObject({
      height: 6,
      version: 2,
      width: 40,
    });
  });
});
