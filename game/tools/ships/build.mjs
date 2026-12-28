// node tools/ships/build.mjs <ship> [--out file.glb]
// Builds tools/ships/designs/<ship>.mjs into tools/ships/out/<ship>.glb and
// stops with an error when the ship breaks a limit (nothing is written then).
import { writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import console from 'node:console';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

import { buildShip, summary } from './lib/build.mjs';

const args = process.argv.slice(2);
const name = args[0];
if (!name) {
  console.error('usage: node tools/ships/build.mjs <ship> [--out file.glb]');
  process.exit(1);
}
const out = args.includes('--out')
  ? args[args.indexOf('--out') + 1]
  : fileURLToPath(new URL(`out/${name}.glb`, import.meta.url));
const { glb, report, problems } = await buildShip(name);
console.log(`${name}: ${summary(report)}`);
if (problems.length) {
  for (const p of problems) console.error(`LIMIT BROKEN: ${p}`);
  console.error('Nothing written.');
  process.exit(1);
}
await writeFile(out, glb);
console.log(`wrote ${out} (sha256 ${createHash('sha256').update(glb).digest('hex').slice(0, 12)})`);
