import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { defineCommand } from 'citty';
import { dispatch, findUnknownFlag } from '../../../src/cli/dispatch.ts';

const args = {
  'dry-run': { type: 'boolean' },
  env: { type: 'string' },
  force: { alias: ['y', 'yes'], type: 'boolean' },
  prompt: { required: false, type: 'positional' },
  state: { default: true, type: 'boolean' },
} as const;

describe('findUnknownFlag', () => {
  it('accepts declared flags, aliases, negations and help', () => {
    for (const argv of [
      ['--dry-run'],
      ['-y', '--yes'],
      ['--no-state'],
      ['--help'],
      ['--env=A=1'],
      ['prompt text', '-', '-5'],
    ]) {
      expect(findUnknownFlag(argv, args)).toBeUndefined();
    }
  });

  it('does not mistake the value of a string flag for a flag', () => {
    expect(findUnknownFlag(['--env', '--weird'], args)).toBeUndefined();
  });

  it('ignores everything after --', () => {
    expect(findUnknownFlag(['--', '--model', 'x'], args)).toBeUndefined();
  });

  it('suggests the closest flag', () => {
    expect(findUnknownFlag(['--dryrun'], args)).toEqual({
      flag: '--dryrun',
      hint: '--dry-run',
    });
  });

  it('rejects a flag it cannot match to anything', () => {
    expect(findUnknownFlag(['--banana'], args)).toEqual({ flag: '--banana' });
  });
});

describe('dispatch', () => {
  const spies: { mockRestore(): void }[] = [];
  afterEach(() => {
    for (const s of spies.splice(0)) {
      s.mockRestore();
    }
  });

  function setup(run: () => void) {
    const errors: string[] = [];
    spies.push(
      spyOn(console, 'error').mockImplementation((line) => {
        errors.push(String(line));
      }),
      spyOn(process, 'exit').mockImplementation(((code: number) => {
        throw new Error(`exit ${code}`);
      }) as never),
    );
    const sub = defineCommand({ args, meta: { name: 'prune' }, run });
    const root = defineCommand({
      meta: { name: 'ccpod' },
      subCommands: { prune: () => Promise.resolve(sub) },
    });
    return { errors, root };
  }

  it('does not run a command given an unknown flag', async () => {
    let ran = false;
    const { errors, root } = setup(() => {
      ran = true;
    });
    await expect(dispatch(root, ['prune', '--dryrun'])).rejects.toThrow(
      'exit 1',
    );
    expect(ran).toBe(false);
    expect(errors.join('\n')).toContain(
      "Unknown flag '--dryrun' (did you mean --dry-run?). See 'ccpod prune --help'.",
    );
  });

  it('prints one error line, not a stack, when a command throws', async () => {
    const { errors, root } = setup(() => {
      throw new Error('boom');
    });
    await expect(dispatch(root, ['prune'])).rejects.toThrow('exit 1');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('boom');
  });

  it('runs the command with valid flags', async () => {
    let ran = false;
    const { root } = setup(() => {
      ran = true;
    });
    await dispatch(root, ['prune', '--dry-run']);
    expect(ran).toBe(true);
  });
});
