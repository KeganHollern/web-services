// Makes the pictures behind the main menu, from the game's own ships, in the
// game's own engine.
//
//   node tools/menu-art/render.mjs                 all of them -> src/assets/art/ (two minutes)
//   node tools/menu-art/render.mjs lone-frigate    only this one
//   options: --draft (small and rough, for trying things), --out <folder>, --png
//
// Each picture is a file in scenes/. Like tools/ships/render.mjs this needs a
// browser on port 9333 (or BROWSER_PORT, see docs/ship-recipe.md), and ImageMagick for the JPGs.

import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { createServer } from 'vite';

import { openPage } from '../ships/lib/cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '../..');
const FULL = { width: 2560, height: 1440, passes: 64, skyPasses: 8 };
const DRAFT = { width: 1280, height: 720, passes: 16, skyPasses: 2 };

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    draft: { type: 'boolean' },
    png: { type: 'boolean' },
    out: { type: 'string', default: path.join(ROOT, 'src/assets/art') },
  },
});
const all = (await readdir(path.join(HERE, 'scenes'))).map((f) => f.replace(/\.mjs$/, '')).sort();
const names = positionals.length > 0 ? positionals : all;
for (const name of names)
  if (!all.includes(name)) throw new Error(`no scene "${name}". There are: ${all.join(', ')}`);
const size = values.draft ? DRAFT : FULL;
await mkdir(values.out, { recursive: true });

const server = await createServer({
  root: ROOT,
  configFile: path.join(ROOT, 'vite.config.ts'),
  cacheDir: path.join(ROOT, 'node_modules/.vite-menu-art'),
  logLevel: 'warn',
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
  optimizeDeps: {
    noDiscovery: true,
    include: [
      'three',
      'three/examples/jsm/loaders/GLTFLoader.js',
      'three/examples/jsm/loaders/DRACOLoader.js',
      'three/examples/jsm/utils/BufferGeometryUtils.js',
    ],
  },
});
await server.listen();
let page;
try {
  const { port } = server.httpServer.address();
  page = await openPage(`http://127.0.0.1:${port}/tools/menu-art/page.html`, size);
  await page.until('window.READY === true');
  for (const name of names) {
    const { picture, seconds } = await page.evaluate(
      `window.draw(${JSON.stringify(name)}, ${JSON.stringify(size)})`,
    );
    const file = path.join(values.out, `${name}.${values.png ? 'png' : 'jpg'}`);
    // Colors at full resolution: thin blue and orange lights would blur otherwise.
    const settings = values.png
      ? []
      : ['-sampling-factor', '4:4:4', '-interlace', 'JPEG', '-quality', '89'];
    const run = spawnSync('magick', ['png:-', '-strip', ...settings, file], {
      input: Buffer.from(picture.slice(picture.indexOf(',') + 1), 'base64'),
    });
    if (run.status !== 0) throw new Error(`magick: ${run.error ?? run.stderr}`);
    const { size: bytes } = await stat(file);
    console.log(`${file}  ${Math.round(bytes / 1000)} KB, ${seconds.toFixed(1)} s`);
  }
} finally {
  await page?.close();
  await server.close();
}
