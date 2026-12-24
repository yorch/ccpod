import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, normalize, sep } from 'node:path';
import chalk from 'chalk';
import { defineCommand } from 'citty';
import { usesAuthProxy } from '../../auth/resolver.ts';
import { findProjectRoot } from '../../config/loader.ts';
import { isInsideDir } from '../../config/project-files.ts';
import { buildContainerSpec, randomSuffix } from '../../container/builder.ts';
import { runContainer } from '../../container/runner.ts';
import { dockerExec } from '../../runtime/docker.ts';
import { leadingPositionals, repeatedFlag, splitPassthrough } from '../args.ts';
import { withAuthProxy } from '../auth-proxy.ts';
import { exitWithError } from '../errors.ts';
import { installSignalForwarding } from '../signals.ts';
import { validateSessionArg } from '../validate.ts';
import { setupContainer } from './_setup.ts';

const MAX_PROMPT_BYTES = 100_000;

/**
 * Resolve a `--file` value to a path inside the project. Compares whole path
 * segments (so `..notes.md` is fine, `../x` is not) and, in readPromptFile,
 * re-checks containment after resolving symlinks.
 */
export function resolvePromptFileArg(value: string): string {
  const normalized = normalize(value);
  if (isAbsolute(normalized) || normalized.split(sep)[0] === '..') {
    throw new Error(
      '--file must be a relative path within the project directory',
    );
  }
  return normalized;
}

