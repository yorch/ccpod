import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import chalk from 'chalk';
import { defineCommand } from 'citty';
import { loadProfileConfig } from '../../config/loader.ts';
import { NETWORK_PREFIX } from '../../constants.ts';
import { LABEL_PROFILE, LABEL_PROJECT } from '../../container/builder.ts';
import { isActiveState, listCcpodContainers } from '../../container/list.ts';
import {
  listPluginsVolumes,
  type PluginsVolume,
} from '../../plugins/profile-volumes.ts';
import { removeVolume } from '../../plugins/volume.ts';
import {
  getCcpodHome,
  getProfileDir,
  isProjectGone,
  PROJECT_MARKER_FILE,
  profileExists,
  projectStatus,
} from '../../profile/manager.ts';
import {
  listProjectLogins,
  type ProjectLogins,
  removeProjectLogins,
} from '../../profile/project-logins.ts';
import { dockerExec } from '../../runtime/docker.ts';
import { isGoneOrGoing } from '../../runtime/docker-errors.ts';
import { printable, printableLine } from '../../util/printable.ts';
import { rejectExtraPositionals } from '../args.ts';
import { exitWithError, formatCliError } from '../errors.ts';
import { validateProfileArg } from '../validate.ts';

const CLEANUP_DOCS =
  'https://ccpod.brnby.com/reference/storage/#remove-what-a-deleted-project-left';
const PROJECT_HASH_RE = /^[a-f0-9]{16}$/;

async function listOrphanedNetworks(): Promise<string[]> {
  const { exitCode, stdout, stderr } = await dockerExec([
    'network',
    'ls',
    '--filter',
    `name=${NETWORK_PREFIX}`,
    '--format',
    '{{.Name}}',
  ]);
  if (exitCode !== 0) {
    console.warn(`Warning: docker network ls failed: ${printable(stderr)}`);
    return [];
  }
  const names = stdout
    .split('\n')
    .map((s) => s.trim())
    .filter((n) => n.startsWith(NETWORK_PREFIX));

  const orphaned: string[] = [];
  for (const name of names) {
    const {
      exitCode: inspectCode,
      stdout: inspect,
      stderr: inspectErr,
    } = await dockerExec([
      'network',
      'inspect',
      '-f',
      '{{json .Containers}}',
      name,
    ]);
    if (inspectCode !== 0) {
      // Skip networks we can't inspect — treat as in-use to avoid accidental removal.
      console.warn(
        `Warning: could not inspect network ${name}: ${printable(inspectErr)}`,
      );
      continue;
    }
    // Empty container map means no endpoints attached. Docker returns `{}`,
    // but Podman or non-bridge networks may return `null` or `<no value>`.
    const trimmed = inspect.trim();
    if (
      trimmed === '{}' ||
      trimmed === '' ||
      trimmed === 'null' ||
      trimmed === '<no value>'
    ) {
      orphaned.push(name);
    }
  }
  return orphaned;
}

interface VolumeScan {
  // Shared volumes that an existing profile no longer uses. They may hold
  // plugins the user installed by hand, so they are reported, never deleted.
  kept: PluginsVolume[];
  orphaned: PluginsVolume[];
}

