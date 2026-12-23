import chalk from 'chalk';
import { ZodError } from 'zod';
import { printable } from '../util/printable.ts';

// Bold and dim are all that ccpod itself puts into an error message.
const OWN_STYLE = new RegExp(`(${String.fromCharCode(27)}\\[(?:1|2|22)m)`);

/** Human-readable message for any thrown value (Zod issues listed per path). */
export function formatCliError(err: unknown): string {
  if (err instanceof ZodError) {
    const lines = err.issues.map(
      (i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    return printable(`Config validation failed:\n${lines.join('\n')}`);
  }
  return (err instanceof Error ? err.message : String(err))
    .split(OWN_STYLE)
    .map((part, i) => (i % 2 === 1 ? part : printable(part)))
    .join('');
}

/** Print `error: <message>` to stderr and exit 1. */
export function exitWithError(err: unknown): never {
  // Ctrl+C at an inquirer prompt is a choice, not a failure to explain.
  if (err instanceof Error && err.name === 'ExitPromptError') {
    console.error('Cancelled.');
    process.exit(130);
  }
  console.error(`${chalk.red('error:')} ${formatCliError(err)}`);
  process.exit(1);
}

export function profileNotFound(name: string): Error {
  return new Error(
    `Profile '${name}' not found. See 'ccpod profile list', or create it with 'ccpod init --profile ${name}'.`,
  );
}
