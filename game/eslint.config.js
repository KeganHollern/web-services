import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

// Determinism guardrail (determinism.md, src/core/README.md).
//
// The sim layers (core/, galaxy/, battle/) must produce bit-identical state
// across peers. Wall-clock reads and unseeded randomness break that invariant
// — so they're banned at the lint layer in those directories. The one
// legitimate boundary is `core/clock.ts`, which wraps `performance.now()` and
// `requestAnimationFrame` in a `ClockDeps` shim; the sim callback receives an
// integer tick, never time. That file uses local `eslint-disable-next-line` on
// the boundary lines.
//
// `no-restricted-properties` catches the common `Date.now()` / `performance.now()`
// / `Math.random()` call shapes; `no-restricted-globals` catches a bare
// `performance` reference. Aliasing/destructuring still slips through — the
// determinism tests in CI are the backstop.
// `content/` holds the data the sim reads (map, ships), so it follows the same rules.
const SIM_DIRS = [
  'src/core/**/*.ts',
  'src/galaxy/**/*.ts',
  'src/battle/**/*.ts',
  'src/content/**/*.ts',
];
const SIM_TEST_DIRS = [
  'src/core/**/__tests__/**',
  'src/galaxy/**/__tests__/**',
  'src/battle/**/__tests__/**',
  'src/content/**/__tests__/**',
];

const FORBIDDEN_PROPS = [
  {
    object: 'Date',
    property: 'now',
    message:
      'Date.now() is forbidden in sim code (core/galaxy/battle). Wall-clock reads break lockstep determinism — pass the sim tick down or use core/clock.ts. See src/core/README.md.',
  },
  {
    object: 'performance',
    property: 'now',
    message:
      'performance.now() is forbidden in sim code (core/galaxy/battle). Wall-clock reads break lockstep determinism — pass the sim tick down or use core/clock.ts. See src/core/README.md.',
  },
  {
    object: 'Math',
    property: 'random',
    message:
      'Math.random() is forbidden in sim code (core/galaxy/battle). Use a seeded RngStream from core/rng.ts so replay and lockstep stay deterministic. See src/core/README.md.',
  },
];

const FORBIDDEN_GLOBALS = [
  {
    name: 'performance',
    message:
      'Avoid the `performance` global in sim code; only core/clock.ts reads wall-clock time, behind a ClockDeps shim. See src/core/README.md.',
  },
];

export default tseslint.config(
  // `public/` is static assets served verbatim — vendored third-party JS
  // (the Three.js Draco decoder), fonts, images. None of it is first-party
  // source, so keep it out of lint (the Draco decoder uses require/process/
  // __dirname and would otherwise fail `--max-warnings=0`).
  { ignores: ['dist', 'node_modules', '.vite', 'pnpm-lock.yaml', 'public/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    files: SIM_DIRS,
    rules: {
      'no-restricted-properties': ['error', ...FORBIDDEN_PROPS],
      'no-restricted-globals': ['error', ...FORBIDDEN_GLOBALS],
    },
  },
  {
    // Tests in those modules drive fake clocks and exercise the boundary
    // shim; let them reference the forbidden APIs explicitly.
    files: SIM_TEST_DIRS,
    rules: {
      'no-restricted-properties': 'off',
      'no-restricted-globals': 'off',
    },
  },
  {
    // Build-time scripts (sound effects, etc.) run under Node
    // and use `Buffer` / `console`. Scope the Node globals to scripts/ only
    // so they don't leak into the sim code by mistake.
    files: ['scripts/**/*.{js,mjs,cjs,ts}'],
    languageOptions: {
      globals: {
        Buffer: 'readonly',
        console: 'readonly',
        process: 'readonly',
        fetch: 'readonly',
      },
    },
  },
);
