// Makes a recording fit to publish: hides private details, cuts pauses and
// writes asciicast v2. Run: bun clean-cast.mjs <recorded.cast> <clean.cast>
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { Screen } from './cast-screen.mjs';

const MAX_PAUSE = 2.5;
const MAX_BYTES = 300_000;
const MAX_SECONDS = 120;

const PATTERNS = [
  [
    'e-mail address',
    /[\w.+-]+@(?!example\.com|anthropic\.com)[\w-]+(?:\.[\w-]+)+/g,
  ],
  [
    'key or token',
    /\b(?:sk-[\w-]{8,}|gh[a-z]_\w{16,}|github_pat_\w+|xox[a-z]-[\w-]+|AKIA\w{12,}|eyJ[\w-]{10,}\.[\w.-]+)/g,
  ],
  ['home directory', /\/(?:Users|home)\/(?!node\b|claude\b)[\w.-]+/g],
];

// Account names that say nothing about a person.
const COMMON = new Set([
  'admin',
  'claude',
  'demo',
  'localhost',
  'node',
  'root',
  'test',
  'ubuntu',
  'user',
]);

// Window titles, links, clipboard and the like: never visible, easily private.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const HIDDEN = new RegExp(
  `${ESC}[\\]PX^_][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  'g',
);

export function parseCast(text) {
  const [first, ...lines] = text.split('\n').filter((l) => l && l[0] !== '#');
  const header = JSON.parse(first);
  if (header.version !== 2 && header.version !== 3) {
    throw new Error(`asciicast version ${header.version} is not supported`);
  }
  let now = 0;
  const events = lines.map((line) => {
    const [time, code, data] = JSON.parse(line);
    now = header.version === 3 ? now + time : time;
    return { code, data, time: now };
  });
  if (events.some((event) => event.code === 'r')) {
    throw new Error('the window changed its size during the recording');
  }
  return {
    cols: header.width ?? header.term.cols,
    // Only output: never keep recorded key presses.
    events: events.filter((event) => event.code === 'o'),
    rows: header.height ?? header.term.rows,
  };
}

function secretPatterns(secrets) {
  return secrets.map(([label, value]) => {
    const quote = (s) =>
      s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    // Claude cuts long names: "Example Organi…".
    const cut = [...value]
      .map((_, i) => value.slice(0, i))
      .filter((part) => part.length >= 5)
      .reverse()
      .map((part) => `${quote(part)}…`);
    return [
      label,
      new RegExp(
        `(?<![\\w-])(?:${[quote(value), ...cut].join('|')})(?!\\w)`,
        'giu',
      ),
    ];
  });
}

/** Positions in `output` of private text that is on screen at some moment. */
function findPrivate({ chunks, cols, rows }, patterns) {
  const screen = new Screen(cols, rows);
  const hits = new Map();
  let offset = 0;
  for (const chunk of chunks) {
    screen.write(chunk, offset);
    offset += chunk.length;
    let text = '';
    const at = [];
    for (const row of screen.cells) {
      for (const cell of row) {
        text += cell.char;
        for (let i = 0; i < cell.char.length; i++) {
          at.push(cell.at);
        }
      }
      // A full row may go on in the next one.
      if (row.at(-1).char === ' ') {
        text += '\n';
        at.push(-1);
      }
    }
    for (const [label, pattern] of patterns) {
      for (const match of text.matchAll(pattern)) {
        for (let i = 0; i < match[0].length; i++) {
          const position = at[match.index + i];
          if (position >= 0 && match[0][i].trim()) {
            hits.set(position, label);
          }
        }
      }
    }
  }
  return hits;
}

export function cleanCast(text, secrets = []) {
  const { cols, events, rows } = parseCast(text);
  const patterns = [...secretPatterns(secrets), ...PATTERNS];
  const output = events.map((event) => event.data).join('');

  const edits = new Map();
  const found = new Set();
  const chunks = events.map((event) => event.data);
  for (const [position, label] of findPrivate(
    { chunks, cols, rows },
    patterns,
  )) {
    const char = String.fromCodePoint(output.codePointAt(position));
    edits.set(position, {
      length: char.length,
      text: 'x'.repeat(Bun.stringWidth(char)),
    });
    found.add(label);
  }
  for (const match of output.matchAll(HIDDEN)) {
    edits.set(match.index, { length: match[0].length, text: '' });
  }

  let offset = 0;
  let skipTo = 0;
  let previous = 0;
  let now = 0;
  const cleaned = [];
  for (const { data, time } of events) {
    let kept = '';
    for (const end = offset + data.length; offset < end; offset++) {
      const edit = edits.get(offset);
      if (offset >= skipTo) {
        kept += edit ? edit.text : output[offset];
        skipTo = edit ? offset + edit.length : offset;
      }
    }
    now += Math.min(time - previous, MAX_PAUSE);
    previous = time;
    const last = cleaned.at(-1);
    if (last && now - last.time < 0.03) {
      last.data += kept;
    } else if (kept) {
      cleaned.push({ data: kept, time: now });
    }
  }

  // Look again, also at what is not on screen: nothing may be left.
  const left = new Set(
    findPrivate(
      { chunks: cleaned.map((event) => event.data), cols, rows },
      patterns,
    ).values(),
  );
  const plain = cleaned.map((event) => event.data).join('');
  for (const [label, pattern] of patterns) {
    if (plain.search(pattern) >= 0) {
      left.add(label);
    }
  }
  const header = { height: rows, title: 'ccpod demo', version: 2, width: cols };
  const lines = cleaned.map(({ data, time }) =>
    JSON.stringify([Number(time.toFixed(3)), 'o', data]),
  );
  return {
    cast: `${[JSON.stringify(header), ...lines].join('\n')}\n`,
    found: [...found],
    left: [...left],
    seconds: now,
  };
}

function run(...command) {
  const env = { ...process.env };
  delete env.GIT_CONFIG_GLOBAL;
  delete env.GIT_CONFIG_NOSYSTEM;
  try {
    const { stdout } = Bun.spawnSync(command, { cwd: homedir(), env });
    return stdout.toString().trim();
  } catch {
    return '';
  }
}

/** What this computer and its Claude login know about their owner. */
function ownSecrets() {
  let account = {};
  const claudeJson = join(homedir(), '.claude.json');
  if (existsSync(claudeJson)) {
    account = JSON.parse(readFileSync(claudeJson, 'utf8')).oauthAccount ?? {};
  }
  const mac = process.platform === 'darwin';
  const { username } = userInfo();
  const fullName = mac
    ? run('id', '-F')
    : run('getent', 'passwd', username).split(':')[4]?.split(',')[0];
  const gitName = run('git', 'config', '--global', 'user.name');
  const names = [account.displayName, fullName, gitName].filter(Boolean);
  return [
    ['home directory', homedir()],
    ['user name', username],
    ['host name', hostname()],
    ['host name', hostname().split('.')[0]],
    ['host name', mac ? run('scutil', '--get', 'ComputerName') : ''],
    ['e-mail address', account.emailAddress],
    ['e-mail address', run('git', 'config', '--global', 'user.email')],
    ['organisation name', account.organizationName],
    ...names.flatMap((name) => [
      ['your name', name],
      ...name.split(/\s+/).map((part) => ['your name', part]),
    ]),
  ].filter(
    ([, value]) =>
      value &&
      value.length > 2 &&
      !COMMON.has(value.toLowerCase()) &&
      value !== '/root',
  );
}

if (import.meta.main) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) {
    console.error('usage: bun clean-cast.mjs <recorded.cast> <clean.cast>');
    process.exit(1);
  }
  const { cast, found, left, seconds } = cleanCast(
    readFileSync(input, 'utf8'),
    ownSecrets(),
  );
  if (left.length > 0) {
    console.error(
      `Could not hide everything (${left.join(', ')}). Nothing was written; please record again.`,
    );
    process.exit(1);
  }
  writeFileSync(output, cast);
  const size = Buffer.byteLength(cast);
  console.log(
    found.length > 0
      ? `Replaced by x: ${found.join(', ')}.`
      : 'No private details found.',
  );
  console.log(
    `Wrote ${output} (${Math.ceil(size / 1000)} KB, ${Math.round(seconds)} s).`,
  );
  if (size > MAX_BYTES || seconds > MAX_SECONDS) {
    console.log(
      `That is long for a web page (aim for ${MAX_BYTES / 1000} KB and ${MAX_SECONDS} s); consider recording again.`,
    );
  }
  console.log(`Now watch it once yourself: asciinema play ${output}
If nothing in it is private, send that one file, or commit it as
website/public/casts/ccpod-demo.cast.`);
}
