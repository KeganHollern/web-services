/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from 'vite';
import { execSync } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';

import { licenseTextsPlugin } from './scripts/license-texts.ts';
import { PAGE_TITLE } from './src/content/text/game.ts';

const alias = (segment: string): string =>
  fileURLToPath(new URL(`./src/${segment}`, import.meta.url));

// Every `pnpm build` is for the public, so it hides the frame counter
// (src/render/stats.ts). Only the dev server shows it.
function publicBuildPlugin(): Plugin {
  return {
    name: 'public-build',
    config: (_, { command }) => ({
      define: { __PRODUCTION_DEPLOY__: JSON.stringify(command === 'build') },
    }),
  };
}

// Build identity for the update banner (src/ui/updateBanner.ts). The id is
// baked into the bundle as `__BUILD_ID__` AND emitted as `/version.json` by
// the plugin below; a running client that fetches a version.json whose id
// differs from its baked-in one knows a newer deploy has shipped. The id is
// BUILD_ID, or else the commit from `git rev-parse`; without git it is
// 'unknown' (the checker treats unknown as never-update so it can't
// false-positive).
function resolveBuildId(): string {
  const given = process.env.BUILD_ID;
  if (given !== undefined && given !== '') return given;
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}
const buildId = resolveBuildId();

// Emit `/version.json` next to the bundle so the deployed site self-describes
// its build. Kept un-hashed (stable filename) so the client can poll it.
function versionJsonPlugin(): Plugin {
  return {
    name: 'emit-version-json',
    apply: 'build',
    generateBundle(): void {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify({ buildId }),
      });
    },
  };
}

// Put the title of the browser tab into index.html, in the dev server and in
// builds, so the game's name only stands in `src/content/text/game.ts`.
function pageTitlePlugin(): Plugin {
  return {
    name: 'page-title',
    transformIndexHtml: (html) => html.replace('%PAGE_TITLE%', PAGE_TITLE),
  };
}

// The first script is only the menu; everything else follows by `import()`
// (src/app/downloads.ts). One careless import would quietly pull Three.js and
// the game back into it, so the build stops when that happens.
function smallFirstScriptPlugin(): Plugin {
  const NOT_AT_FIRST = ['/node_modules/three/', '/src/battle/', '/src/render/', '/src/app/game.ts'];
  return {
    name: 'small-first-script',
    // Only the page. The tools in scripts/ bundle single modules with this config.
    apply: (config, { command }) => command === 'build' && !config.build?.ssr,
    config: () => ({
      build: {
        rolldownOptions: {
          treeshake: {
            // Our modules do nothing when they are only imported, so one that nobody
            // takes anything from can be left out. Without this, a barrel file
            // (`@ui/index`) would bring everything it lists into the first script.
            moduleSideEffects: (id) => !id.includes('/src/') || id.endsWith('/src/main.ts'),
          },
        },
      },
    }),
    generateBundle(_options, bundle): void {
      const chunks = Object.values(bundle).filter((file) => file.type === 'chunk');
      const first = new Set(chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.fileName));
      for (const name of first) {
        const chunk = chunks.find((c) => c.fileName === name);
        for (const imported of chunk?.imports ?? []) first.add(imported);
        const stray = chunk?.moduleIds.find((id) => NOT_AT_FIRST.some((part) => id.includes(part)));
        if (stray !== undefined) this.error(`${stray} must not be part of the first script`);
      }
    },
  };
}

export default defineConfig({
  plugins: [
    publicBuildPlugin(),
    versionJsonPlugin(),
    pageTitlePlugin(),
    licenseTextsPlugin(),
    smallFirstScriptPlugin(),
  ],
  define: {
    __BUILD_ID__: JSON.stringify(buildId),
  },
  server: {
    // Online play needs the website's server: `PORT=8080 go run .` in server/.
    proxy: {
      '/api': { target: process.env.API_TARGET ?? 'http://localhost:8080', ws: true },
    },
  },
  resolve: {
    alias: {
      '@core': alias('core'),
      '@session': alias('session'),
      '@lobby': alias('lobby'),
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
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    // The cross-browser determinism test (tests/determinism/) and the
    // browser-side replay-canary harness (tests/replay/) are heavy
    // Playwright runs that download browser binaries. They share
    // `vitest.determinism.config.ts`;
    // excluding them from the default include keeps `pnpm test` a
    // fast Node-only loop. The Node-side replay canary lives at
    // `tests/replay.canary.test.ts` (no slash) and DOES run here —
    // it's part of the determinism floor every PR must clear.
    exclude: [
      'tests/determinism/**',
      'tests/replay/**',
      // The battle perf smoke runs Playwright Chromium + a 10
      // sim-second render workload. Lives in tests/perf/ and is gated
      // behind `pnpm test:perf` (vitest.perf.config.ts).
      'tests/perf/**',
      '**/node_modules/**',
    ],
    // Node is the default so the sim layers (core/galaxy/battle/session) run
    // without a DOM — that's how the "core/ is DOM-free" rule gets
    // verified by `pnpm test` every run (see src/core/README.md). Tests that
    // need a DOM opt in per file via `// @vitest-environment jsdom` (e.g.
    // src/core/__tests__/rng.jsdom.test.ts) and stay scoped to that file.
    environment: 'node',
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'json-summary'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts', 'src/**/*.tsx'],
      // UI (Solid) and render (Three.js) are exempted: checked by hand,
      // not by unit tests. main.ts is the app entry.
      exclude: [
        'src/ui/**',
        'src/render/**',
        'src/**/__tests__/**',
        'src/**/*.test.ts',
        'src/**/*.test.tsx',
        'src/main.ts',
        // What used to be main.ts: the wiring of the page and the running game.
        // The parts with rules of their own (downloads, lazySignaling) are tested.
        'src/app/battleCamera.ts',
        'src/app/cover.ts',
        'src/app/devScenes.ts',
        'src/app/galaxyHost.ts',
        'src/app/launchGalaxy.ts',
        'src/app/stage.ts',
        // Real-time boundary, browser-only — like browserDeps in clock.ts, these
        // can't run under the Node test runner. tickWorker runs in a Worker;
        // workerTicker constructs it. The scheduling logic that uses them
        // (keepAliveScheduler.ts) IS unit-tested with injected fakes.
        'src/core/tickWorker.ts',
        'src/core/workerTicker.ts',
      ],
      thresholds: {
        // Deterministic foundation — must stay high.
        'src/core/**': {
          lines: 80,
          branches: 80,
          functions: 80,
          statements: 80,
        },
        // Session/Scheduler/Peer — also deterministic foundation; lockstep
        // and replay rely on this module being bug-tight from day one.
        'src/session/**': {
          lines: 80,
          branches: 80,
          functions: 80,
          statements: 80,
        },
        // The rules of the map and the battles, and everything around them.
        'src/galaxy/**': {
          lines: 70,
          branches: 70,
          functions: 70,
          statements: 70,
        },
        'src/battle/**': {
          lines: 70,
          branches: 70,
          functions: 70,
          statements: 70,
        },
        'src/net/**': {
          lines: 70,
          branches: 70,
          functions: 70,
          statements: 70,
        },
        'src/audio/**': {
          lines: 70,
          branches: 70,
          functions: 70,
          statements: 70,
        },
        'src/input/**': {
          lines: 70,
          branches: 70,
          functions: 70,
          statements: 70,
        },
        'src/ai/**': {
          lines: 70,
          branches: 70,
          functions: 70,
          statements: 70,
        },
        'src/persistence/**': {
          lines: 70,
          branches: 70,
          functions: 70,
          statements: 70,
        },
      },
    },
  },
});
