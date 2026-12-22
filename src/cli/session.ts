import chalk from 'chalk';
import { findProjectRoot } from '../config/loader.ts';
import { buildContainerSpec } from '../container/builder.ts';
import { findRunningShellTarget, shellContainer } from '../container/runner.ts';
import { withAuthProxy } from './auth-proxy.ts';
import { setupContainer } from './commands/_setup.ts';
import { installSignalForwarding } from './signals.ts';

export interface SessionArgs {
  env?: string[];
  profile?: string;
  rebuild?: boolean;
  /** Join this `run --session` container instead of the default one. */
  session?: string;
  /** False when the user passed --no-state. */
  state?: boolean;
}

/**
 * Run `cmd` (default: an interactive bash) in the project's container:
 * `docker exec` into the running session if there is one, otherwise a container
 * of its own that is removed afterwards. Returns the command's exit code.
 */
export async function runSession(
  args: SessionArgs,
  cmd?: string[],
  tty = true,
): Promise<number> {
  const cwd = process.cwd();
  const projectDir = findProjectRoot(cwd);
  if (projectDir !== cwd) {
    console.error(chalk.dim(`Project: ${projectDir}`));
  }
  console.log(chalk.dim('Loading config...'));

  const { config, networkName } = await setupContainer(
    {
      // The container may be running already, or the command not need Claude.
      allowMissingAuth: true,
      claudeArgs: [],
      envArgs: args.env ?? [],
      noState: args.state === false,
      profile: args.profile,
      rebuild: args.rebuild,
    },
    projectDir,
  );

  const specOpts = {
    cwd,
    mode: 'shell' as const,
    stdin: true,
    ...(cmd ? { cmd } : {}),
    ...(args.session ? { session: args.session } : {}),
  };
  const baseSpec = buildContainerSpec(
    config,
    projectDir,
    tty,
    networkName,
    specOpts,
  );
  // Install before target inspection so cancellation cannot slip through the
  // inspect/create gap. Reused containers discard this signal and are never
  // stopped by a shell/exec caller.
  let forwarding: ReturnType<typeof installSignalForwarding> | undefined =
    installSignalForwarding();
  let reuse: string | null;
  try {
    reuse = await findRunningShellTarget(baseSpec);
  } catch (error) {
    forwarding.detach();
    throw error;
  }
  if (args.session && !reuse) {
    forwarding.detach();
    throw new Error(
      `Session '${args.session}' is not running. Start it with: ccpod run --session ${args.session}`,
    );
  }
  if (reuse) {
    const cancelled = forwarding.signal.aborted;
    forwarding.detach();
    forwarding = undefined;
    if (cancelled) {
      throw new Error('Container startup cancelled');
    }
  }

  if (
    reuse &&
    ((args.env?.length ?? 0) > 0 || args.state === false || args.rebuild)
  ) {
    console.error(
      chalk.yellow(
        `Warning: attaching to the running container ${reuse}; --env, --no-state and --rebuild only apply to a newly started container and were ignored.`,
      ),
    );
  }

  try {
    return await withAuthProxy(config, !reuse, async (proxy) => {
      const spec = proxy
        ? buildContainerSpec(config, projectDir, tty, networkName, {
            ...specOpts,
            proxy,
          })
        : baseSpec;
      console.log(chalk.dim('Starting container...'));
      return shellContainer(spec, undefined, forwarding?.signal, {
        // The target found above may be gone by now. Fail then, rather than
        // start a container without signal handling or an auth proxy.
        allowCreate: !reuse,
      });
    });
  } finally {
    forwarding?.detach();
  }
}
