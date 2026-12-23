// Types the demo for `record-demo.sh --auto`: runs the given command in a
// terminal of 100x28 and answers what is really on screen.
import { Screen } from './cast-screen.mjs';

const COLS = 100;
const ROWS = 28;
const screen = new Screen(COLS, ROWS);
const decoder = new TextDecoder();
let lastOutput = Date.now();

const child = Bun.spawn(process.argv.slice(2), {
  env: { ...process.env, TERM: 'xterm-256color' },
  terminal: {
    cols: COLS,
    data(_terminal, data) {
      screen.write(decoder.decode(data, { stream: true }));
      lastOutput = Date.now();
    },
    rows: ROWS,
  },
});
let exited = false;
child.exited.then(() => {
  exited = true;
});

async function waitFor(what, test, seconds = 60) {
  const deadline = Date.now() + seconds * 1000;
  while (!test(screen.text())) {
    if (exited || Date.now() > deadline) {
      child.kill();
      console.error(`\ndemo-driver: ${what} did not appear. Last screen:\n`);
      console.error(screen.text());
      process.exit(1);
    }
    await Bun.sleep(50);
  }
}

/** Until nothing was drawn for `ms`, so that a person could have read it. */
async function settle(ms) {
  while (Date.now() - lastOutput < ms && !exited) {
    await Bun.sleep(50);
  }
}

async function type(text) {
  for (const char of text) {
    child.terminal.write(char);
    await Bun.sleep(45 + Math.random() * 70 + (char === ' ' ? 40 : 0));
  }
  await Bun.sleep(350);
  child.terminal.write('\r');
}

const atPrompt = (text) => /\$$/.test(text.trimEnd());
const current = (text) => text.trimEnd().split('\n').slice(-20).join('\n');

await waitFor('the shell prompt', atPrompt);
await Bun.sleep(800);
await type('ccpod init');

// The default answer to every question, whichever the wizard has.
let answered = '';
for (;;) {
  await waitFor(
    'a question of the wizard',
    (text) =>
      text.includes("Run 'ccpod run'") ||
      (/^\? /m.test(text) && lastQuestion(text) !== answered),
  );
  if (screen.text().includes("Run 'ccpod run'")) {
    break;
  }
  await settle(1800);
  answered = lastQuestion(screen.text());
  child.terminal.write('\r');
  await Bun.sleep(400);
}

function lastQuestion(text) {
  return text.match(/^\? .*/gm)?.at(-1) ?? '';
}

await waitFor('the shell prompt', atPrompt);
await settle(1500);
await type('ccpod run');

// Claude asks a few things on its first start in a new profile.
const claudeReady = (text) => /^\s*[⏵⏸].* mode on/m.test(text);
let dialog = '';
for (;;) {
  await waitFor(
    'the Claude Code screen',
    (text) =>
      claudeReady(text) ||
      (/enter to c(ontinue|onfirm)/i.test(current(text)) &&
        current(text) !== dialog),
    90,
  );
  await settle(2000);
  if (claudeReady(screen.text())) {
    break;
  }
  dialog = current(screen.text());
  if (atPrompt(dialog)) {
    child.kill();
    console.error(screen.text());
    process.exit(1);
  }
  // Two of the questions start at "No": the API key, and trusting the folder.
  const lines = dialog.split('\n');
  const from = lines.findIndex((line) => /❯ No\b/.test(line));
  const to = lines.findIndex((line) => /^\s*Yes\b/.test(line));
  if (from >= 0 && to >= 0) {
    child.terminal.write(to < from ? '\x1b[A' : '\x1b[B');
    await Bun.sleep(900);
  }
  child.terminal.write('\r');
  await Bun.sleep(700);
}
await settle(3000);
await type('/exit');
await waitFor('the shell prompt after Claude', atPrompt, 30);
await settle(1500);
child.terminal.write('\x04');
process.exit(await child.exited);
