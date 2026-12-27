// Worlds without air: rock, craters, faults, dust.

import {
  clamp01,
  fbm,
  makeNoise,
  makeRandom,
  mix,
  randomDirection,
  ridged,
  smooth,
} from './noise.mjs';
import { lamps } from './lamps.mjs';
import { blur, normalize } from './sphere.mjs';
import { addCraters, shadows, slopes } from './terrain.mjs';
import { light, ramp, tint } from './render.mjs';

/** Long gouges where something came down at a low angle, with bright dust thrown ahead of it. */
function gouge(
  sphere,
  height,
  fresh,
  random,
  streak,
  { count, heading, length = 0.5, width = 0.012 },
) {
  for (let s = 0; s < count; s++) {
    const p = randomDirection(random);
    p[2] = Math.abs(p[2]);
    // Along the ground, roughly the same way as the others.
    const aim = heading.map((c) => c + 0.35 * (random() - 0.5));
    const up = aim[0] * p[0] + aim[1] * p[1] + aim[2] * p[2];
    const t = aim.map((c, q) => c - up * p[q]);
    const l = Math.hypot(...t);
    for (let q = 0; q < 3; q++) t[q] /= l;
    const side = [p[1] * t[2] - p[2] * t[1], p[2] * t[0] - p[0] * t[2], p[0] * t[1] - p[1] * t[0]];
    const size = 0.25 + 0.75 * random() ** 2;
    const long = length * size;
    const wide = width * (0.5 + size);
    const k = random() * 90;
    for (let i = 0; i < sphere.size; i++) {
      if (!sphere.on[i]) continue;
      const dx = sphere.x[i] - p[0];
      const dy = sphere.y[i] - p[1];
      const dz = sphere.z[i] - p[2];
      const u = (dx * t[0] + dy * t[1] + dz * t[2]) / long;
      if (u < -0.1 || u > 1.6) continue;
      let v = (dx * side[0] + dy * side[1] + dz * side[2]) / wide;
      if (Math.abs(v) > 14) continue;
      v += 0.7 * fbm(streak, u * 9 + k, v * 0.3, k, 4, 0.55);
      // Skipped along, dug in deeper toward the end.
      const skip = smooth(-0.35, 0.25, fbm(streak, u * 7 * size + k, 3, k, 3, 0.5) + u * 0.6);
      const dug = smooth(-0.02, 0.05, u) * smooth(1, 0.94, u) * skip;
      const open = 0.35 + 0.65 * clamp01(u);
      const across = Math.abs(v) / open;
      height[i] +=
        dug *
        wide *
        (across < 1
          ? -0.5 * (1 - across * across)
          : 0.16 * Math.exp(-(((across - 1.25) / 0.4) ** 2)));
      const fan = 1 + 5 * clamp01(u) + 4 * smooth(0.9, 1.5, u);
      const threads = smooth(-0.1, 0.6, fbm(streak, u * 2.5 + k, (v / fan) * 5, k, 5, 0.62));
      const thrown =
        smooth(-0.05, 0.2, u) *
        Math.exp(-((v / fan / 0.9) ** 2)) *
        (u < 1 ? 1 : Math.exp(-(u - 1) * 5)) *
        (0.3 + 0.9 * threads) *
        (across < 1 ? 1 : 0.75);
      if (thrown > fresh[i]) fresh[i] = Math.min(1, thrown);
    }
  }
}

