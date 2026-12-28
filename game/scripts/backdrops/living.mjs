// Worlds with air, water and weather: forest, ocean, desert, swamp.

import { clamp01, fbm, makeNoise, ridged, smooth } from './noise.mjs';
import { Sphere, blur, normalize } from './sphere.mjs';
import { erode, shadows, slopes } from './terrain.mjs';
import { carry, whirl } from './weather.mjs';
import { light, ramp, tint } from './render.mjs';

/** Land and sea, with mountains that rivers have worked on. Heights: 0 is the coast, 1 a high peak. */
export function terrain(sphere, seed, options) {
  const o = { sea: 0.45, size: 1.3, bend: 0.5, belts: 1, steps: 14, cut: 0.9, ...options };
  const grid = new Sphere(1152);
  const plates = makeNoise(`${seed}-plates`);
  const bend = makeNoise(`${seed}-bend`);
  const hills = makeNoise(`${seed}-hills`);
  const warp = (x, y, z, k) => o.bend * fbm(bend, x * 1.4 + k, y * 1.4, z * 1.4 - k, 5, 0.55);
  const land = normalize(
    grid,
    grid.fill((x, y, z) => {
      const qx = x + warp(x, y, z, 0);
      const qy = y + warp(x, y, z, 7);
      const qz = z + warp(x, y, z, 13);
      return fbm(plates, qx * o.size, qy * o.size, qz * o.size, 8, 0.5);
    }),
  );
  // The sea covers the given share of the disc.
  const sorted = [];
  for (let i = 0; i < grid.size; i += 23) if (grid.on[i] && grid.z[i] > 0.1) sorted.push(land[i]);
  sorted.sort((a, b) => a - b);
  const coast = o.sea > 0 ? sorted[Math.floor(o.sea * (sorted.length - 1))] : -1;
  const height = grid.field();
  const uplift = grid.field();
  for (let i = 0; i < grid.size; i++) {
    if (!grid.on[i]) continue;
    const x = grid.x[i];
    const y = grid.y[i];
    const z = grid.z[i];
    const above = land[i] - coast;
    height[i] = above * 0.03;
    const qx = x + 0.6 * warp(x, y, z, 21);
    const qy = y + 0.6 * warp(x, y, z, 27);
    // Mountain chains run along the seams between plates; elsewhere the land rises gently.
    const chain =
      smooth(0.62, 0.95, ridged(plates, qx * 1.15 + 5, qy * 1.15, z * 1.15, 2, 0.35)) * o.belts;
    const rough = 0.5 + 0.5 * fbm(hills, x * 6, y * 6, z * 6, 5, 0.6);
    uplift[i] =
      above > 0
        ? 0.004 * (0.12 + chain) * (0.35 + rough) * smooth(0, 0.12, above) + 0.0002 * rough
        : 0;
  }
  const area = erode(grid, height, { uplift, sea: 0, steps: o.steps, cut: o.cut, creep: 0.06 });
  // Scale: the highest one percent of the land becomes 1.
  const peaks = [];
  for (let i = 0; i < grid.size; i += 7) if (grid.on[i] && height[i] > 0) peaks.push(height[i]);
  peaks.sort((a, b) => a - b);
  const top = peaks[Math.floor(peaks.length * 0.99)] || 1;
  for (let i = 0; i < grid.size; i++) {
    height[i] = height[i] > 0 ? height[i] / top : height[i] / 0.03 / Math.max(coast, 0.05);
    area[i] = Math.log10(area[i] + 1e-9);
  }
  return { height: grid.resample(height, sphere), river: grid.resample(area, sphere) };
}

