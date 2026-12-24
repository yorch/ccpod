import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { confirm, input, select } from '@inquirer/prompts';
import chalk from 'chalk';
import { defineCommand } from 'citty';
import { parseDocument, parse as parseYaml } from 'yaml';
import { getConfigSourceDir } from '../../../config/loader.ts';
import { profileConfigSchema } from '../../../config/schema.ts';
import {
  describeSource,
  detectSource,
  fetchProfileYaml,
  summarizeProfileRisks,
} from '../../../profile/installer.ts';
import {
  ensureCcpodDirs,
  getProfileDir,
  profileExists,
  retireConfigDir,
} from '../../../profile/manager.ts';
import { exitWithError } from '../../errors.ts';

const NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

// Without a TTY a prompt never resolves and the process exits 0, having
// installed nothing.
function assertCanPrompt(): void {
  if (!process.stdin.isTTY) {
    exitWithError(
      new Error(
        'This profile needs confirmation, which requires a terminal. Review it, then pass --yes.',
      ),
    );
  }
}

export default defineCommand({
  args: {
    source: {
      description:
        'Profile source: git URL, raw HTTPS URL, file path, or base64 string',
      type: 'positional',
    },
    yes: {
      alias: ['y', 'force'],
      default: false,
      description: 'Skip confirmation prompts for remote sources',
      type: 'boolean',
    },
  },
  meta: {
    description:
      'Install a profile from a URL, git repo, file, or base64 string',
    name: 'install',
  },
  async run({ args }) {
    if (!args.source) {
      exitWithError(new Error('Source required.'));
    }

    let source: ReturnType<typeof detectSource>;
    try {
      source = detectSource(args.source);
    } catch (err) {
      exitWithError(err);
    }

    if (!args.yes && (source.type === 'git' || source.type === 'url')) {
      console.log(
        `About to fetch a profile from ${chalk.bold(describeSource(source))}.`,
      );
      console.log(
        chalk.yellow(
          '  Profiles can declare init scripts, sidecar images, and a git config repo, which can change later and add init commands, sidecars and plugins of its own. They run on every ccpod run.',
        ),
      );
      console.log(
        chalk.yellow('  Only install profiles from sources you trust.'),
      );
      assertCanPrompt();
      const ok = await confirm({ default: false, message: 'Continue?' });
      if (!ok) {
        console.log('Aborted.');
        return;
      }
    }

    console.log(chalk.dim(`Fetching profile (${source.type})...`));

    let yaml: string;
    try {
      yaml = await fetchProfileYaml(source);
    } catch (err) {
      exitWithError(
        new Error(
          `Failed to fetch profile: ${err instanceof Error ? err.message : err}`,
        ),
      );
    }

    let parsed: unknown;
    try {
      parsed = parseYaml(yaml);
    } catch {
      exitWithError(new Error('Invalid YAML in profile source.'));
    }

    const result = profileConfigSchema.safeParse(parsed);
    if (!result.success) {
      exitWithError(result.error);
    }

    // Show what the profile can do before it is written — for every source
    // type, since a pasted base64 blob or local file can be just as hostile.
    const risks = summarizeProfileRisks(result.data);
    if (risks.length > 0) {
      console.log(chalk.bold('\nThis profile:'));
      for (const line of risks) {
        console.log(
          chalk.yellow(line.startsWith('    ') ? line : `  - ${line}`),
        );
      }
      if (!args.yes) {
        assertCanPrompt();
        const ok = await confirm({
          default: false,
          message: 'Install this profile?',
        });
        if (!ok) {
          console.log('Aborted.');
          return;
        }
      }
    }

    let profileName = result.data.name;
    let overwriting = false;

    if (profileExists(profileName) && !process.stdin.isTTY) {
      exitWithError(
        new Error(
          `Profile '${profileName}' already exists. Run 'ccpod profile delete ${profileName}' first, or install from a terminal to overwrite or rename it.`,
        ),
      );
    }

    if (profileExists(profileName)) {
      const action = (await select({
        choices: [
          { name: 'Overwrite existing profile', value: 'overwrite' },
          { name: 'Install with a different name', value: 'rename' },
          { name: 'Cancel', value: 'cancel' },
        ],
        message: `Profile ${chalk.cyan(profileName)} already exists. What would you like to do?`,
      })) as 'cancel' | 'overwrite' | 'rename';

      if (action === 'cancel') {
        console.log('Aborted.');
        return;
      }

      if (action === 'overwrite') {
        overwriting = true;
      }

      if (action === 'rename') {
        profileName = await input({
          message: 'New profile name:',
          validate: (v: string) => {
            if (!NAME_RE.test(v)) {
              return 'Name may only contain letters, digits, hyphens, and underscores (max 64 chars)';
            }
            if (profileExists(v)) {
              return `Profile '${v}' already exists`;
            }
            return true;
          },
        });
      }
    }

    // If name changed, update the name field in YAML preserving other content
    let finalYaml = yaml;
    if (profileName !== result.data.name) {
      const doc = parseDocument(yaml);
      doc.set('name', profileName);
      finalYaml = doc.toString();
    }

    ensureCcpodDirs();
    const profileDir = getProfileDir(profileName);
    mkdirSync(profileDir, { mode: 0o700, recursive: true });

    if (overwriting) {
      // Clear stale config/ so git-sync doesn't keep pulling from the old remote
      // (a local profile keeps using whatever is already in there).
      const backup =
        result.data.config.source === 'git' ||
        existsSync(join(profileDir, 'config', '.git'))
          ? retireConfigDir(profileDir)
          : undefined;
      if (backup) {
        console.log(chalk.dim(`  Previous local config kept at ${backup}`));
      }
    }

    const profileYmlPath = join(profileDir, 'profile.yml');
    writeFileSync(profileYmlPath, finalYaml, { encoding: 'utf8', mode: 0o600 });
    // mode option only applies on file creation; chmod explicitly to handle overwrites
    chmodSync(profileYmlPath, 0o600);

    if (result.data.config?.source === 'local') {
      mkdirSync(join(profileDir, 'config'), { mode: 0o700, recursive: true });
      const configDir = getConfigSourceDir(result.data, profileDir);
      console.warn(
        chalk.yellow(
          '  Warning: this profile uses a local config directory which is not part of the installed profile.',
        ),
      );
      console.warn(
        chalk.yellow(
          `  Manually populate ${configDir} or change the profile's config.source to "git".`,
        ),
      );
    }

    console.log(chalk.green(`✓ Profile ${chalk.cyan(profileName)} installed.`));
    console.log(chalk.dim(`  Run: ccpod run --profile ${profileName}`));
  },
});
