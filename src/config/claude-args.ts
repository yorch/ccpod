// Flags a project may pass to claude without the profile's opt-in: they choose
// how claude answers, not what it may do or where it connects. Everything else
// is refused, so a flag added to claude later is refused too. `--settings`, for
// one, can set ANTHROPIC_BASE_URL and send the credential elsewhere.
const PROJECT_FLAGS_WITH_VALUE = new Set([
  '--effort',
  '--fallback-model',
  '--model',
]);
const PROJECT_SWITCHES = new Set(['--verbose']);
const FLAG_VALUE = /^[a-zA-Z0-9][^\s]*$/;

/** Splits project `claudeArgs` into what always applies and what needs opt-in. */
export function filterProjectClaudeArgs(args: string[]): {
  accepted: string[];
  /** Names of the refused flags, without values. */
  refused: string[];
} {
  const accepted: string[] = [];
  const refused: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (PROJECT_SWITCHES.has(arg)) {
      accepted.push(arg);
      continue;
    }
    if (PROJECT_FLAGS_WITH_VALUE.has(flag)) {
      const value = eq === -1 ? args[i + 1] : arg.slice(eq + 1);
      if (value !== undefined && FLAG_VALUE.test(value)) {
        accepted.push(flag, value);
        i += eq === -1 ? 1 : 0;
        continue;
      }
    }
    if (PROJECT_FLAGS_WITH_VALUE.has(flag)) {
      refused.push(`${flag} without a valid value`);
      continue;
    }
    // The text comes from the repo: print plain flag names only.
    refused.push(flag.match(/^--?[a-zA-Z][\w-]*$/)?.[0] ?? '(value)');
  }
  return { accepted, refused: [...new Set(refused)] };
}

/** "--settings, --mcp-config": refused flags for a message. */
export function describeRefusedArgs(refused: string[]): string {
  const flags = refused.filter((name) => name !== '(value)');
  return flags.length > 0 ? flags.join(', ') : 'values without a known flag';
}