/** Clouds: fronts and streaks carried by the wind, storms, and small heaps of cloud. */
export function weather(sphere, seed, options) {
  const o = {
    cover: 0.5,
    belts: 0.12,
    storms: [],
    jets: 0.3,
    eddies: 0.075,
    time: 1,
    axis: [0, 1, 0],
    heaps: 0.8,
    veil: 0.32,
    ...options,
  };
  const flow = makeNoise(`${seed}-flow`);
  const mass = makeNoise(`${seed}-mass`);
  const puff = makeNoise(`${seed}-puff`);
  const [ax, ay, az] = o.axis;
  const storms = o.storms.map((s) => {
    // Two directions along the ground at the storm, to measure angles with.
    const [cx, cy, cz] = s.at;
    const l = Math.hypot(cz, cx);
    const e = [cz / l, 0, -cx / l];
    const f = [cy * e[2] - cz * e[1], cz * e[0] - cx * e[2], cx * e[1] - cy * e[0]];
    return {
      eye: 0.05,
      arms: 2,
      twist: 2.6,
      seed: 0,
      ...s,
      e,
      f,
      turn: whirl(s.at, s.size, 2.2 * Math.sign(s.spin)),
    };
  });
  const stream = (x, y, z) => {
    const lat = x * ax + y * ay + z * az;
    let psi = (o.jets * Math.sin(lat * 7.5 + 0.6)) / 7.5;
    psi += o.eddies * fbm(flow, x * 2.2, y * 2.2, z * 2.2, 4, 0.36);
    for (const w of storms) psi += w.turn(x, y, z);
    return psi;
  };
  const [near, middle, far] = carry(sphere, stream, [o.time * 0.05, o.time * 0.35, o.time]);
  const map = sphere.field();
  const p = [0, 0, 0];
  const q = [0, 0, 0];
  const m = [0, 0, 0];
  const { n } = sphere;
  for (let j = 0, i = 0; j < n; j++) {
    for (let k = 0; k < n; k++, i++) {
      if (!sphere.on[i]) continue;
      const x = sphere.x[i];
      const y = sphere.y[i];
      const z = sphere.z[i];
      far(k, j, p);
      middle(k, j, m);
      near(k, j, q);
      const lat = x * ax + y * ay + z * az;
      const systems = fbm(mass, p[0] * 1.7 + 3, p[1] * 1.7, p[2] * 1.7, 3, 0.5);
      const threads = fbm(mass, p[0] * 5.5, p[1] * 5.5 + 9, p[2] * 5.5, 5, 0.58);
      const fibers = fbm(mass, m[0] * 17, m[1] * 17, m[2] * 17 + 4, 5, 0.62);
      const fine = fbm(puff, q[0] * 42, q[1] * 42, q[2] * 42, 5, 0.7);
      // More cloud in some belts of latitude than in others.
      let wet = o.cover - 0.62 + 0.75 * systems + o.belts * Math.cos(lat * 6.3 + (o.belt ?? 0));
      let storm = 0;
      for (const w of storms) {
        const dx = x - w.at[0];
        const dy = y - w.at[1];
        const dz = z - w.at[2];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) / w.size;
        if (d > 3) continue;
        const along = Math.atan2(
          dx * w.f[0] + dy * w.f[1] + dz * w.f[2],
          dx * w.e[0] + dy * w.e[1] + dz * w.e[2],
        );
        const s = along * Math.sign(w.spin) - w.twist * Math.log(d + 0.16) + 0.5 * threads;
        // Long threads that follow the spiral.
        const cs = Math.cos(s);
        const sn = Math.sin(s);
        const hair = fbm(puff, cs * 3.4 + w.seed, sn * 3.4, d * 1.6, 6, 0.66);
        const arm = 0.5 + 0.5 * Math.cos(w.arms * s + w.seed);
        const body = Math.exp(-((d / 0.62) ** 2));
        const reach = Math.exp(-((d / 1.25) ** 2));
        const eye = 1 - smooth(w.eye * 1.6, w.eye * 0.5, d);
        storm = Math.max(
          storm,
          (body * (0.8 + 0.5 * hair) + reach * (0.55 * arm + 0.9 * hair + 0.02)) * eye,
        );
        wet -= 0.35 * smooth(2.9, 1.6, d) * (1 - reach);
      }
      const sheet = wet + 0.58 * threads + 0.36 * fibers;
      // Thick cloud: solid inside, eaten away at the edges.
      let c =
        smooth(0.0, 0.36, sheet + 0.44 * fine) *
        (0.42 + 0.58 * smooth(-0.05, 0.75, sheet + 0.45 * fine + 0.3 * fibers));
      // High veils around it.
      c = Math.max(
        c,
        o.veil * smooth(-0.3, 0.4, sheet) * smooth(-0.25, 0.55, fibers + 0.5 * threads),
      );
      // Fields of small heaps, where the air is moist but still open.
      const heap =
        smooth(0.1, 0.4, fine) *
        smooth(-0.36, -0.1, wet + 0.45 * threads) *
        smooth(-0.1, 0.25, fibers);
      c = Math.max(c, heap * o.heaps);
      storm = smooth(0.06, 1.3, storm + 0.16 * fine);
      map[i] = clamp01(c + storm * (1 - c * 0.6));
    }
  }
  return map;
}

