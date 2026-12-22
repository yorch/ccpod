import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseProfileFile,
  parseProjectFile,
} from '../../../src/config/parse.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ccpod-parse-'));
});
afterEach(() => {
  rmSync(dir, { force: true, recursive: true });
});

function write(yaml: string): string {
  const path = join(dir, 'file.yml');
  writeFileSync(path, yaml);
  return path;
}

const BASE = 'name: p\nconfig:\n  source: local\n';

describe('parseProfileFile', () => {
  it('reports unknown keys at any depth, with a suggestion', () => {
    const { config, unknownKeys } = parseProfileFile(
      write(
        `${BASE}netwrok:\n  policy: restricted\nnetwork:\n  polcy: restricted\nservices:\n  db:\n    image: x\n    prots: []\n`,
      ),
    );
    expect(config.network.policy).toBe('full');
    expect(unknownKeys).toEqual([
      "unknown key 'netwrok' (did you mean 'network'?)",
      "unknown key 'network.polcy' (did you mean 'policy'?)",
      "unknown key 'services.db.prots' (did you mean 'ports'?)",
    ]);
  });

  it('does not flag user-chosen keys in maps', () => {
    const { unknownKeys } = parseProfileFile(
      write(
        `${BASE}services:\n  anything:\n    image: x\n    env:\n      WHATEVER: y\n`,
      ),
    );
    expect(unknownKeys).toEqual([]);
  });

  it('treats an empty (null) key as unset', () => {
    const { config } = parseProfileFile(
      write(`${BASE}init:\n  # - echo hi\nnetwork:\n  allow:\n`),
    );
    expect(config.init).toEqual([]);
    expect(config.network.allow).toEqual([]);
  });

  it('names the file in YAML, schema and empty-file errors', () => {
    for (const yaml of ['a: [', 'name: p\nstate: nope\n', '']) {
      const path = write(yaml);
      expect(() => parseProfileFile(path)).toThrow(path);
    }
  });
});

describe('parseProjectFile', () => {
  it('accepts an empty file', () => {
    expect(parseProjectFile(write('')).unknownKeys).toEqual([]);
  });
});