async function scanVolumes(
  ignored: Set<string>,
  unreachable: Set<string>,
  profile?: string,
): Promise<VolumeScan> {
  const result: VolumeScan = { kept: [], orphaned: [] };
  let volumes: PluginsVolume[];
  try {
    volumes = await listPluginsVolumes(profile);
  } catch (err) {
    console.warn(`Warning: ${formatCliError(err)}`);
    return result;
  }
  for (const volume of volumes) {
    // Only a volume whose profile or project is gone from disk is orphaned. Not
    // even --profile overrides this: step 1 of prune removes that profile's
    // stopped containers, which would make a volume it needs look unreferenced.
    const status = volume.projectPath
      ? projectStatus(volume.projectPath)
      : 'there';
    if (profileExists(volume.profile) && status !== 'gone') {
      if (volume.projectPath && status === 'unreachable') {
        unreachable.add(volume.projectPath);
      }
      if (!volume.projectHash && !usesSharedVolume(volume.profile)) {
        result.kept.push(volume);
      }
      continue;
    }
    // Check if ANY container references this volume (not just ccpod-labeled
    // ones — a non-ccpod container could still be mounting it).
    const {
      exitCode: refCode,
      stdout: refs,
      stderr: refErr,
    } = await dockerExec([
      'ps',
      '-a',
      '-q',
      '--filter',
      `volume=${volume.name}`,
    ]);
    if (refCode !== 0) {
      // Can't determine if the volume is in use — skip it to avoid accidental removal.
      console.warn(
        `Warning: could not check volume references for ${volume.name}: ${printable(refErr)}`,
      );
      continue;
    }
    if (refs.split(/\s+/).some((id) => id !== '' && !ignored.has(id))) {
      continue;
    }
    result.orphaned.push(volume);
  }
  return result;
}

function usesSharedVolume(profileName: string): boolean {
  try {
    const profile = loadProfileConfig(getProfileDir(profileName));
    return profile.pluginIsolation === 'per-profile';
  } catch {
    // An invalid profile.yml says nothing about it.
    return true;
  }
}

/** `<profile>/<project hash>` of every container (docker unreachable => throw). */
async function listProjectsInUse(
  ignored: Set<string>,
  profile?: string,
): Promise<Set<string>> {
  const containers = await listCcpodContainers({
    all: true,
    ...(profile ? { profile } : {}),
  });
  return new Set(
    containers
      .filter((c) => !ignored.has(c.id))
      .map((c) => `${c.profile}/${c.project}`),
  );
}

interface OrphanedStateDir {
  path: string;
  profile: string;
  projectHash: string;
  projectPath: string;
}

interface StateScan {
  orphaned: OrphanedStateDir[];
  // Dirs with no .ccpod-project marker (created by an older ccpod): their
  // project is unknown, so they are never deleted automatically.
  unknown: number;
}

// A per-project state dir is orphaned when the project it was created for no
// longer exists on disk. Container existence is NOT evidence either way:
// containers are not run with --rm, `ccpod down` and prune step 1 remove them,
// and none of that means the user is done with the project's history.
async function scanStateDirs(
  ignored: Set<string>,
  unreachable: Set<string>,
  profile?: string,
): Promise<StateScan> {
  const stateBase = join(getCcpodHome(), 'state');
  const result: StateScan = { orphaned: [], unknown: 0 };
  if (!existsSync(stateBase)) {
    return result;
  }

  const activeKeys = await listProjectsInUse(ignored, profile);

  const profileDirs = profile
    ? [profile]
    : readdirSync(stateBase, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);

  for (const prof of profileDirs) {
    const profStateDir = join(stateBase, prof);
    if (!existsSync(profStateDir)) {
      continue;
    }
    for (const entry of readdirSync(profStateDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !PROJECT_HASH_RE.test(entry.name)) {
        continue;
      }
      if (activeKeys.has(`${prof}/${entry.name}`)) {
        continue;
      }
      const dir = join(profStateDir, entry.name);
      let projectPath: string;
      try {
        projectPath = readFileSync(
          join(dir, PROJECT_MARKER_FILE),
          'utf8',
        ).trim();
      } catch {
        result.unknown++;
        continue;
      }
      const status = projectStatus(projectPath);
      if (status !== 'gone') {
        if (status === 'unreachable') {
          unreachable.add(projectPath);
        }
        continue;
      }
      result.orphaned.push({
        path: dir,
        profile: prof,
        projectHash: entry.name,
        projectPath,
      });
    }
  }
  return result;
}

type OrphanedLogins = ProjectLogins & { projectPath: string };

interface LoginsScan {
  // Recorded, gone, and without anything saved: only the record is left.
  empty: OrphanedLogins[];
  orphaned: OrphanedLogins[];
  unknown: number;
}

