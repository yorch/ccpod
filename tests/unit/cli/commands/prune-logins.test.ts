import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Containers as [profile, project hash, state].
let containers: [string, string, string][] = [];
let dockerFails = false;

const dockerExecMock = mock(async (argv: string[]) => {
  if (argv[0] !== 'ps') {
    return { exitCode: 0, stderr: '', stdout: '' };
  }
  const profile = argv
    .find((a) => a.startsWith('label=ccpod.profile='))
    ?.split('=')[2];
  return {
    exitCode: dockerFails ? 1 : 0,
    stderr: dockerFails ? 'down' : '',
    stdout: containers
      .filter(([name]) => !profile || name === profile)
      .map(([name, hash, state], i) =>
        [`id${i}`, `c${i}`, state, 'img', state, name, hash, ''].join('\t'),
      )
      .join('\n'),
  };
});
mock.module('../../../../src/runtime/docker.ts', () => ({
  dockerExec: dockerExecMock,
  dockerSpawn: mock(async () => 0),
}));

const confirmMock = mock(async (_opts: { message: string }) => true);
mock.module('@inquirer/prompts', () => ({ confirm: confirmMock }));

const { default: pruneCommand } = await import(
  '../../../../src/cli/commands/prune.ts'
);
const { recordProject } = await import(
  '../../../../src/profile/project-logins.ts'
);
const { computeProjectHash } = await import(
  '../../../../src/container/builder.ts'
);

let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ccpod-prune-logins-')));
  process.env.CCPOD_TEST_DIR = home;
  // An empty parent could be the mount point of a drive.
  mkdirSync(join(home, 'code', 'other'), { recursive: true });
  containers = [];
  dockerFails = false;
  confirmMock.mockClear();
});

afterEach(() => {
  delete process.env.CCPOD_TEST_DIR;
  rmSync(home, { force: true, recursive: true });
});

const creds = (profile: string) => join(home, 'credentials', profile);
const saved = (profile: string) => readdirSync(creds(profile)).sort();
const records = (profile: string) =>
  readdirSync(join(home, 'projects', profile)).sort();
const common = (profile: string) =>
  JSON.parse(readFileSync(join(creds(profile), '.claude.json'), 'utf8'));
const filesOf = (hash: string) => [
  `.claude.${hash}.json`,
  `.credentials.${hash}.json`,
];

/** A project that ran with each profile and saved something of its own. */
function project(
  name: string,
  { gone = true, profiles = ['work'], record = true } = {},
): string {
  const dir = join(home, 'code', name);
  mkdirSync(dir, { recursive: true });
  const hash = computeProjectHash(dir);
  for (const profile of profiles) {
    mkdirSync(creds(profile), { recursive: true });
    for (const file of filesOf(hash)) {
      writeFileSync(join(creds(profile), file), '{}');
    }
    const path = join(creds(profile), '.claude.json');
    const content = existsSync(path)
      ? common(profile)
      : { ccpodProjects: {}, oauthAccount: { id: 1 } };
    content.ccpodProjects[hash] = { '/workspace': { mcpServers: { name } } };
    writeFileSync(path, JSON.stringify(content), { mode: 0o600 });
    if (record) {
      recordProject(profile, dir);
    }
  }
  if (gone) {
    rmSync(dir, { recursive: true });
  }
  return hash;
}

async function prune(args: Record<string, unknown> = {}): Promise<string> {
  const lines: string[] = [];
  const spies = [
    spyOn(console, 'log').mockImplementation((s) => void lines.push(String(s))),
    spyOn(process.stdout, 'write').mockImplementation((s) => {
      lines.push(String(s));
      return true;
    }),
  ];
  try {
    await pruneCommand.run?.({
      args: { 'dry-run': false, force: true, profile: undefined, ...args },
      rawArgs: [],
    } as never);
  } finally {
    for (const spy of spies) {
      spy.mockRestore();
    }
  }
  return lines.join('\n');
}

