/// <reference types="vitest/config" />
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';

const alias = (segment: string): string =>
  fileURLToPath(new URL(`./src/${segment}`, import.meta.url));

// Vitest config dedicated to the cross-browser determinism test
// (tests/determinism/determinism.test.ts) AND the browser-side
// replay-canary harness (tests/replay/canary.browser.test.ts). Both tests
// need Playwright + a Vite dev server, so they share this config.
//
// Standalone (not merged with vite.config.ts) because Vite's `mergeConfig`
// concatenates `test.include` / `test.exclude` arrays — merging would still
// inherit the base config's `tests/determinism/**` / `tests/replay/**`
// exclusions and drop these tests on the floor.
//
// The default `pnpm test` config (vite.config.ts) excludes
// `tests/determinism/**` so it never downloads browser binaries or pays
// the 30-60s Playwright launch cost on the fast unit-test loop. This config
// does the inverse: includes ONLY the determinism test, with a generous
// hook timeout for `vite createServer` + parallel chromium/firefox launches
// + 100-tick sim runs.
//
// Aliases are duplicated from vite.config.ts (kept in sync manually) because
// the alternative — sharing a single source of truth — is to import from
// vite.config.ts and `mergeConfig`, which the array-concatenation problem
// above rules out.
//
// Invoked via `pnpm test:determinism`.
export default defineConfig({
  resolve: {
    alias: {
      '@core': alias('core'),
      '@session': alias('session'),
      '@galaxy': alias('galaxy'),
      '@battle': alias('battle'),
      '@render': alias('render'),
      '@ui': alias('ui'),
      '@audio': alias('audio'),
      '@input': alias('input'),
      '@persistence': alias('persistence'),
      '@net': alias('net'),
      '@ai': alias('ai'),
      '@assets': alias('assets'),
      '@content': alias('content'),
    },
  },
  test: {
    include: ['tests/determinism/**/*.test.ts', 'tests/replay/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    environment: 'node',
    // beforeAll spins up Vite + two Playwright browsers; the per-test
    // timeout doesn't need to be huge because the heavy lifting is in
    // beforeAll, but we keep the per-test timeout generous so the
    // verdict-report-writing step never times out on a slow CI runner.
    testTimeout: 30_000,
    hookTimeout: 180_000,
  },
});