// Same rules as for state dirs, for what a project saved among the logins of
// its profile.
async function scanLogins(
  ignored: Set<string>,
  unreachable: Set<string>,
  profile?: string,
): Promise<LoginsScan> {
  const inUse = await listProjectsInUse(ignored, profile);
  const result: LoginsScan = { empty: [], orphaned: [], unknown: 0 };
  for (const logins of listProjectLogins(profile)) {
    const { files, hasEntry, projectPath } = logins;
    if (inUse.has(`${logins.profile}/${logins.projectHash}`)) {
      continue;
    }
    const status = projectPath && projectStatus(projectPath);
    const saved = files.length > 0 || hasEntry;
    if (projectPath === undefined) {
      result.unknown++;
    } else if (status === 'gone') {
      result[saved ? 'orphaned' : 'empty'].push({ ...logins, projectPath });
    } else if (status === 'unreachable' && saved) {
      unreachable.add(projectPath);
    }
  }
  return result;
}

async function removeLogins(logins: OrphanedLogins): Promise<void> {
  const { profile, projectHash, projectPath } = logins;
  const label = `${profile}/${projectHash} (${printableLine(projectPath)})`;
  process.stdout.write(`  Removing ${chalk.cyan(label)}... `);
  try {
    // A session may have started since the scan.
    const containers = await listCcpodContainers({ all: true, profile });
    if (
      containers.some((c) => c.project === projectHash) ||
      !isProjectGone(projectPath)
    ) {
      console.log(chalk.dim('skipped (in use again)'));
      return;
    }
    console.log(
      removeProjectLogins(logins, containers.length === 0)
        ? chalk.green('done')
        : `${chalk.green('done')}${chalk.dim(`, except for its entry in the profile's .claude.json: other sessions of '${profile}' may be writing to it. Run 'ccpod prune' again after they end.`)}`,
    );
  } catch (err) {
    process.exitCode = 1;
    console.log(chalk.red('failed'));
    console.error(`  ${err instanceof Error ? err.message : err}`);
  }
}

