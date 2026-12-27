// Gas planets: bands of cloud, torn and rolled up where winds of different speed meet.

import { clamp01, fbm, makeNoise, makeRandom, smooth } from './noise.mjs';
import { carry, whirl } from './weather.mjs';
import { light, ramp, tint } from './render.mjs';

export function gas(sphere, seed, sun, options) {
  const o = {
    bands: 9,
    jets: 0.05,
    eddies: 0.012,
    time: 6,
    storms: [],
    pole: 0.8,
    curls: 1,
    ...options,
  };
  const random = makeRandom(seed);
  const wind = makeNoise(`${seed}-wind`);
  const tear = makeNoise(`${seed}-tear`);
  const tone = makeNoise(`${seed}-tone`);
  const [ax, ay, az] = o.axis;
  const storms = o.storms.map((s) => ({ ...s, turn: whirl(s.at, s.size, s.spin) }));
  const shift = random() * 40;
  // Winds blow along the bands, the other way in every second one.
  const jet = (lat) =>
    o.jets *
    (Math.sin(lat * o.bands * 2 + 3 * tone(lat * 2.2, shift, 0)) / o.bands) *
    (1 - 0.6 * smooth(o.pole - 0.2, 1, Math.abs(lat)));
  const stream = (x, y, z) => {
    const lat = x * ax + y * ay + z * az;
    let psi = jet(lat);
    const calm = 0.35 + 0.65 * smooth(-0.25, 0.35, tone(lat * 5, shift + 7, 3));
    psi += o.eddies * calm * fbm(tear, x * 7, y * 7, z * 7, 4, 0.42);
    for (const w of storms) psi += w.turn(x, y, z);
    return psi;
  };
  const [near, middle, far] = carry(sphere, stream, [o.time * 0.12, o.time * 0.45, o.time], {
    coarse: 1024,
    step: 0.05,
  });
  const color = [sphere.field(), sphere.field(), sphere.field()];
  const main = ramp(o.palette);
  const other = ramp(o.second);
  const p = [0, 0, 0];
  const q = [0, 0, 0];
  const m = [0, 0, 0];
  const c = [0, 0, 0];
  const d = [0, 0, 0];
  const pole = light(o.poleColor);
  const { n } = sphere;
  for (let j = 0, i = 0; j < n; j++) {
    for (let k = 0; k < n; k++, i++) {
      if (!sphere.on[i]) continue;
      far(k, j, p);
      middle(k, j, m);
      near(k, j, q);
      const lat0 = sphere.x[i] * ax + sphere.y[i] * ay + sphere.z[i] * az;
      const lat = p[0] * ax + p[1] * ay + p[2] * az;
      const latm = m[0] * ax + m[1] * ay + m[2] * az;
      const wide = fbm(tone, lat * o.bands * 0.9, shift, 1, 3, 0.55);
      const thin = fbm(tone, latm * o.bands * 5, shift + 3, 5, 4, 0.62);
      const curl = fbm(tear, p[0] * 6, p[1] * 6, p[2] * 6, 5, 0.6);
      const wisp = fbm(tear, m[0] * 20, m[1] * 20, m[2] * 20, 5, 0.62);
      const grain = fbm(wind, q[0] * 60, q[1] * 60, q[2] * 60, 3, 0.6);
      const busy = 0.4 + 0.6 * smooth(-0.2, 0.3, tone(lat * 5, shift + 7, 3));
      let t =
        0.5 +
        0.85 * wide +
        0.3 * thin +
        o.curls * busy * (0.42 * curl + 0.26 * wisp) +
        0.05 * grain;
      for (const w of storms) {
        const r =
          Math.hypot(sphere.x[i] - w.at[0], sphere.y[i] - w.at[1], sphere.z[i] - w.at[2]) / w.size;
        if (r > 2) continue;
        const inside = smooth(1.25, 0.55, r + 0.12 * curl);
        t +=
          inside * (w.tone ?? 0) -
          0.25 * Math.exp(-(((r - 1.25) / 0.22) ** 2)) * Math.abs(w.tone ?? 0);
      }
      main(clamp01(t), c);
      other(clamp01(t), d);
      tint(
        c,
        d,
        clamp01(smooth(-0.15, 0.3, fbm(tone, lat * o.bands * 0.55 + 9, shift, 8, 2)) * 0.9),
      );
      tint(c, pole, smooth(o.pole - 0.25, 1, Math.abs(lat0) + 0.05 * curl) * 0.75);
      const g = 1 + 0.1 * grain + 0.08 * wisp;
      for (let h = 0; h < 3; h++) color[h][i] = c[h] * g;
    }
  }
  return { color, air: o.air, night: [0.002, 0.002, 0.002] };
}
