import chalk from 'chalk';
import { ZodError } from 'zod';

/** Human-readable message for any thrown value (Zod issues listed per path). */
export function formatCliError(err: unknown): string {
  if (err instanceof ZodError) {
    const lines = err.issues.map(
      (i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`,
    );
    return `Config validation failed:\n${lines.join('\n')}`;
  }
  return err instanceof Error ? err.message : String(err);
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
