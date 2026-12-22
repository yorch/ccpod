import {
  type ArgsDef,
  type CommandDef,
  type Resolvable,
  runCommand,
  runMain,
} from 'citty';
import { closest } from '../util/suggest.ts';
import { exitWithError } from './errors.ts';

// biome-ignore lint/suspicious/noExplicitAny: citty's own "any command" type
type AnyCommand = CommandDef<any>;

async function resolveValue<T>(value: Resolvable<T>): Promise<T> {
  return typeof value === 'function'
    ? (value as () => T | Promise<T>)()
    : value;
}

function toList(value: string | string[] | undefined): string[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/**
 * The first flag the command does not declare, as an error message. citty
 * ignores unknown flags, so `prune --dryrun` would really prune and
 * `run --profle x` would run the default profile with `x` as the prompt.
 */
export function findUnknownFlag(
  rawArgs: string[],
  args: ArgsDef,
): { flag: string; hint?: string } | undefined {
  const known = new Map<string, boolean>([
    ['--help', false],
    ['-h', false],
  ]);
  for (const [name, def] of Object.entries(args)) {
    if (def.type === 'positional') {
      continue;
    }
    const takesValue = def.type === 'string' || def.type === 'enum';
    const names = [name, ...toList('alias' in def ? def.alias : undefined)];
    for (const n of names) {
      known.set(n.length === 1 ? `-${n}` : `--${n}`, takesValue);
      if (!takesValue && n.length > 1) {
        known.set(`--no-${n}`, false);
      }
    }
  }
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i] ?? '';
    if (arg === '--') {
      return undefined;
    }
    // A bare `-` and negative numbers are values, not flags.
    if (!/^--?[A-Za-z]/.test(arg)) {
      continue;
    }
    const flag = arg.split('=', 1)[0] ?? arg;
    const takesValue = known.get(flag);
    if (takesValue === undefined) {
      const hint = closest(
        flag,
        [...known.keys()].filter((k) => k.startsWith('--')),
      );
      return hint ? { flag, hint } : { flag };
    }
    if (takesValue && !arg.includes('=')) {
      i++;
    }
  }
  return undefined;
}

/** Follow subcommand names in argv down to the command that will run. */
async function resolveCommand(
  root: AnyCommand,
  rawArgs: string[],
): Promise<{ command: AnyCommand; path: string[]; rest: string[] }> {
  let command = root;
  let rest = rawArgs;
  const path = ['ccpod'];
  while (command.subCommands) {
    const index = rest.findIndex((a) => !a.startsWith('-'));
    const name = rest[index];
    const subCommands = await resolveValue(command.subCommands);
    if (name === undefined || !Object.hasOwn(subCommands, name)) {
      break;
    }
    command = (await resolveValue(
      subCommands[name] as Resolvable<AnyCommand>,
    )) as AnyCommand;
    path.push(name);
    rest = [...rest.slice(0, index), ...rest.slice(index + 1)];
  }
  return { command, path, rest };
}

function isHelpOrVersion(rawArgs: string[]): boolean {
  const sep = rawArgs.indexOf('--');
  const own = sep < 0 ? rawArgs : rawArgs.slice(0, sep);
  return (
    own.length === 0 ||
    own.some((a) => a === '--help' || a === '-h') ||
    (rawArgs.length === 1 && (own[0] === '--version' || own[0] === '-v'))
  );
}

/** Run the CLI: every failure ends in one `error: ...` line, not a stack. */
export async function dispatch(
  root: AnyCommand,
  argv: string[],
): Promise<void> {
  // `ccpod help [command]` is what people try first.
  const rawArgs = argv[0] === 'help' ? [...argv.slice(1), '--help'] : argv;
  if (isHelpOrVersion(rawArgs)) {
    await runMain(root, { rawArgs });
    return;
  }
  const { command, path, rest } = await resolveCommand(root, rawArgs);
  const unknown = findUnknownFlag(
    rest,
    (await resolveValue(command.args ?? {})) as ArgsDef,
  );
  if (unknown) {
    const hint = unknown.hint ? ` (did you mean ${unknown.hint}?)` : '';
    exitWithError(
      new Error(
        `Unknown flag '${unknown.flag}'${hint}. See '${path.join(' ')} --help'.`,
      ),
    );
  }
  try {
    await runCommand(root, { rawArgs });
  } catch (err) {
    if (err instanceof Error && err.name === 'CLIError') {
      // Missing argument or unknown command, raised before anything ran: let
      // citty print the usage for it.
      await runMain(root, { rawArgs });
      return;
    }
    exitWithError(err);
  }
}
