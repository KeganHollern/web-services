// Makes pictures of a ship in a hidden browser, with the game's own loading code and light.
//   render.mjs <ship>                      picture sheet -> tools/ships/renders/<ship>.jpg
//   render.mjs <design> --silhouettes      all variants of a design side by side
//   render.mjs <ship> --shots "az,el,zoom,x,y,z ..."   close-ups (azimuth 0 = nose, 90 = starboard)
//   options: --out file.jpg|png, --glb file.glb (render this file instead), --tint cool|warm
import { Buffer } from 'node:buffer';
import { readFile, writeFile } from 'node:fs/promises';
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

import { buildShip, loadDesign, summary } from './lib/build.mjs';
import { measureGlb } from './lib/inspect.mjs';
import { openPage } from './lib/cdp.mjs';
import { serveRepo } from './lib/server.mjs';

const args = process.argv.slice(2);
const option = (name) =>
  args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : undefined;
const name = args[0];
if (!name)
  throw new Error(
    'usage: render.mjs <ship> [--silhouettes | --shots "az,el,zoom ..."] [--out file]',
  );

const memory = {};
const job = { mode: 'sheet', width: 1600, height: 1200, ships: [], tint: option('tint') };
const put = (label, glb, info) => {
  const url = `/memory-${job.ships.length}.glb`;
  memory[url] = Buffer.from(glb);
  job.ships.push({ name: label, url, info });
};

if (args.includes('--silhouettes')) {
  job.mode = 'silhouettes';
  job.height = 1100;
  for (const v of Object.keys((await loadDesign(name)).variants))
    put(v, (await buildShip(name, v)).glb);
} else {
  if (option('glb')) {
    const glb = new Uint8Array(await readFile(option('glb')));
    put(name, glb, summary(await measureGlb(glb)));
  } else {
    const { glb, report, problems } = await buildShip(name);
    put(name, glb, summary(report));
    console.log(summary(report));
    for (const p of problems) console.log(`LIMIT BROKEN: ${p}`);
  }
  if (option('shots')) {
    job.mode = 'shots';
    job.views = option('shots')
      .trim()
      .split(/\s+/)
      .map((v) => v.split(',').map(Number));
  }
}

const out =
  option('out') ??
  fileURLToPath(
    new URL(`./renders/${name}${job.mode === 'sheet' ? '' : `-${job.mode}`}.jpg`, import.meta.url),
  );
memory['/job.json'] = Buffer.from(JSON.stringify(job));
const server = await serveRepo(memory);
try {
  const page = await openPage(`${server.url}/tools/ships/lib/sheet.html`, job);
  await page.until('window.READY === true');
  await writeFile(out, Buffer.from(await page.screenshot(out), 'base64'));
  await page.close();
  console.log(`saved ${out}`);
} finally {
  server.close();
}