export function rock(sphere, seed, sun, options) {
  const o = {
    craters: 9000,
    largest: 0.3,
    relief: 0.03,
    rough: 1,
    faults: 0,
    ragged: 0,
    steps: 0,
    size: 1.5,
    rays: 5,
    ...options,
  };
  const random = makeRandom(seed);
  const wide = makeNoise(`${seed}-wide`);
  const fine = makeNoise(`${seed}-fine`);
  const bend = makeNoise(`${seed}-bend`);

  // Smooth lowlands and rough highlands.
  const land = normalize(
    sphere,
    sphere.fill((x, y, z) => {
      const wx = 0.35 * fbm(bend, x * 1.7, y * 1.7, z * 1.7, 4);
      const wy = 0.35 * fbm(bend, x * 1.7 + 9, y * 1.7, z * 1.7, 4);
      return fbm(wide, (x + wx) * o.size, (y + wy) * o.size, z * o.size, 7, 0.52);
    }),
  );
  // Faults: scarps when `faults` is above 0, canyons when it is below.
  const fault = sphere.field();
  const height = sphere.fill((x, y, z, i) => {
    const up = smooth(0.3, 0.75, land[i]);
    let h = o.relief * (land[i] * 0.7 + up * 0.35 * fbm(fine, x * 7, y * 7, z * 7, 6, 0.55));
    if (o.faults !== 0) {
      // `ragged` breaks up the walls: smooth ones throw shadows with edges like a ruler's.
      const wx = o.ragged > 0 ? o.ragged * fbm(fine, x * 6 + 3, y * 6, z * 6, 6, 0.62) : 0;
      const wy = o.ragged > 0 ? o.ragged * fbm(fine, x * 6, y * 6 + 8, z * 6, 6, 0.62) : 0;
      const f = ridged(bend, (x + wx) * 2.1 + 3, (y + wy) * 2.1, (z + wx - wy) * 2.1, 3, 0.4);
      fault[i] = smooth(0.72, 0.95, f);
      h += o.faults * fault[i];
    }
    if (o.steps > 0) {
      // Flat tops and cliffs: the height goes up in a few steps, steep here and worn down there.
      const s = (h / o.relief) * o.steps + 0.22 * fbm(fine, x * 11, y * 11 + 5, z * 11, 5, 0.6);
      const floor = Math.floor(s);
      const worn = smooth(-0.35, 0.3, fbm(wide, x * 2.7 + 30, y * 2.7, z * 2.7, 4, 0.55));
      h = ((floor + smooth(mix(0.68, 0.1, worn), 0.98, s - floor)) / o.steps) * o.relief;
    }
    return h;
  });
  const fresh = sphere.field();
  addCraters(sphere, height, random, {
    count: o.craters,
    min: 0.0045,
    max: o.largest,
    power: 1.75,
    // Where wrecks came down, only their scars are bright.
    fresh: o.scars ? null : fresh,
    where: (x, y, z) =>
      mix(0.35, 1, smooth(0.25, 0.7, fbm(wide, x * 1.5, y * 1.5, z * 1.5, 3) * 0.5 + 0.5)),
  });
  // A few young craters have thrown bright dust far across the ground.
  const streak = makeNoise(`${seed}-streak`);
  const sources = Array.from({ length: o.rays }, () => {
    const p = randomDirection(random);
    return { p: [p[0], p[1], Math.abs(p[2])], a: 0.012 + 0.03 * random(), k: random() * 50 };
  });
  for (const { p, a, k } of sources) {
    const side = Math.hypot(p[2], p[0]);
    const e = [p[2] / side, 0, -p[0] / side];
    const f = [p[1] * e[2] - p[2] * e[1], p[2] * e[0] - p[0] * e[2], p[0] * e[1] - p[1] * e[0]];
    for (let i = 0; i < sphere.size; i++) {
      if (!sphere.on[i]) continue;
      const dx = sphere.x[i] - p[0];
      const dy = sphere.y[i] - p[1];
      const dz = sphere.z[i] - p[2];
      const r = Math.sqrt(dx * dx + dy * dy + dz * dz) / a;
      if (r > 22) continue;
      const u = (dx * e[0] + dy * e[1] + dz * e[2]) / (r * a);
      const v = (dx * f[0] + dy * f[1] + dz * f[2]) / (r * a);
      const beam = smooth(0.05, 0.75, fbm(streak, u * 3.2 + k, v * 3.2, r * 0.05, 5, 0.62));
      const patchy = 0.5 + 0.5 * fbm(streak, dx * 40, dy * 40 + k, dz * 40, 4, 0.6);
      const v2 = beam * patchy * 1.6 * Math.exp(-r / 8) + Math.exp(-((r / 1.6) ** 2)) * 0.7;
      if (v2 > fresh[i]) fresh[i] = Math.min(1, v2);
    }
  }
  if (o.scars) gouge(sphere, height, fresh, makeRandom(`${seed}-scars`), streak, o.scars);
  // Grain down to the smallest cell, so slopes near the day's edge never look like plastic.
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i]) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    height[i] += o.rough * 0.0011 * (0.5 + land[i]) * fbm(fine, x * 60, y * 60, z * 60, 4, 0.6);
  }

  const color = [sphere.field(), sphere.field(), sphere.field()];
  const base = ramp(o.palette);
  const dust = light(o.dust);
  const c = [0, 0, 0];
  const smoothHeight = blur(height, sphere.n, 6);
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i]) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    const m = fbm(wide, x * 5 + 40, y * 5, z * 5, 6, 0.6);
    const g = fbm(fine, x * 45, y * 45, z * 45, 4, 0.65);
    const crest = clamp01((height[i] - smoothHeight[i]) * 60 + 0.5) - 0.5;
    base(clamp01(land[i] * 0.75 + 0.12 + m * 0.35 + crest * 0.25), c);
    tint(c, dust, clamp01(fresh[i] * 0.6));
    const k = 1 + g * 0.22 + crest * 0.3;
    for (let q = 0; q < 3; q++) color[q][i] = c[q] * k;
  }
  return {
    color,
    slopes: slopes(sphere, height),
    shade: shadows(sphere, height, sun.from),
    flat: 0.45,
    glow: o.lamps && lamps(sphere, seed, o.lamps.where({ sphere, fault, land }), o.lamps),
  };
}
