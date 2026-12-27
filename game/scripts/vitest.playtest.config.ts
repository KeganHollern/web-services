/// <reference types="vitest/config" />
import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vite';

// Standalone vitest config for the playtest harness in
// `scripts/ai-playtest.test.ts`. The harness is a tuning instrument —
// not a regression gate — so it is excluded from the default `pnpm
// test` include pattern. This config is the explicit entry point when
// iterating weights:
//
//   pnpm vitest run -c scripts/vitest.playtest.config.ts
//
// Aliases mirror vite.config.ts (kept in sync manually — same rationale
// as vitest.determinism.config.ts: merging would still inherit the base
// config's exclusions).
const alias = (segment: string): string =>
  fileURLToPath(new URL(`../src/${segment}`, import.meta.url));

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
    include: ['scripts/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    environment: 'node',
    testTimeout: 600_000,
  },
});
