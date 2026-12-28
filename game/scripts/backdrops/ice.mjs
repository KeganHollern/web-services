// Frozen worlds: sheets that have cracked, drifted and frozen together again.

import { clamp01, fbm, makeNoise, makeRandom, ridged, smooth } from './noise.mjs';
import { blur, normalize } from './sphere.mjs';
import { addCraters, shadows, slopes } from './terrain.mjs';
import { carry } from './weather.mjs';
import { light, ramp, tint } from './render.mjs';
import { weather } from './living.mjs';

export function ice(sphere, seed, sun, options) {
  const o = { relief: 0.014, craters: 160, ...options };
  const random = makeRandom(seed);
  const wide = makeNoise(`${seed}-wide`);
  const fine = makeNoise(`${seed}-fine`);
  const crackNoise = makeNoise(`${seed}-crack`);
  // Slow currents in the ice stretch everything into streams.
  const [drift] = carry(
    sphere,
    (x, y, z) => 0.16 * fbm(wide, x * 1.6, y * 1.6, z * 1.6, 3, 0.4),
    [1],
  );
  const land = normalize(
    sphere,
    sphere.fill((x, y, z) => fbm(wide, x * 1.6 + 5, y * 1.6, z * 1.6, 7, 0.5)),
  );
  const relief = sphere.field();
  const color = [sphere.field(), sphere.field(), sphere.field()];
  const snow = ramp(o.snow);
  const blue = light(o.blue);
  const deep = light(o.deep);
  const rockColor = light(o.rock);
  const p = [0, 0, 0];
  const c = [0, 0, 0];
  const { n } = sphere;
  for (let j = 0, i = 0; j < n; j++) {
    for (let k = 0; k < n; k++, i++) {
      if (!sphere.on[i]) continue;
      const x = sphere.x[i];
      const y = sphere.y[i];
      const z = sphere.z[i];
      drift(k, j, p);
      const m = fbm(wide, x * 2.6, y * 2.6, z * 2.6, 6, 0.55);
      const g = fbm(fine, x * 40, y * 40, z * 40, 5, 0.65);
      const streams = fbm(fine, p[0] * 13, p[1] * 13, p[2] * 13, 5, 0.6);
      // Long cracks at two scales, each only in some regions.
      const w = 0.12 * m;
      const long = ridged(crackNoise, (x + w) * 2.3, (y - w) * 2.3, z * 2.3, 2, 0.25);
      const short = ridged(crackNoise, (x - w) * 5 + 9, y * 5, (z + w) * 5, 3, 0.45);
      const hair = ridged(crackNoise, x * 11 + 3, (y + w) * 11, z * 11, 3, 0.5);
      const crack = Math.max(
        smooth(0.87, 0.965, long + 0.03 * g) *
          (0.55 + 0.45 * smooth(-0.3, 0.2, fbm(wide, x * 3 + 60, y * 3, z * 3, 3))),
        smooth(0.8, 0.94, short) * smooth(-0.3, 0.15, m) * 0.7,
        smooth(0.8, 0.94, hair) * smooth(-0.1, 0.35, m) * 0.45,
      );
      const bank = smooth(0.72, 0.9, long) * (1 - crack);
      const peak = smooth(0.68, 0.98, land[i] + 0.1 * g);
      const spur = ridged(fine, x * 9, y * 9, z * 9, 5, 0.55);
      relief[i] =
        o.relief * (land[i] * 0.8 + peak * spur * 1.5) -
        crack * 0.0022 +
        bank * 0.0012 +
        0.0009 * g +
        0.0004 * streams;
      snow(clamp01(0.55 + 0.5 * m + 0.22 * streams + 0.14 * g), c);
      tint(c, blue, clamp01(smooth(0.05, 0.6, streams + m * 0.8) * 0.5 + bank * 0.3));
      tint(c, deep, crack * 0.85);
      tint(c, rockColor, peak * smooth(0.52, 0.72, spur) * 0.8);
      const q = 1 + g * 0.1;
      for (let h = 0; h < 3; h++) color[h][i] = c[h] * q;
    }
  }
  addCraters(sphere, relief, random, { count: o.craters, min: 0.006, max: 0.12, depth: 0.45 });
  let clouds;
  if (o.weather) {
    const map = weather(sphere, seed, { axis: o.axis, ...o.weather });
    clouds = {
      map,
      slopes: slopes(sphere, blur(map, n, 1, 1)),
      bump: 0.003,
      high: 0.008,
      shadow: 0.35,
      color: light('#eef3f7'),
    };
  }
  return {
    color,
    slopes: slopes(sphere, relief),
    shade: shadows(sphere, relief, sun.from, { reach: 0.08, steps: 16 }),
    clouds,
    air: o.air,
    night: o.night,
  };
}
