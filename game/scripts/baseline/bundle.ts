// Bundles one of the scripts here for Node, with the game's own Vite settings,
// and can change the ids in the source on the way. Nothing on disk is edited.

import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { build, type Plugin } from 'vite';

import { assertUsableSides, type SideIds } from './ids.ts';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const FIXTURES = path.join(ROOT, 'tests/fixtures/baseline');

const isGameCode = (id: string): boolean => {
  const file = path.relative(ROOT, id.split('?')[0]!);
  return /^(src|tests)\/.*\.(ts|tsx|json)$/.test(file);
};

/** Rehearse a rename: every whole word `from.a` / `from.b` in src/ and tests/. */
export function renameSides(from: SideIds, to: SideIds): Plugin {
  assertUsableSides(to);
  const word = new RegExp(`\\b(?:${from.a}|${from.b})\\b`, 'g');
  return {
    name: 'baseline-rename-sides',
    enforce: 'pre',
    transform(code, id) {
      if (!isGameCode(id)) return null;
      return { code: code.replace(word, (w) => (w === from.a ? to.a : to.b)), map: null };
    },
  };
}

// The only two places in the rules that turn the text of a ship id into numbers
// (the first shot's delay, and where a reinforcement enters).
const TEXT_SITES: readonly (readonly [find: string, replace: string])[] = [
  ['fnv1aHash(ship.id)', 'fnv1aHash(__recordedId(ship.id))'],
  [
    '::reinforce::${args.arrivalTick}::${ship.id}',
    '::reinforce::${args.arrivalTick}::${__recordedId(ship.id)}',
  ],
];

/** Let those two places read the ids the baseline was recorded with. */
export function recordedIdText(current: SideIds, recorded: SideIds): Plugin {
  const helper = path.join(ROOT, 'scripts/baseline/ids.ts');
  return {
    name: 'baseline-recorded-id-text',
    enforce: 'pre',
    transform(code, id) {
      if (path.relative(ROOT, id.split('?')[0]!) !== 'src/battle/spawn.ts') return null;
      let out = code;
      for (const [find, replace] of TEXT_SITES) {
        if (out.split(find).length !== 2) {
          throw new Error(
            `src/battle/spawn.ts: expected '${find}' exactly once; see docs/baseline.md`,
          );
        }
        out = out.replace(find, () => replace);
      }
      const args = `${JSON.stringify(current)}, ${JSON.stringify(recorded)}`;
      const head = `import { renameText as __renameText } from ${JSON.stringify(helper)};
const __recordedId = (id: string): string => __renameText(id, ${args});
`;
      return { code: head + out, map: null };
    },
  };
}

/** Let `replays.ts` see the state behind the galaxy replay's hashes. */
export function spyOnReplays(): Plugin {
  return {
    name: 'baseline-spy-on-replays',
    enforce: 'pre',
    resolveId(source, importer) {
      // Vite may have swapped the alias for the full path already.
      if (source !== '@galaxy/replay' && source !== path.join(ROOT, 'src/galaxy/replay'))
        return null;
      if (importer?.endsWith('/tests/replay/galaxyReplayVehicles.ts') !== true) return null;
      return path.join(ROOT, 'scripts/baseline/spyGalaxyReplay.ts');
    },
  };
}

/** Bundle `scripts/baseline/<entry>` and return the bundle's path; `discard` it after use. */
export async function bundle(entry: string, plugins: readonly Plugin[] = []): Promise<string> {
  const name = `${path.basename(entry, '.ts')}-${process.pid}-${Math.floor(performance.now())}`;
  const outDir = path.join(ROOT, 'node_modules/.cache/baseline', name);
  await build({
    configFile: path.join(ROOT, 'vite.config.ts'),
    root: ROOT,
    logLevel: 'error',
    plugins: [...plugins],
    build: {
      ssr: path.join(ROOT, 'scripts/baseline', entry),
      outDir,
      emptyOutDir: true,
      copyPublicDir: false,
      minify: false,
      rolldownOptions: { output: { entryFileNames: 'entry.mjs' } },
    },
  });
  return path.join(outDir, 'entry.mjs');
}

export function discard(file: string): void {
  rmSync(path.dirname(file), { recursive: true, force: true });
}

export async function load<T>(entry: string, plugins: readonly Plugin[] = []): Promise<T> {
  const file = await bundle(entry, plugins);
  try {
    return (await import(pathToFileURL(file).href)) as T;
  } finally {
    discard(file);
  }
}