export default defineCommand({
  args: {
    'dry-run': {
      default: false,
      description: 'Show what would be removed without making changes',
      type: 'boolean',
    },
    force: {
      alias: ['y', 'yes'],
      default: false,
      description: 'Skip confirmation prompt',
      type: 'boolean',
    },
    profile: {
      description: 'Restrict cleanup to a specific profile',
      type: 'string',
    },
  },
  meta: {
    description:
      'Remove stopped ccpod containers, orphaned networks, and what deleted projects left behind',
    name: 'prune',
  },
  async run({ args }) {
    rejectExtraPositionals(args);
    validateProfileArg(args.profile);

    const dryRun = args['dry-run'];
    const action = dryRun ? 'Would remove' : 'Removing';

    // --- Stopped containers ---
    let containers: Awaited<ReturnType<typeof listCcpodContainers>>;
    try {
      containers = await listCcpodContainers({
        all: true,
        ...(args.profile ? { profile: args.profile } : {}),
      });
    } catch (err) {
      // Everything below decides what to delete from docker's answer; if we
      // can't get one, stop rather than guess.
      exitWithError(err);
    }
    const staleContainers = containers.filter((c) => !isActiveState(c.state));
    // A dry run leaves them in place, but must report what a real run would
    // find once they are gone.
    const ignored = new Set(dryRun ? staleContainers.map((c) => c.id) : []);

    if (staleContainers.length > 0) {
      console.log(
        chalk.bold(`\n${staleContainers.length} stopped container(s)`),
      );
      for (const c of staleContainers) {
        const displayName = c.name || c.id.slice(0, 12);
        if (dryRun) {
          console.log(`  ${chalk.dim(action)} ${chalk.cyan(displayName)}`);
        } else {
          process.stdout.write(`  Removing ${chalk.cyan(displayName)}... `);
          const rmResult = await dockerExec(['rm', c.id]);
          if (rmResult.exitCode !== 0) {
            if (isGoneOrGoing(rmResult.stderr)) {
              console.log(chalk.dim('already gone'));
            } else {
              process.exitCode = 1;
              console.log(chalk.red('failed'));
              console.error(`  ${rmResult.stderr}`);
            }
          } else {
            console.log(chalk.green('done'));
          }
        }
      }
    } else {
      console.log(chalk.dim('\nNo stopped ccpod containers found.'));
    }

    // --- Orphaned networks ---
    // Sidecar networks are per project, not per profile, so a profile-scoped
    // prune must not touch them.
    const networks = args.profile ? [] : await listOrphanedNetworks();
    if (args.profile) {
      console.log(
        chalk.dim(
          'Skipping networks (not profile-scoped; run without --profile).',
        ),
      );
    } else if (networks.length > 0) {
      console.log(chalk.bold(`\n${networks.length} orphaned network(s)`));
      for (const name of networks) {
        if (dryRun) {
          console.log(`  ${chalk.dim(action)} ${chalk.cyan(name)}`);
        } else {
          process.stdout.write(`  Removing ${chalk.cyan(name)}... `);
          const rmResult = await dockerExec(['network', 'rm', name]);
          if (rmResult.exitCode !== 0) {
            if (/no such network|network .* not found/i.test(rmResult.stderr)) {
              console.log(chalk.dim('already gone'));
            } else {
              process.exitCode = 1;
              console.log(chalk.red('failed'));
              console.error(`  ${rmResult.stderr}`);
            }
          } else {
            console.log(chalk.green('done'));
          }
        }
      }
    } else {
      console.log(chalk.dim('No orphaned ccpod networks found.'));
    }

    // --- Unreferenced plugin volumes ---
    const unreachable = new Set<string>();
    const { kept, orphaned: volumes } = await scanVolumes(
      ignored,
      unreachable,
      args.profile,
    );
    for (const { name, profile } of kept) {
      console.log(
        chalk.dim(
          `Kept ${name}: the shared plugins of profile '${profile}', which now has them per project. To remove it: docker volume rm ${name}`,
        ),
      );
    }
    let volumeConfirmed = true;
    if (volumes.length > 0) {
      console.log(
        chalk.bold(`\n${volumes.length} unreferenced plugin volume(s)`),
      );
      if (!dryRun && !args.force) {
        const { confirm } = await import('@inquirer/prompts');
        const ok = await confirm({
          default: false,
          message: `Remove ${volumes.length} plugin volume(s)? Their profile or project no longer exists.`,
        });
        if (!ok) {
          console.log(chalk.dim('Skipped volumes.'));
        }
        volumeConfirmed = ok;
      }
      for (const v of volumeConfirmed ? volumes : []) {
        const label = v.projectPath
          ? `${v.name} (${printableLine(v.projectPath)})`
          : v.name;
        if (dryRun) {
          console.log(`  ${chalk.dim(action)} ${chalk.cyan(label)}`);
        } else {
          process.stdout.write(`  Removing ${chalk.cyan(label)}... `);
          try {
            await removeVolume(v.name);
            console.log(chalk.green('done'));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            process.exitCode = 1;
            console.log(chalk.red('failed'));
            console.error(`  ${msg}`);
          }
        }
      }
    } else {
      console.log(chalk.dim('No unreferenced plugin volumes found.'));
    }

    // --- Orphaned per-project state dirs ---
    let stateScan: StateScan;
    try {
      stateScan = await scanStateDirs(ignored, unreachable, args.profile);
    } catch (err) {
      exitWithError(err);
    }
    const stateDirs = stateScan.orphaned;
    if (stateScan.unknown > 0) {
      console.log(
        chalk.dim(
          `Kept ${stateScan.unknown} state dir(s) with no recorded project path (created by an older ccpod; they are tagged the next time their project runs).`,
        ),
      );
    }
    let stateConfirmed = true;
    if (stateDirs.length > 0) {
      console.log(chalk.bold(`\n${stateDirs.length} orphaned state dir(s)`));
      if (!dryRun && !args.force) {
        const { confirm } = await import('@inquirer/prompts');
        const ok = await confirm({
          default: false,
          message: `Remove ${stateDirs.length} orphaned state dir(s)? This deletes conversation history for projects whose directory no longer exists.`,
        });
        if (!ok) {
          console.log(chalk.dim('Skipped state dirs.'));
        }
        stateConfirmed = ok;
      }
      for (const s of stateConfirmed ? stateDirs : []) {
        const label = `${s.profile}/${s.projectHash} (${printableLine(s.projectPath)})`;
        if (dryRun) {
          console.log(`  ${chalk.dim(action)} ${chalk.cyan(label)}`);
        } else {
          // Re-check for a container with this profile+hash before removing.
          // A container may have started between the initial scan and now.
          const { exitCode: recheckCode, stdout: recheckOut } =
            await dockerExec([
              'ps',
              '-a',
              '--filter',
              `label=${LABEL_PROFILE}=${s.profile}`,
              '--filter',
              `label=${LABEL_PROJECT}=${s.projectHash}`,
              '--quiet',
            ]);
          if (recheckCode !== 0) {
            // Can't prove the state is unused — keep it.
            console.log(chalk.dim('skipped (could not check containers)'));
            continue;
          }
          if (recheckOut.trim() !== '') {
            console.log(chalk.dim('skipped (container started)'));
            continue;
          }
          process.stdout.write(`  Removing ${chalk.cyan(label)}... `);
          try {
            rmSync(s.path, { force: true, recursive: true });
            console.log(chalk.green('done'));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            process.exitCode = 1;
            console.log(chalk.red('failed'));
            console.error(`  ${msg}`);
          }
        }
      }
    } else {
      console.log(chalk.dim('No orphaned state dirs found.'));
    }

    // --- MCP servers and logins of deleted projects ---
    let loginsScan: LoginsScan;
    try {
      loginsScan = await scanLogins(ignored, unreachable, args.profile);
    } catch (err) {
      exitWithError(err);
    }
    const { empty, orphaned: logins, unknown } = loginsScan;
    if (unknown > 0) {
      console.log(
        chalk.dim(
          `Kept the MCP servers and logins of ${unknown} project(s) with no recorded path (saved with an older ccpod; the path is recorded when the project runs again). To remove those of projects you deleted: ${CLEANUP_DOCS}`,
        ),
      );
    }
    if (!dryRun) {
      for (const project of empty) {
        removeProjectLogins(project, true);
      }
    }
    if (logins.length > 0) {
      console.log(
        chalk.bold(`\n${logins.length} deleted project(s) with saved logins`),
      );
      const ok =
        dryRun ||
        args.force ||
        (await (
          await import('@inquirer/prompts')
        ).confirm({
          default: false,
          message: `Remove the MCP servers, MCP logins and settings of ${logins.length} project(s) whose directory no longer exists? The Claude login of the profile stays.`,
        }));
      if (!ok) {
        console.log(chalk.dim('Skipped logins.'));
      }
      for (const project of ok ? logins : []) {
        if (dryRun) {
          console.log(
            `  ${chalk.dim(action)} ${chalk.cyan(`${project.profile}/${project.projectHash} (${printableLine(project.projectPath)})`)}`,
          );
        } else {
          await removeLogins(project);
        }
      }
    } else {
      console.log(chalk.dim('No saved logins of deleted projects found.'));
    }

    if (unreachable.size > 0) {
      console.log(
        chalk.dim(
          `Kept what ${unreachable.size} project(s) left behind that may be on a drive that is not mounted: ${[...unreachable].map(printableLine).join(', ')}. If you deleted them: ${CLEANUP_DOCS}`,
        ),
      );
    }

    console.log(
      chalk.bold(`\n${dryRun ? 'Dry run complete.' : 'Prune complete.'}`),
    );
  },
});