/** The whole planet: its ground, its water, its clouds, ready for `paintPlanet`. */
export function living(sphere, seed, sun, options) {
  const o = options;
  const [ax, ay, az] = o.axis;
  const moist = makeNoise(`${seed}-moist`);
  const fine = makeNoise(`${seed}-fine`);
  const { height, river } = terrain(sphere, seed, o.terrain);
  const relief = sphere.field();
  const color = [sphere.field(), sphere.field(), sphere.field()];
  const gloss = sphere.field();
  const n = sphere.n;
  const inland = blur(height, n, Math.round(n / 60));
  const seaColor = ramp(o.sea);
  const landColor = ramp(o.land);
  const dryColor = ramp(o.dry);
  const rockColor = light(o.rock);
  const snow = light(o.snow ?? '#eef2f5');
  const sand = light(o.sand);
  const shallow = light(o.shallow);
  const riverColor = light(o.riverColor);
  const c = [0, 0, 0];
  const d = [0, 0, 0];
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i]) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    const h = height[i];
    const lat = Math.abs(x * ax + y * ay + z * az);
    const m = fbm(moist, x * 3, y * 3, z * 3, 6, 0.55);
    const g = fbm(fine, x * 34, y * 34, z * 34, 5, 0.65);
    const grain = fbm(fine, x * 130 + 5, y * 130, z * 130, 3, 0.7);
    // Broken coastline.
    const shore = h + 0.012 * g;
    const cold = lat + h * 0.28 + m * 0.12 + g * 0.05;
    const ice = smooth(o.ice - 0.02, o.ice + 0.03, cold);
    if (shore < 0) {
      const deep = clamp01(-inland[i] * 1.6 - h * 0.35 + m * 0.12);
      seaColor(deep, c);
      const shelf = smooth(-0.05, 0, shore) * (0.5 + 0.5 * smooth(-0.2, 0.3, m));
      tint(c, shallow, shelf * o.shelf);
      // Wind roughens the water in streaks, so it doesn't shine evenly.
      const calm = fbm(moist, x * 5 + 0.5 * m, y * 11, z * 5 + 40, 5, 0.6) + 0.25 * g;
      gloss[i] = (1 - ice) * (0.25 + 0.75 * smooth(-0.35, 0.4, calm));
      tint(c, snow, ice * (0.75 + 0.25 * g));
      relief[i] = ice * 0.003 * (0.5 + g);
    } else {
      const dry = clamp01(
        0.5 + o.dryness + m * 1.1 - 0.25 * smooth(-7, -4, river[i]) + (inland[i] - 0.25) * 0.5,
      );
      landColor(clamp01(0.5 + m * 0.7 + g * 0.28 + h * 0.2), c);
      dryColor(clamp01(0.5 + g * 0.5 + h * 0.3), d);
      tint(c, d, smooth(0.62, 0.95, dry));
      tint(c, sand, smooth(0.035, 0, shore) * 0.55);
      tint(c, rockColor, smooth(0.55, 1.1, h + g * 0.15) * 0.85);
      // Rivers: a thread of dark water in a greener valley.
      const water = smooth(o.rivers, o.rivers + 0.9, river[i]);
      tint(c, riverColor, water * 0.7);
      const k = 1 + g * 0.22 + grain * 0.2;
      for (let q = 0; q < 3; q++) c[q] *= k;
      tint(c, snow, Math.max(ice, smooth(o.ice - 0.1, o.ice + 0.02, cold) * smooth(-0.1, 0.4, g)));
      relief[i] = h * (o.relief ?? 0.026) + 0.0012 * g + 0.0004 * grain;
    }
    for (let q = 0; q < 3; q++) color[q][i] = c[q];
  }
  if (o.after) o.after({ sphere, color, gloss, height, river, inland, fine, moist });
  const map = weather(sphere, seed, { axis: o.axis, ...o.weather });
  const thick = blur(map, n, 1, 1);
  return {
    color,
    slopes: slopes(sphere, relief),
    bump: o.bump ?? 1,
    shade: shadows(sphere, relief, sun.from, { reach: 0.06, steps: 12 }),
    gloss,
    glint: o.glint ?? 0.2,
    glintSize: o.glintSize ?? 24,
    clouds: {
      map,
      slopes: slopes(sphere, thick),
      bump: 0.0035,
      high: 0.01,
      shadow: 0.5,
      color: light(o.cloudColor ?? '#e4e7ea'),
    },
    air: o.air,
  };
}
