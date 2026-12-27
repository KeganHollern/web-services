// Volcanic worlds: black crust over melt, lava running down the valleys, ash.

import { clamp01, fbm, makeCells, makeNoise, makeRandom, ridged, smooth } from './noise.mjs';
import { blur } from './sphere.mjs';
import { addCraters, shadows, slopes } from './terrain.mjs';
import { terrain, weather } from './living.mjs';
import { light, ramp, tint } from './render.mjs';

export function lava(sphere, seed, sun, options) {
  const o = { sea: 0.22, heat: 0, relief: 0.032, plates: 15, craters: 500, power: 1, ...options };
  const random = makeRandom(seed);
  const wide = makeNoise(`${seed}-wide`);
  const fine = makeNoise(`${seed}-fine`);
  const cells = makeCells(`${seed}-plates`);
  const { height, river } = terrain(sphere, seed, {
    sea: o.sea,
    size: 1.7,
    belts: 1.3,
    bend: 0.6,
    ...o.terrain,
  });
  const { n } = sphere;
  const relief = sphere.field();
  const heat = sphere.field();
  const color = [sphere.field(), sphere.field(), sphere.field()];
  const ground = ramp(o.ground);
  const salts = light(o.salts);
  const cell = new Float32Array(6);
  const c = [0, 0, 0];
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i]) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    const m = fbm(wide, x * 2.3, y * 2.3, z * 2.3, 5, 0.55);
    const g = fbm(fine, x * 36, y * 36, z * 36, 5, 0.65);
    const grain = fbm(fine, x * 130, y * 130, z * 130, 3, 0.7);
    const h = height[i];
    // Some regions are hot, most have gone cold.
    const hot = smooth(0.02, 0.42, fbm(wide, x * 1.9 + 31, y * 1.9, z * 1.9, 4, 0.5) + o.heat);
    let glow;
    if (h < 0) {
      // A sea of melt under a skin of drifting plates.
      const w = 0.09;
      cells(
        (x + w * fbm(fine, x * 7, y * 7, z * 7, 3)) * o.plates,
        (y + w * fbm(fine, x * 7, y * 7 + 9, z * 7, 3)) * o.plates,
        (z + w * g * 0.3) * o.plates,
        cell,
      );
      const gap = cell[1] - cell[0];
      const seam = 1 - smooth(0.0, 0.05 + 0.2 * hot, gap + 0.05 * g);
      const open = smooth(0.72, 1, cell[5] + 0.25 * m) * hot;
      const near = smooth(-0.3, -0.02, h);
      glow =
        Math.max(seam * (0.12 + 0.75 * hot), open * (0.55 + 0.4 * g)) *
        (0.35 + 0.65 * (hot * 0.6 + near * 0.4));
      relief[i] = -0.0004 + 0.0014 * smooth(0, 0.25, gap) * (0.4 + cell[5]) + 0.0005 * g;
    } else {
      relief[i] = h * o.relief + 0.0016 * g + 0.0006 * grain;
      // Lava follows the valleys, and cracks open along the ridges' feet.
      const stream = smooth(-4.3, -2.7, river[i] + 0.25 * g);
      const crack =
        smooth(0.88, 0.985, ridged(wide, x * 5.2 + 0.3 * m, y * 5.2, z * 5.2, 4, 0.5)) *
        smooth(0.0, 0.4, fbm(fine, x * 6, y * 6, z * 6, 3) + 0.25);
      glow = Math.max(stream * hot, crack * smooth(0.25, 0.9, hot) * 0.8) * (0.75 + 0.5 * g);
    }
    heat[i] = clamp01(glow) * o.power;
    ground(clamp01(0.45 + m * 0.6 + g * 0.3 + (h > 0 ? h * 0.25 : -0.2)), c);
    const crust =
      smooth(0.1, 0.55, fbm(wide, x * 4.4 + 12, y * 4.4, z * 4.4, 6, 0.6)) * (h > 0 ? 1 : 0.15);
    tint(c, salts, crust * o.salty);
    const k = 1 + g * 0.3 + grain * 0.25;
    for (let q = 0; q < 3; q++) color[q][i] = c[q] * k;
  }
  addCraters(sphere, relief, random, { count: o.craters, min: 0.006, max: 0.09, depth: 0.5 });
  // Melt lights the ground beside it.
  const halo = blur(heat, n, Math.round(n / 340), 2);
  const wideHalo = blur(heat, n, Math.round(n / 90), 2);
  const glow = [sphere.field(), sphere.field(), sphere.field()];
  for (let i = 0; i < sphere.size; i++) {
    const t = heat[i];
    const s = halo[i] * 0.16 + wideHalo[i] * 0.1;
    // From dull red through orange to nearly white.
    glow[0][i] = 1.5 * t ** 1.2 + s;
    glow[1][i] = 0.62 * t ** 2.5 + s * 0.2;
    glow[2][i] = 0.2 * t ** 5.5 + s * 0.035;
  }
  let clouds;
  if (o.weather) {
    const map = weather(sphere, seed, { axis: o.axis, ...o.weather });
    clouds = {
      map,
      slopes: slopes(sphere, blur(map, n, 2, 1)),
      bump: 0.004,
      high: 0.012,
      shadow: 0.4,
      color: light(o.cloudColor),
    };
  }
  return {
    color,
    slopes: slopes(sphere, relief),
    shade: shadows(sphere, relief, sun.from, { reach: 0.08, steps: 16 }),
    glow,
    glowByDay: true,
    clouds,
    air: o.air,
  };
}