export function readPromptFile(
  cwd: string,
  relPath: string,
  shown: string,
): string {
  let text: string;
  try {
    const real = realpathSync(join(cwd, relPath));
    if (!isInsideDir(realpathSync(cwd), real)) {
      throw new Error('resolves outside the project directory');
    }
    if (!statSync(real).isFile()) {
      throw new Error('not a regular file');
    }
    text = readFileSync(real, 'utf8');
  } catch (err) {
    throw new Error(
      `Cannot read --file '${shown}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (text.trim() === '') {
    throw new Error(`--file '${shown}' is empty`);
  }
  // The prompt travels as a command-line argument to `docker run` (and so is
  // visible in `ps` / `docker inspect`); Linux caps a single argument at 128 KiB.
  if (Buffer.byteLength(text) > MAX_PROMPT_BYTES) {
    throw new Error(
      `--file '${shown}' is too large (${Buffer.byteLength(text)} bytes; max ${MAX_PROMPT_BYTES}). Put long instructions in CLAUDE.md or the project and keep the prompt short.`,
    );
  }
  return text;
}

// Flags of `ccpod run` that consume the following token as their value.
const RUN_VALUE_FLAGS = [
  '--env',
  '--file',
  '--profile',
  '--resume',
  '--session',
];

export default defineCommand({
  args: {
    env: {
      description: 'Pass/override env var (KEY or KEY=VALUE)',
      type: 'string',
    },
    file: {
      description:
        'Headless mode: read the prompt from this file (relative to the project)',
      type: 'string',
    },
    profile: {
      description: 'Profile name (overrides .ccpod.yml)',
      type: 'string',
    },
    prompt: {
      description: 'Headless mode: prompt text passed directly to claude',
      required: false,
      type: 'positional',
    },
    rebuild: {
      default: false,
      description: 'Force image rebuild/repull',
      type: 'boolean',
    },
    resume: {
      description: 'Resume a previous Claude session by ID',
      type: 'string',
    },
    session: {
      description:
        'Name of a parallel session: runs in its own container, next to the others',
      type: 'string',
    },
    // Declared as `state` (default true) because citty parses `--no-<name>` as
    // `<name>: false` — a literal `no-state` arg would never be set by it.
    state: {
      default: true,
      description:
        'Persist state per the profile; pass --no-state to force ephemeral state for this run',
      type: 'boolean',
    },
  },
  meta: {
    description: 'Run Claude Code in a container (interactive or headless)',
    name: 'run',
  },
  async run({ args, rawArgs }) {
    validateSessionArg(args.session);
    try {
      const cwd = process.cwd();
      const projectDir = findProjectRoot(cwd);
      if (projectDir !== cwd) {
        console.error(chalk.dim(`Project: ${projectDir}`));
      }

      // Everything after `--` belongs to claude. citty's own `prompt`
      // positional also grabs the first token after `--`, so derive the prompt
      // and the passthrough from the raw argv instead.
      const { before, passthrough: passthroughArgs } =
        splitPassthrough(rawArgs);
      const [promptArg, ...extra] = leadingPositionals(before, RUN_VALUE_FLAGS);
      if (extra.length > 0) {
        throw new Error(
          `Unexpected argument '${extra[0]}'. Quote a prompt of several words: ccpod run "fix the tests"`,
        );
      }
      if (args.file && promptArg) {
        throw new Error('--file and prompt text are mutually exclusive');
      }

      let fileArg: string | undefined;
      if (args.file) {
        fileArg = resolvePromptFileArg(args.file);
      }

      const envArgs = repeatedFlag(rawArgs, 'env');
      const promptText = fileArg
        ? readPromptFile(cwd, fileArg, fileArg)
        : promptArg;
      // `ccpod run -- -p "..."` is headless too, just spelled for claude.
      const headless =
        promptText !== undefined ||
        passthroughArgs.some((a) => a === '-p' || a === '--print');
      if (headless) {
        // stdout belongs to claude's answer.
        console.log = console.error;
      } else if (!process.stdin.isTTY) {
        throw new Error(
          'An interactive session needs a terminal. For a headless run, pass a prompt: ccpod run "..."',
        );
      }
      const claudeArgs = [
        ...(args.resume ? ['--resume', args.resume] : []),
        ...passthroughArgs,
        // Headless: `-p` runs a single non-interactive turn and prints the
        // result. `--` keeps a prompt like "- fix the bug" from being parsed
        // as an option.
        ...(promptText !== undefined ? ['-p', '--', promptText] : []),
      ];

      console.log(chalk.dim('Loading config...'));
      const { config, networkName } = await setupContainer(
        {
          claudeArgs,
          envArgs,
          noState: args.state === false,
          profile: args.profile,
          rebuild: args.rebuild,
          requireAuth: headless,
        },
        projectDir,
      );

      const tty = !headless;

      // Ordinary non-proxy interactive Docker attach keeps native Ctrl+C and
      // detach behavior. Proxy-backed containers need ccpod-owned cancellation
      // so their owned ID is stopped before the per-run proxy is torn down.
      const forwarding =
        !tty || usesAuthProxy(config.auth)
          ? installSignalForwarding()
          : undefined;
      // A headless run gets a container of its own, so it can run next to an
      // open session and next to other headless runs.
      const oneOff = headless && !args.session;
      const session = oneOff ? `run-${randomSuffix()}` : args.session;
      let exitCode: number;
      let spec: ReturnType<typeof buildContainerSpec>;
      try {
        ({ exitCode, spec } = await withAuthProxy(
          config,
          true,
          async (proxy) => {
            const spec = buildContainerSpec(
              config,
              projectDir,
              tty,
              networkName,
              {
                cwd,
                oneOff,
                ...(session ? { session } : {}),
                ...(proxy ? { proxy } : {}),
                // `cat log | ccpod run "explain"`: hand piped input to claude.
                stdin: tty || !process.stdin.isTTY,
              },
            );
            console.log(chalk.dim('Starting container...'));
            return {
              exitCode: await runContainer(spec, undefined, forwarding?.signal),
              spec,
            };
          },
        ));
      } finally {
        forwarding?.detach();
      }

      // Proxy mode: the proxy just stopped. If the user detached
      // (Ctrl-P Ctrl-Q) rather than exiting, the container is still running
      // but can no longer reach the API.
      if (usesAuthProxy(config.auth) && tty) {
        const { stdout } = await dockerExec([
          'inspect',
          '--format',
          '{{.State.Running}}',
          spec.name,
        ]);
        if (stdout.trim() === 'true') {
          console.warn(
            chalk.yellow(
              `\nWarning: container ${spec.name} is still running, but its auth proxy has stopped, so API calls from it will fail. Run 'ccpod down' to stop it.`,
            ),
          );
        }
      }

      if (tty && !args.resume && config.state === 'persistent') {
        const profileFlag = args.profile ? ` --profile ${args.profile}` : '';
        console.log(
          chalk.dim(
            `\nTo resume a session: ccpod run${profileFlag} --resume <session-id>`,
          ),
        );
      }
      process.exit(exitCode);
    } catch (err) {
      exitWithError(err);
    }
  },
});
