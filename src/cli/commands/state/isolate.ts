import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { select } from '@inquirer/prompts';
import chalk from 'chalk';
import { defineCommand } from 'citty';
import { findProjectRoot, loadProfileConfig } from '../../../config/loader.ts';
import { computeProjectHash } from '../../../container/builder.ts';
import { listCcpodContainers } from '../../../container/list.ts';
import { getCcpodHome, getProfileDir } from '../../../profile/manager.ts';
import {
  copySharedState,
  planIsolation,
  setPerProjectIsolation,
} from '../../../profile/state-isolation.ts';
import { rejectExtraPositionals } from '../../args.ts';
import { exitWithError } from '../../errors.ts';
import { resolveProfileName } from '../../profile-arg.ts';
import { assertStateInactive } from './clear.ts';

type Choice = 'cancel' | 'copy' | 'fresh';

interface IsolateDeps {
  choose: (projectDir: string) => Promise<Choice>;
  list: typeof listCcpodContainers;
}

export async function isolateState(
  profileName: string,
  projectDir: string,
  deps: IsolateDeps,
): Promise<void> {
  const profile = loadProfileConfig(getProfileDir(profileName));
  const hash = computeProjectHash(projectDir);
  const shared = join(getCcpodHome(), 'state', profileName);
  const alreadyIsolated = profile.stateIsolation === 'per-project';
  const assertInactive = () =>
    assertStateInactive(
      profileName,
      'this profile',
      { all: true, profile: profileName },
      deps.list,
    );

  await assertInactive();
  const plan = planIsolation(profileName, hash);
  if (alreadyIsolated && plan !== 'copy') {
    console.log(
      `Profile '${profileName}' already keeps state per project${
        plan === 'project-has-state'
          ? `, and ${projectDir} has its own (to replace it with the shared one, run 'ccpod state clear' there first)`
          : '; there is no shared history left to copy'
      }. Nothing to do.`,
    );
    return;
  }
  const choice = plan === 'copy' ? await deps.choose(projectDir) : 'fresh';
  if (choice === 'cancel') {
    console.log('Aborted.');
    return;
  }
  if (choice === 'copy') {
    await copySharedState(profileName, hash, projectDir, assertInactive);
    console.log(
      chalk.green(`✓ Copied the shared history to ${chalk.cyan(projectDir)}`),
    );
  } else if (plan === 'project-has-state') {
    console.log(`${projectDir} keeps the history it already has of its own.`);
  }
  if (!alreadyIsolated) {
    await assertInactive();
    setPerProjectIsolation(profileName);
    console.log(
      chalk.green(
        `✓ Profile '${profileName}' now keeps state per project (stateIsolation: per-project)`,
      ),
    );
  }
  if (plan !== 'nothing-shared') {
    console.log(
      chalk.dim(
        `The shared history is still in ${shared}. To copy it to another project too, run 'ccpod state isolate' there before its first session. To undo, set stateIsolation: per-profile in profile.yml.`,
      ),
    );
  }
}

export default defineCommand({
  args: {
    fresh: {
      default: false,
      description: 'Copy no history: every project starts empty',
      type: 'boolean',
    },
    profile: { description: 'Profile name', type: 'string' },
    project: {
      description:
        'Project directory that gets a copy of the shared history (default: the current one)',
      type: 'string',
    },
    yes: {
      alias: ['y'],
      default: false,
      description: 'Copy without asking',
      type: 'boolean',
    },
  },
  meta: {
    description:
      'Keep the state of a profile per project instead of shared by all of them',
    name: 'isolate',
  },
  async run({ args }) {
    rejectExtraPositionals(args);
    const profileName = resolveProfileName(args.profile);
    try {
      if (args.fresh && args.project) {
        throw new Error('--fresh and --project are mutually exclusive');
      }
      const dir = resolve(args.project ?? process.cwd());
      if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`Project directory not found: ${dir}`);
      }
      await isolateState(profileName, findProjectRoot(dir), {
        choose: async (projectDir) => {
          if (args.fresh) {
            return 'fresh';
          }
          if (args.yes) {
            return 'copy';
          }
          if (!process.stdin.isTTY) {
            throw new Error(
              'Choosing where the shared history goes needs a terminal. Pass --yes to copy it to this project, or --fresh to copy it nowhere.',
            );
          }
          return select<Choice>({
            choices: [
              { name: `Copy it to ${projectDir}`, value: 'copy' },
              { name: 'Copy it nowhere; start empty', value: 'fresh' },
              { name: 'Cancel', value: 'cancel' },
            ],
            message: `Profile '${profileName}' has one history for all its projects, and ccpod cannot tell which project a conversation belongs to. The original is kept either way. What should this project get?`,
          });
        },
        list: listCcpodContainers,
      });
    } catch (err) {
      exitWithError(err);
    }
  },
});
