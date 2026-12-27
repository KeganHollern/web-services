// Determinism boundary guard (docs/audio.md, The line between rules and sound):
// the sim must not import `howler`. This test walks the import graphs of
// `core/`, `galaxy/` and `battle/`.
//
// Why a test and not a lint rule:
//   - ESLint's `no-restricted-imports` would catch only the direct path,
//     and an alias re-export through `@audio/*` could slip past it.
//   - A walk over the actual on-disk source is short, fast, and runs in
//     every PR's `lint-test` job, so a regression is caught at the same
//     gate as a sim-side `Date.now()` would be.
//
// Lives at the top of `tests/` (rather than `src/audio/__tests__/`) so it
// can use Node's `fs` / `path` modules without forcing `@types/node` into
// the project's `src/`-only typecheck (`tsconfig.json` `include`).

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

const SIM_DIRS = ['src/core', 'src/galaxy', 'src/battle'] as const;

// Catches:
//   import x from 'howler'
//   import 'howler'
//   import('howler')
//   import("howler")
//   require('howler')
//   export * from 'howler'
// Single or double quotes; whitespace tolerant.
const HOWLER_IMPORT = /(?:from|import|require)\s*\(?\s*['"]howler['"]/;

function* walkTs(dir: string): IterableIterator<string> {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry === '__tests__') continue;
    const full = path.join(dir, entry);
    const stats = fs.statSync(full);
    if (stats.isDirectory()) {
      yield* walkTs(full);
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      yield full;
    }
  }
}

describe('audio determinism boundary — sim layers must not import howler', () => {
  for (const simDir of SIM_DIRS) {
    test(`${simDir} contains no howler imports`, () => {
      const offenders: string[] = [];
      for (const file of walkTs(path.join(REPO_ROOT, simDir))) {
        const source = fs.readFileSync(file, 'utf8');
        if (HOWLER_IMPORT.test(source)) {
          offenders.push(path.relative(REPO_ROOT, file));
        }
      }
      expect(
        offenders,
        `Sim layer files importing 'howler' (forbidden by audio.md):\n${offenders.join('\n')}`,
      ).toEqual([]);
    });
  }
});
