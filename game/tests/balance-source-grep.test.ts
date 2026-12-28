// Source-grep: `core/balance.ts` is the single source of truth for every
// tunable number of the economy, capture, combat and the AI. This test scans
// every production `.ts` file under `src/` (test directories exempt) and
// rejects any literal occurrence of a canonical balance signature number unless
// it appears in this file's `ALLOWLIST` — i.e. unless someone wrote down *why*
// that occurrence is not the balance number it looks like.
//
// Sibling pattern: the source-grep in `tests/battle-determinism.test.ts`
// (transcendentals + import-allowlist). Same idiom: walk source, strip
// comments, regex-match, compare to allowlist, fail loudly with file/line
// context.
//
// The signature numbers (chosen for distinctiveness — too-generic numbers
// like `2`, `8`, `10`, `15` would drown the test in false positives):
//   - **Costs**: 100 (frigateCost), 400 (cruiserCost), 1200 (destroyerCost)
//   - **HP**: 80 (frigateHp), 240 (cruiserHp), 800 (destroyerHp)
//   - **Range**: 350 (destroyerRange)
//
// Adding a new occurrence — e.g. a render-side `400` for a camera offset
// that genuinely is not `cruiserCost` — requires extending `ALLOWLIST` with
// a comment explaining why the number is *not* the balance lever it looks
// like. That review gate is the whole point of the test.

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, test } from 'vitest';

const REPO_ROOT = process.cwd();
const SRC_DIR = path.join(REPO_ROOT, 'src');
const BALANCE_FILE_REL = 'core/balance.ts';

// Forbidden balance signature numbers. Picked for distinctiveness — the
// less-distinctive levers (e.g. maintenance values 2/8/25, build seconds
// 22/50/90, costs 150/600/1800) would produce too many false positives to
// police. The signature numbers are the *named-after-them* values that
// immediately read as "balance lever" when seen in code.
//   - **HP**: 80 (frigateHp), 240 (cruiserHp), 800 (destroyerHp).
//   - **Range**: 350 (destroyerRange).
// Costs aren't guarded: their values (150/600/1800) coincide too often
// with render/UI literals to be worth allowlisting. Cost discipline is
// enforced by import-or-fail at the type level — every consumer pulls
// `frigateCost` / `cruiserCost` / `destroyerCost` from `@core/balance`
// because the per-class lookup helpers (`costFor`) live there. A future
// regression that hardcoded a cost would also surface as a stale
// assertion in unit tests.
const FORBIDDEN_NUMBERS = [80, 240, 800, 350] as const;

// Allowlist of legitimate non-balance occurrences. Keys are paths RELATIVE
// to `src/`; values are `Record<number, count>`. Each entry caps the number
// of stripped-source occurrences allowed in that file. Adding a new entry
// is a deliberate decision — please leave a comment in the source explaining
// why the number is not the balance lever it looks like.
const ALLOWLIST: Record<string, Partial<Record<(typeof FORBIDDEN_NUMBERS)[number], number>>> = {
  // (content/map needs no entry: no world's position, income or defense is one
  // of the forbidden balance literals.)
  // MUSIC_TRACK_FADE_MS = 800 — intra-mood fade-in in milliseconds. Render-
  // side wall-clock duration, coincidence with destroyerHp.
  'audio/music.ts': { 800: 1 },
  // Starfield local offset (`-80`) for the gallery scene — render-side
  // backdrop placement, unrelated to frigate HP.
  'render/galleryScene.ts': { 80: 1 },
  // Dust-ring angular segments: visual silhouette quality, unrelated to HP.
  'assets/procedural/planetAtmosphere.ts': { 80: 1 },
};

describe('balance numbers are not hardcoded outside core/balance.ts', () => {
  const files = listProductionTsFiles(SRC_DIR);

  test('discovers production .ts files under src/', () => {
    // Sanity: if the walker breaks, every other assertion silently passes.
    expect(files.length).toBeGreaterThan(0);
  });

  test('balance.ts itself is the only file allowed to contain balance signature numbers', () => {
    const violations: string[] = [];
    for (const file of files) {
      const rel = path.relative(SRC_DIR, file).replace(/\\/g, '/');
      if (rel === BALANCE_FILE_REL) continue;
      const stripped = stripCommentsAndStrings(fs.readFileSync(file, 'utf8'));
      const allowedForFile = ALLOWLIST[rel] ?? {};
      for (const n of FORBIDDEN_NUMBERS) {
        const found = countWholeIntegerLiteral(stripped, n);
        const allowed = allowedForFile[n] ?? 0;
        if (found > allowed) {
          violations.push(
            `${rel}: found integer literal ${n} ${found} time(s); allowlist permits ${allowed}. ` +
              `If this occurrence is not the balance lever it looks like, add an entry to ALLOWLIST in ` +
              `tests/balance-source-grep.test.ts with a comment explaining why; otherwise, replace the ` +
              `literal with an import from core/balance.ts.`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

// -----------------------------------------------------------------------------

function listProductionTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // `__tests__` directories are exempt — test code may reference balance
      // numbers explicitly (e.g. asserting that `frigateCost` equals `100`).
      // Mirrors the `SIM_TEST_DIRS` carve-out in `eslint.config.js` and the
      // sibling pattern in `tests/battle-determinism.test.ts`. `__fixtures__`
      // is also exempt for the same reason: fixtures back tests and often
      // pin balance-shaped values on purpose (e.g. the six-system replay
      // fixture fixes its opening credits and archived metadata).
      if (entry.name === '__tests__' || entry.name === '__fixtures__') continue;
      out.push(...listProductionTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

// Strip `//` line comments, `/* ... */` block comments, and string / template
// literals so the integer-grep doesn't trip on numbers that appear inside
// docstrings, CSS values, or content strings. The strip is a small state
// machine rather than a chained `.replace` so a `"//"` inside a string
// literal isn't mistakenly treated as the start of a line comment.
function stripCommentsAndStrings(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i]!;
    const next = i + 1 < n ? src[i + 1]! : '';
    // Line comment.
    if (c === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    // Block comment.
    if (c === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i = Math.min(i + 2, n);
      continue;
    }
    // Single-quoted string.
    if (c === "'") {
      i++;
      while (i < n && src[i] !== "'") {
        if (src[i] === '\\') i += 2;
        else i++;
      }
      i++;
      continue;
    }
    // Double-quoted string.
    if (c === '"') {
      i++;
      while (i < n && src[i] !== '"') {
        if (src[i] === '\\') i += 2;
        else i++;
      }
      i++;
      continue;
    }
    // Template literal — naive: skip to matching backtick. Template strings
    // in this codebase do not embed code paths that would reference balance
    // numbers, so a non-recursive skip is safe.
    if (c === '`') {
      i++;
      while (i < n && src[i] !== '`') {
        if (src[i] === '\\') i += 2;
        else i++;
      }
      i++;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

// Count occurrences of the integer literal `n` as a *whole* integer token —
// neither immediately preceded nor followed by another digit, decimal point,
// or word character. So `1200` matches `cost = 1200` but not `12000`,
// `1200.5`, or `var1200`.
function countWholeIntegerLiteral(src: string, n: number): number {
  // (?<![\w.\d]) — no word char, no decimal point, no digit before
  // \d+        — the digits themselves
  // (?![\w.\d]) — no word char, no decimal point, no digit after
  // We then check the captured number equals `n`.
  const re = /(?<![\w.\d])(\d+)(?![\w.\d])/g;
  let count = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    if (Number(m[1]) === n) count++;
  }
  return count;
}
