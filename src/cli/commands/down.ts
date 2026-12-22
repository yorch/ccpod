import chalk from 'chalk';
import { defineCommand } from 'citty';
import { findProjectRoot } from '../../config/loader.ts';
import { computeProjectHash } from '../../container/builder.ts';
import { isActiveState, listCcpodContainers } from '../../container/list.ts';
import {
  removeSidecarNetwork,
  sidecarNetworkName,
} from '../../container/sidecars.ts';
import { dockerExec } from '../../runtime/docker.ts';
import { isGoneOrGoing } from '../../runtime/docker-errors.ts';
import { rejectExtraPositionals } from '../args.ts';
import { exitWithError } from '../errors.ts';
import { validateProfileArg, validateSessionArg } from '../validate.ts';

export default defineCommand({
  args: {
    all: {
      default: false,
      description: 'Stop all ccpod containers on this machine',
      type: 'boolean',
    },
    force: {
      alias: ['y', 'yes'],
      default: false,
      description: 'Skip the --all confirmation',
      type: 'boolean',
    },
    profile: { description: 'Limit to a specific profile', type: 'string' },
    session: {
      description:
        'Stop only the session of this name (run --session); keeps sidecars',
      type: 'string',
    },
  },
  meta: {
    description: 'Stop and remove ccpod containers for the current project',
    name: 'down',
  },
  async run({ args }) {
    rejectExtraPositionals(args);
    const currentProjectHash = computeProjectHash(
      findProjectRoot(process.cwd()),
    );

    validateProfileArg(args.profile);
    validateSessionArg(args.session);

    let rows: Awaited<ReturnType<typeof listCcpodContainers>>;
    try {
      rows = await listCcpodContainers({
        all: true,
        ...(args.profile ? { profile: args.profile } : {}),
        ...(args.session ? { session: args.session } : {}),
        ...(args.all ? {} : { project: currentProjectHash }),
      });
    } catch (err) {
      exitWithError(err);
    }

    if (rows.length === 0) {
      console.log(
        `No ccpod containers found${args.session ? ` for session '${args.session}'` : ''}${args.all ? '.' : ' for this project.'}`,
      );
      return;
    }

    const others = rows.filter(
      (row) => row.project !== currentProjectHash && isActiveState(row.state),
    );
    if (others.length > 0 && !args.force && process.stdin.isTTY) {
      console.log('Still running for other projects:');
      for (const row of others) {
        console.log(
          `  ${chalk.cyan(row.name)}${row.workdir ? chalk.dim(` ${row.workdir}`) : ''}`,
        );
      }
      const { confirm } = await import('@inquirer/prompts');
      const ok = await confirm({
        default: false,
        message: `Stop ${others.length === 1 ? 'it' : `all ${others.length}`} as well?`,
      });
      if (!ok) {
        console.log('Aborted.');
        return;
      }
    }

    const networks = new Map<string, { profile: string; project: string }>();

    for (const row of rows) {
      if (row.project && row.profile) {
        networks.set(sidecarNetworkName(row.profile, row.project), {
          profile: row.profile,
          project: row.project,
        });
      }
      const displayName = row.name || row.id.slice(0, 12);
      // `.State` is the machine-readable lifecycle field: running, paused,
      // restarting, exited, created, dead, removing. Anything other than
      // "exited", "created", "dead", or "" still needs a stop before rm.
      const needsStop =
        row.state !== '' &&
        row.state !== 'exited' &&
        row.state !== 'created' &&
        row.state !== 'dead';

      if (needsStop) {
        process.stdout.write(`Stopping ${chalk.cyan(displayName)}... `);
        const stopResult = await dockerExec(['stop', '-t', '5', row.id]);
        if (stopResult.exitCode !== 0) {
          if (isGoneOrGoing(stopResult.stderr)) {
            console.log(chalk.dim('already gone'));
            continue;
          }
          console.log(chalk.red('failed'));
          console.error(`  ${stopResult.stderr}`);
          process.exitCode = 1;
          continue;
        }
        console.log(chalk.green('done'));
      }

      process.stdout.write(`Removing ${chalk.cyan(displayName)}... `);
      let rmResult = await dockerExec(['rm', row.id]);
      if (rmResult.exitCode !== 0 && /running/i.test(rmResult.stderr)) {
        // It was listed as created, and has started since.
        await dockerExec(['stop', '-t', '5', row.id]);
        rmResult = await dockerExec(['rm', row.id]);
      }
      if (rmResult.exitCode !== 0) {
        if (isGoneOrGoing(rmResult.stderr)) {
          console.log(chalk.dim('already gone'));
        } else {
          console.log(chalk.red('failed'));
          console.error(`  ${rmResult.stderr}`);
          process.exitCode = 1;
        }
      } else {
        console.log(chalk.green('done'));
      }
    }

    // Drop a sidecar network once no container of its project and profile is
    // left (one may have failed to stop, or just been started).
    for (const [network, filter] of networks) {
      let remaining: Awaited<ReturnType<typeof listCcpodContainers>>;
      try {
        remaining = await listCcpodContainers({ all: true, ...filter });
      } catch {
        // Unknown is not "none": leave it for `ccpod prune`.
        continue;
      }
      // A one-off container removes itself, which can still be under way.
      if (remaining.every((c) => c.state === 'removing')) {
        await removeSidecarNetwork(network).catch(() => {});
      }
    }
  },
});
