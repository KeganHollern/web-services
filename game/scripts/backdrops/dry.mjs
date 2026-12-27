// Dry worlds: canyons cut long ago, sand seas, layered rock, dust in the air.

import { clamp01, fbm, makeNoise, smooth } from './noise.mjs';
import { blur } from './sphere.mjs';
import { shadows, slopes } from './terrain.mjs';
import { terrain, weather } from './living.mjs';
import { light, ramp, tint } from './render.mjs';

export function dry(sphere, seed, sun, options) {
  const o = {
    relief: 0.034,
    dunes: 1,
    sandy: 0.35,
    dunesPerRadius: 60,
    layers: 26,
    wind: [0.8, 0.5, 0.2],
    veins: 0,
    ...options,
  };
  const wide = makeNoise(`${seed}-wide`);
  const fine = makeNoise(`${seed}-fine`);
  const { height, river } = terrain(sphere, seed, {
    sea: 0.3,
    size: 1.5,
    belts: 1.2,
    ...o.terrain,
  });
  const { n } = sphere;
  const plain = blur(height, n, Math.round(n / 80));
  // How low the ground lies, and the level up to which sand covers it.
  const low = sphere.fill((x, y, z, i) => {
    const h = height[i] < 0 ? height[i] * 0.12 : height[i];
    return (
      h * 0.75 +
      plain[i] * 0.35 +
      0.12 * fbm(wide, x * 2.4, y * 2.4, z * 2.4, 5, 0.55) +
      0.08 * fbm(fine, x * 38, y * 38, z * 38, 4, 0.65)
    );
  });
  const levels = [];
  for (let i = 0; i < sphere.size; i += 37) if (sphere.on[i]) levels.push(low[i]);
  levels.sort((a, b) => a - b);
  const line = levels[Math.floor(o.sandy * (levels.length - 1))];
  const relief = sphere.field();
  const color = [sphere.field(), sphere.field(), sphere.field()];
  const rockRamp = ramp(o.rock);
  const sandRamp = ramp(o.sand);
  const dark = light(o.dark);
  const vein = light(o.veinColor ?? '#777777');
  const c = [0, 0, 0];
  const d = [0, 0, 0];
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i]) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    const m = fbm(wide, x * 2.4, y * 2.4, z * 2.4, 6, 0.55);
    const g = fbm(fine, x * 38, y * 38, z * 38, 5, 0.65);
    const grain = fbm(fine, x * 140, y * 140 + 3, z * 140, 3, 0.7);
    const h = height[i] < 0 ? height[i] * 0.12 : height[i];
    // Sand fills the basins and reaches up into the valleys.
    const sandy = smooth(line + 0.05, line - 0.05, low[i]);
    // Dunes: long crests across the wind, never quite parallel.
    const [wx, wy, wz] = o.wind;
    const phase =
      (x * wx + y * wy + z * wz) * o.dunesPerRadius +
      5 * fbm(wide, x * 5, y * 5, z * 5, 3) +
      1.6 * fbm(fine, x * 16, y * 16, z * 16, 2);
    const crest = 1 - Math.abs(Math.sin(phase));
    const field = sandy * smooth(-0.12, 0.22, fbm(wide, x * 4 + 20, y * 4, z * 4, 4)) * o.dunes;
    relief[i] =
      h * o.relief + 0.0014 * g * (1 - sandy * 0.75) + 0.0005 * grain + field * crest * 0.0016;
    // Rock shows its layers on slopes and cliffs.
    const layer = fbm(wide, h * o.layers, m * 1.5, 7, 3, 0.6);
    rockRamp(clamp01(0.5 + layer * 0.55 + m * 0.45 + g * 0.18), c);
    sandRamp(clamp01(0.5 + m * 0.75 + field * (crest - 0.4) * 0.5 + g * 0.1), d);
    tint(c, d, sandy);
    tint(
      c,
      dark,
      clamp01(
        smooth(-4.4, -2.6, river[i]) * 0.55 * (1 - sandy) +
          smooth(0.1, 0.55, fbm(wide, x * 3 + 50, y * 3, z * 3, 8, 0.66) + 0.14 * g) *
            (o.stains ?? 0.4),
      ),
    );
    if (o.veins > 0) {
      const v = Math.abs(fbm(wide, x * 3.1 + 0.9 * m, y * 3.1 + 70, z * 3.1, 7, 0.56));
      tint(
        c,
        vein,
        (1 - smooth(0.0, 0.035, v)) * o.veins + (1 - smooth(0.0, 0.14, v)) * o.veins * 0.35,
      );
    }
    const k = 1 + g * 0.16 + grain * 0.14;
    for (let q = 0; q < 3; q++) color[q][i] = c[q] * k;
  }
  let clouds;
  if (o.weather) {
    const map = weather(sphere, seed, { axis: o.axis, ...o.weather });
    clouds = {
      map,
      slopes: slopes(sphere, blur(map, n, 2, 1)),
      bump: 0.003,
      high: 0.006,
      shadow: 0.3,
      color: light(o.cloudColor),
    };
  }
  return {
    color,
    slopes: slopes(sphere, relief),
    shade: shadows(sphere, relief, sun.from, { reach: 0.08, steps: 16 }),
    flat: 0.2,
    clouds,
    air: o.air,
  };
}
