import chalk from 'chalk';
import { defineCommand } from 'citty';
import { findProjectRoot, loadProfileConfig } from '../../../config/loader.ts';
import {
  isVolumeInUse,
  listPluginsVolumes,
  projectVolumeName,
} from '../../../plugins/profile-volumes.ts';
import { listVolumeEntries, volumeExists } from '../../../plugins/volume.ts';
import { getProfileDir } from '../../../profile/manager.ts';
import { rejectExtraPositionals } from '../../args.ts';
import { resolveProfileName } from '../../profile-arg.ts';

async function visibleEntries(volume: string): Promise<string[]> {
  const entries = await listVolumeEntries(volume, '/plugins');
  return entries.filter((e) => !e.startsWith('.'));
}

function printEntries(entries: string[]): void {
  if (entries.length === 0) {
    console.log('No plugins installed yet.');
    return;
  }
  for (const entry of entries) {
    console.log(`  ${entry}`);
  }
  console.log(chalk.dim(`\n${entries.length} plugin(s)`));
}

export default defineCommand({
  args: {
    all: {
      default: false,
      description:
        'List every plugins volume of the profile, not only the one of this project',
      type: 'boolean',
    },
    json: { default: false, description: 'Output as JSON', type: 'boolean' },
    profile: {
      description: "Profile name (default: from .ccpod.yml or 'default')",
      type: 'string',
    },
  },
  meta: {
    description: 'List the plugins installed for a project',
    name: 'list',
  },
  async run({ args }) {
    rejectExtraPositionals(args);
    const profileName = resolveProfileName(args.profile);
    const profile = loadProfileConfig(getProfileDir(profileName));
    const projectDir = findProjectRoot(process.cwd());
    const volumeFailed = (volume: string) => {
      const say = args.json ? console.error : console.log;
      say(
        chalk.yellow(
          'Could not inspect volume (is Docker running with alpine image available?).',
        ),
      );
      say(
        chalk.dim(
          `Manual inspect: docker run --rm -v ${volume}:/p alpine ls /p`,
        ),
      );
      process.exitCode = 1;
    };

    if (args.all) {
      const volumes = [];
      for (const volume of await listPluginsVolumes(profileName)) {
        try {
          volumes.push({
            ...volume,
            plugins: await visibleEntries(volume.name),
          });
        } catch {
          volumeFailed(volume.name);
          return;
        }
      }
      if (args.json) {
        console.log(
          JSON.stringify({
            profile: profileName,
            volumes: volumes.map((v) => ({
              inUse: isVolumeInUse(v, profile),
              plugins: v.plugins,
              project: v.projectPath ?? null,
              volume: v.name,
            })),
          }),
        );
        return;
      }
      if (volumes.length === 0) {
        console.log(`No plugins volumes for profile '${profileName}'.`);
      }
      for (const v of volumes) {
        const owner = v.projectHash
          ? (v.projectPath ?? 'unknown project')
          : 'shared by all projects';
        const unused = isVolumeInUse(v, profile)
          ? ''
          : `; not used with pluginIsolation: ${profile.pluginIsolation}`;
        console.log(
          chalk.bold(`\n${owner}`) + chalk.dim(` (${v.name}${unused})`),
        );
        printEntries(v.plugins);
      }
      return;
    }

    const volName = projectVolumeName(profileName, profile, projectDir);
    if (!(await volumeExists(volName))) {
      if (args.json) {
        console.log(
          JSON.stringify({
            plugins: [],
            profile: profileName,
            volume: volName,
          }),
        );
        return;
      }
      console.log(
        profile.pluginIsolation === 'per-project'
          ? `No plugins volume for profile '${profileName}' in ${projectDir}. 'ccpod run' creates it; --all lists those of other projects.`
          : `No plugins volume for profile '${profileName}'. Run 'ccpod run' to create it.`,
      );
      return;
    }

    if (!args.json) {
      console.log(chalk.dim(`Volume: ${volName}\n`));
    }
    let plugins: string[];
    try {
      plugins = await visibleEntries(volName);
    } catch {
      volumeFailed(volName);
      return;
    }
    if (args.json) {
      console.log(
        JSON.stringify({ plugins, profile: profileName, volume: volName }),
      );
      return;
    }
    printEntries(plugins);
  },
});
