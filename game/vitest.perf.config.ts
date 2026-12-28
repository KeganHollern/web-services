/// <reference types="vitest/config" />
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';

const alias = (segment: string): string =>
  fileURLToPath(new URL(`./src/${segment}`, import.meta.url));

// Vitest config dedicated to the battle-perf smoke
// (tests/perf/battle-perf.spec.ts). Like vitest.determinism.config.ts,
// this is a standalone config (not merged with vite.config.ts) because
// merging would inherit the base config's exclusion of tests/perf/**
// and drop this spec on the floor.
//
// Aliases are duplicated from vite.config.ts (kept in sync manually)
// for the same reason the determinism config duplicates them — sharing
// via mergeConfig is blocked by the array-concatenation behaviour of
// `test.include` / `test.exclude`.
//
// Invoked via `pnpm test:perf`, only by hand: see the test file's
// hardware-tier note.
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
    include: ['tests/perf/**/*.spec.ts'],
    exclude: ['**/node_modules/**'],
    environment: 'node',
    // beforeAll spins up Vite + Chromium + a multi-second perf run.
    // The hook timeout dominates per-test cost; per-test stays small
    // because the heavy lifting (the harness run + writing
    // results.json) all happens inside beforeAll.
    //
    // The galaxy long-run scenario needs ≥ 5 min wall-clock inside its
    // `beforeAll`; bump the file-level hookTimeout high enough to cover
    // that plus Vite + Chromium startup. Per-scenario `beforeAll` calls
    // also pass an explicit timeout (via `harnessTimeoutMs`) so this
    // ceiling only matters as a safety net.
    testTimeout: 30_000,
    hookTimeout: 600_000,
    // Run perf spec files serially so the battle (200v200, GPU-heavy)
    // and galaxy (multi-minute long run) scenarios don't compete for
    // CPU/GPU and contaminate each other's frame-time samples.
    fileParallelism: false,
    // No retries — a flaky perf assertion is a perf regression that
    // happened to land in the lucky 5%. Make it visible the first time.
    retry: 0,
  },
});
