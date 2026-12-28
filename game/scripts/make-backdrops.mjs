#!/usr/bin/env node
// Makes battle backdrops in code: planets with worn mountains, rivers, weather and city lights,
// drawn from the recipes in `scripts/backdrops/worlds.mjs`. Free, no key, and the same recipe
// always gives the same picture.
//
// Usage (needs ImageMagick for the WebP files):
//   node scripts/make-backdrops.mjs --list               # the pictures that have a recipe
//   node scripts/make-backdrops.mjs lava-1 forest-3      # these, about 15 seconds each
//   node scripts/make-backdrops.mjs desert               # every recipe of a kind
//   node scripts/make-backdrops.mjs city-1 --draft       # rougher and faster, to try things
//   node scripts/make-backdrops.mjs city-1 --out /tmp/x  # somewhere else than public/battle-bg/
//
// To change a planet, edit its recipe. Another text at the start of its `make` gives other land and
// weather in the same style.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { HEIGHT, WIDTH, develop, direction, paintPlanet, paintSky } from './backdrops/render.mjs';
import { Sphere } from './backdrops/sphere.mjs';
import { saveWebp } from './backdrops/webp.mjs';
import { PICTURES } from './backdrops/worlds.mjs';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'battle-bg');

function paint(id, detail) {
  const { at, radius, sun, tone, soft = 0.04, dim = 1, make } = PICTURES[id];
  const sphere = new Sphere(detail);
  const star = { from: direction(...sun), color: tone.map((c) => c * dim), soft };
  const planet = make(sphere, star);
  const view = { cx: at[0] * WIDTH, cy: at[1] * HEIGHT, radius };
  const picture = paintSky(id, view);
  paintPlanet(picture, sphere, view, star, planet);
  return develop(picture);
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    list: { type: 'boolean' },
    draft: { type: 'boolean' },
    out: { type: 'string', default: PUBLIC },
  },
});
const ids = Object.keys(PICTURES).filter(
  (id) => positionals.includes(id) || positionals.includes(id.replace(/-\d+$/, '')),
);
if (values.list || ids.length === 0) {
  console.log(`Pictures with a recipe: ${Object.keys(PICTURES).join(', ')}`);
} else {
  for (const id of ids) {
    const file = join(resolve(values.out), `${id}.webp`);
    const pixels = paint(id, values.draft ? 1280 : 2560);
    saveWebp({ pixels, width: WIDTH, height: HEIGHT }, file);
    console.log(`${id} -> ${file}`);
  }
}
