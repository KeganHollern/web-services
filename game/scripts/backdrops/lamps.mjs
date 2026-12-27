// Lights of people at work on worlds without cities: small groups, far apart, seen at night.

import { makeRandom, randomDirection } from './noise.mjs';
import { EDGE, blur } from './sphere.mjs';
import { light } from './render.mjs';

/** `where` (0 to 1, a field) says how likely lamps are in each cell. Returns the glow. */
export function lamps(sphere, seed, where, options) {
  const o = { groups: 40, each: 40, spread: 0.05, bright: 1, haze: 0.5, ...options };
  const { n } = sphere;
  const random = makeRandom(`${seed}-lamps`);
  const map = sphere.field();
  const cell = (x, y, z) => {
    const f = 1 / ((1 + z) * EDGE);
    return [Math.round(((x * f + 1) * n) / 2), Math.round(((y * f + 1) * n) / 2)];
  };
  const sigma = n / 1150;
  const reach = Math.ceil(sigma * 3);
  const put = (k, j, level) => {
    for (let b = Math.max(0, j - reach); b <= Math.min(n - 1, j + reach); b++) {
      for (let a = Math.max(0, k - reach); a <= Math.min(n - 1, k + reach); a++) {
        const d2 = (a - k) ** 2 + (b - j) ** 2;
        map[b * n + a] += level * Math.exp(-d2 / (2 * sigma * sigma));
      }
    }
  };
  const likely = (p) => {
    if (p[2] < 0.05) return -1;
    const [k, j] = cell(...p);
    const i = j * n + k;
    return random() < where[i] ? i : -1;
  };
  for (let g = 0, tries = 0; g < o.groups && tries < 200_000; tries++) {
    const center = randomDirection(random);
    if (likely(center) < 0) continue;
    g++;
    const size = 0.25 + random() ** 2;
    const spread = o.spread * (0.4 + size);
    for (let m = 0; m < o.each * size; m++) {
      const away = randomDirection(random);
      const far = spread * random() ** 1.5;
      const p = center.map((c, q) => c + away[q] * far);
      const l = Math.hypot(...p);
      const i = likely(p.map((c) => c / l));
      if (i >= 0) put(i % n, (i / n) | 0, (0.15 + 0.85 * random() ** 3) * o.bright);
    }
  }
  const haze = blur(map, n, Math.round(n / 260), 3);
  const color = light(o.color);
  return color.map((c) => {
    const field = sphere.field();
    for (let i = 0; i < sphere.size; i++) field[i] = c * (map[i] + haze[i] * o.haze);
    return field;
  });
}
