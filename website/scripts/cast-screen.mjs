// A small terminal emulator: enough of one to know which text is on screen, and
// which character of the output put it there. A plain text search in a cast
// misses text that Claude draws in pieces or with cursor moves between words.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

// Escape sequences (CSI, OSC and other strings, charset, two-byte), or one
// character. An unfinished sequence at the end of a chunk is left for later.
const TOKEN = new RegExp(
  [
    `${ESC}\\[([0-?]*)[ -/]*([@-~])`,
    `${ESC}[\\]PX^_][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
    `${ESC}[()*+#%][ -~]`,
    `${ESC}[ -Z\\\\\`-~]`,
    `(${ESC}[\\s\\S]*$)`,
    '([\\s\\S])',
  ].join('|'),
  'gu',
);

export class Screen {
  constructor(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.pending = '';
    this.reset();
  }

  reset() {
    this.x = 0;
    this.y = 0;
    this.saved = [0, 0];
    this.top = 0;
    this.bottom = this.rows - 1;
    this.cells = Array.from({ length: this.rows }, () => this.blankRow());
  }

  blankRow() {
    return Array.from({ length: this.cols }, () => ({ at: -1, char: ' ' }));
  }

  /** `offset` is the position of `data` in the whole output. */
  write(data, offset = 0) {
    const start = offset - this.pending.length;
    const text = this.pending + data;
    this.pending = '';
    for (const match of text.matchAll(TOKEN)) {
      const [token, params, final, unfinished, char] = match;
      if (unfinished) {
        this.pending = unfinished;
      } else if (final) {
        this.csi(params, final);
      } else if (char) {
        this.put(char, start + match.index);
      } else if (token === `${ESC}7`) {
        this.saved = [this.x, this.y];
      } else if (token === `${ESC}8`) {
        [this.x, this.y] = this.saved;
      } else if (token === `${ESC}c`) {
        this.reset();
      }
    }
  }

  put(char, at) {
    if (char === '\r') {
      this.x = 0;
    } else if (char === '\n') {
      this.lineFeed();
    } else if (char === '\b') {
      this.x = Math.max(0, this.x - 1);
    } else if (char === '\t') {
      this.x = Math.min(this.cols - 1, (Math.floor(this.x / 8) + 1) * 8);
    } else if (char >= ' ' && char !== '\x7f') {
      const width = Bun.stringWidth(char);
      if (width === 0) {
        return;
      }
      if (this.x + width > this.cols) {
        this.x = 0;
        this.lineFeed();
      }
      this.cells[this.y][this.x] = { at, char };
      if (width === 2 && this.x + 1 < this.cols) {
        this.cells[this.y][this.x + 1] = { at, char: '' };
      }
      this.x += width;
    }
  }

  lineFeed() {
    if (this.y === this.bottom) {
      this.scroll(this.top, 1);
    } else {
      this.y = Math.min(this.rows - 1, this.y + 1);
    }
  }

  /** Moves the lines from `from` to the bottom margin up (or down). */
  scroll(from, count) {
    for (let i = 0; i < Math.min(Math.abs(count), this.rows); i++) {
      if (count > 0) {
        this.cells.splice(from, 1);
        this.cells.splice(this.bottom, 0, this.blankRow());
      } else {
        this.cells.splice(this.bottom, 1);
        this.cells.splice(from, 0, this.blankRow());
      }
    }
  }

  csi(params, final) {
    if (/^[<=>]/.test(params)) {
      return;
    }
    if (params.startsWith('?')) {
      // The alternate screen starts empty; what was below it is not kept.
      if (/^\?(1049|1047|47)$/.test(params) && /[hl]/.test(final)) {
        this.reset();
      }
      return;
    }
    const [first = 0, second = 0] = params.split(';').map(Number);
    const n = first || 1;
    const { x, y } = this;
    const row = this.cells[y];
    const blank = (from, to) => {
      for (let i = from; i < Math.min(to, this.cols); i++) {
        row[i] = { at: -1, char: ' ' };
      }
    };
    switch (final) {
      case 'A':
      case 'F':
        this.y -= n;
        break;
      case 'B':
      case 'E':
        this.y += n;
        break;
      case 'C':
        this.x += n;
        break;
      case 'D':
        this.x -= n;
        break;
      case 'G':
        this.x = n - 1;
        break;
      case 'd':
        this.y = n - 1;
        break;
      case 'H':
      case 'f':
        this.y = n - 1;
        this.x = (second || 1) - 1;
        break;
      case 'J':
        if (first === 0) {
          blank(x, this.cols);
        }
        for (let i = 0; i < this.rows; i++) {
          if (first >= 2 || (first === 0 ? i > y : i < y)) {
            this.cells[i] = this.blankRow();
          }
        }
        if (first === 1) {
          blank(0, x + 1);
        }
        break;
      case 'K':
        blank(first === 0 ? x : 0, first === 1 ? x + 1 : this.cols);
        break;
      case 'X':
        blank(x, x + n);
        break;
      case 'P':
        row.splice(x, Math.min(n, this.cols - x));
        break;
      case '@':
        row.splice(x, 0, ...this.blankRow().slice(0, n));
        row.length = this.cols;
        break;
      case 'L':
        this.scroll(y, -n);
        break;
      case 'M':
        this.scroll(y, n);
        break;
      case 'S':
        this.scroll(this.top, n);
        break;
      case 'T':
        this.scroll(this.top, -n);
        break;
      case 'r':
        this.top = n - 1;
        this.bottom = (second || this.rows) - 1;
        this.x = 0;
        this.y = 0;
        break;
      case 's':
        this.saved = [x, y];
        break;
      case 'u':
        [this.x, this.y] = this.saved;
        break;
    }
    while (row.length < this.cols) {
      row.push({ at: -1, char: ' ' });
    }
    if (final === 'E' || final === 'F') {
      this.x = 0;
    }
    this.x = Math.max(0, Math.min(this.cols - 1, this.x));
    this.y = Math.max(0, Math.min(this.rows - 1, this.y));
  }

  lines() {
    return this.cells.map((row) =>
      row
        .map((cell) => cell.char)
        .join('')
        .trimEnd(),
    );
  }

  text() {
    return this.lines().join('\n');
  }
}