describe('ccpod prune: saved logins', () => {
  it('removes those of deleted projects and nothing else', async () => {
    const gone = project('gone');
    const here = project('here', { gone: false });
    const old = project('old', { record: false });
    writeFileSync(join(creds('work'), `.claude.${gone}.json.invalid`), 'x');
    for (const file of ['.credentials.json', 'api-key', `x.${gone}.json`]) {
      writeFileSync(join(creds('work'), file), 'keep');
    }

    const output = await prune();

    expect(output).toContain(join(home, 'code', 'gone'));
    expect(output).toContain('logins of 1 project(s) with no recorded path');
    expect(saved('work')).toEqual(
      [
        ...filesOf(here),
        ...filesOf(old),
        '.claude.json',
        '.credentials.json',
        'api-key',
        `x.${gone}.json`,
      ].sort(),
    );
    expect(records('work')).toEqual([here]);
    expect(Object.keys(common('work').ccpodProjects).sort()).toEqual(
      [here, old].sort(),
    );
    expect(common('work').oauthAccount).toEqual({ id: 1 });
    expect(statSync(join(creds('work'), '.claude.json')).mode & 0o777).toBe(
      0o600,
    );
  });

  it('only lists them with --dry-run, and only of the given profile', async () => {
    const gone = project('gone', { profiles: ['work', 'home'] });
    const before = saved('work');
    expect(await prune({ 'dry-run': true, force: false })).toContain(
      '2 deleted project(s) with saved logins',
    );
    expect(confirmMock).not.toHaveBeenCalled();
    expect(saved('work')).toEqual(before);
    expect(records('work')).toEqual([gone]);

    await prune({ profile: 'work' });
    expect(saved('work')).toEqual(['.claude.json']);
    expect(saved('home')).toEqual(before);
    expect(records('home')).toEqual([gone]);
  });

  it('asks first without --force', async () => {
    project('gone');
    const before = saved('work');
    confirmMock.mockImplementationOnce(async () => false);
    expect(await prune({ force: false })).toContain('Skipped logins');
    expect(saved('work')).toEqual(before);
    await prune({ force: false });
    expect(saved('work')).toEqual(['.claude.json']);
  });

  it('keeps those of a project in use, also if it starts meanwhile', async () => {
    const gone = project('gone');
    const before = saved('work');
    containers = [['work', gone, 'running']];
    await prune();
    expect(saved('work')).toEqual(before);
    expect(records('work')).toEqual([gone]);

    containers = [];
    confirmMock.mockImplementationOnce(async () => {
      containers = [['work', gone, 'running']];
      return true;
    });
    expect(await prune({ force: false })).toContain('in use again');
    expect(saved('work')).toEqual(before);

    containers = [];
    confirmMock.mockImplementationOnce(async () => {
      mkdirSync(join(home, 'code', 'gone'));
      return true;
    });
    expect(await prune({ force: false })).toContain('in use again');
    expect(saved('work')).toEqual(before);
  });

  it('leaves the common file alone while the profile has a session, and finishes later', async () => {
    const gone = project('gone');
    containers = [['work', 'aaaaaaaaaaaaaaaa', 'running']];
    expect(await prune()).toContain("Run 'ccpod prune' again");
    expect(saved('work')).toEqual(['.claude.json']);
    expect(common('work').ccpodProjects).toHaveProperty(gone);
    expect(records('work')).toEqual([gone]);

    containers = [];
    await prune();
    expect(common('work').ccpodProjects).toEqual({});
    expect(records('work')).toEqual([]);
  });

  it('does not follow or remove links', async () => {
    const gone = project('gone');
    const outside = join(home, 'outside.json');
    writeFileSync(outside, readFileSync(join(creds('work'), '.claude.json')));
    const content = readFileSync(outside, 'utf8');
    for (const file of ['.claude.json', `.claude.${gone}.json`]) {
      rmSync(join(creds('work'), file));
      symlinkSync(outside, join(creds('work'), file));
    }
    symlinkSync(creds('work'), creds('linked'));
    await prune();
    expect(saved('work')).toEqual([`.claude.${gone}.json`, '.claude.json']);
    expect(readFileSync(outside, 'utf8')).toBe(content);
  });

  it('does not believe a record that does not match its hash', async () => {
    const here = project('here', { gone: false });
    writeFileSync(
      join(home, 'projects', 'work', here),
      join(home, 'code', 'other'),
    );
    const before = saved('work');
    expect(await prune()).toContain('no recorded path');
    expect(saved('work')).toEqual(before);
    // The next run repairs it.
    recordProject('work', join(home, 'code', 'here'));
    expect(await prune()).not.toContain('no recorded path');
  });

  it('keeps those of a project on an unmounted drive', async () => {
    const gone = project('gone');
    rmSync(join(home, 'code'), { recursive: true });
    await prune();
    expect(saved('work')).toEqual(expect.arrayContaining(filesOf(gone)));
    expect(records('work')).toEqual([gone]);
  });

  it('keeps and names what may be on an unmounted drive', async () => {
    const hash = project('gone');
    rmSync(join(home, 'code', 'other'), { recursive: true });
    const before = saved('work');
    const output = await prune();
    expect(output).toContain('Kept what 1 project(s) left behind');
    expect(output).toContain(join(home, 'code', 'gone'));
    expect(saved('work')).toEqual(before);
    expect(records('work')).toEqual([hash]);
  });

  it('forgets a deleted project that saved nothing', async () => {
    const dir = join(home, 'code', 'empty');
    mkdirSync(dir, { recursive: true });
    recordProject('work', dir);
    rmSync(dir, { recursive: true });
    await prune({ 'dry-run': true });
    expect(records('work')).toHaveLength(1);
    expect(await prune()).toContain('No saved logins of deleted projects');
    expect(records('work')).toEqual([]);
  });

  it('removes nothing and fails if Docker stops answering', async () => {
    project('gone');
    const before = saved('work');
    confirmMock.mockImplementationOnce(async () => {
      dockerFails = true;
      return true;
    });
    const error = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await prune({ force: false });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = 0;
      error.mockRestore();
    }
    expect(saved('work')).toEqual(before);
  });
});
