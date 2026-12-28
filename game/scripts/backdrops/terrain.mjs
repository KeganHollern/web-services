// Shapes the ground: rivers that cut valleys, craters, slopes and the shadows of mountains.
// Heights are in planet radii, exaggerated: real relief would be invisible from here.

import { makeNoise, makeRandom, randomDirection } from './noise.mjs';
import { EDGE, linear } from './sphere.mjs';

/**
 * Lets rivers cut `height` for some steps while `uplift` raises it. Cells at or below `sea` stay as
 * they are. Changes `height`; returns how much land drains through each cell.
 */
export function erode(
  sphere,
  height,
  { uplift, sea = -Infinity, steps = 12, cut = 1, creep = 0.1 },
) {
  const { n, size, on } = sphere;
  const dirs = [-n - 1, -n, -n + 1, -1, 1, n - 1, n, n + 1];
  const far = [Math.SQRT2, 1, Math.SQRT2, 1, 1, Math.SQRT2, 1, Math.SQRT2];
  const area = new Float32Array(size);
  const down = new Int32Array(size);
  const order = new Int32Array(size);
  const filled = new Float32Array(size);
  const fixed = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    const row = (i / n) | 0;
    const col = i - row * n;
    const rim = row < 1 || col < 1 || row > n - 2 || col > n - 2;
    fixed[i] = rim || !on[i] || height[i] <= sea ? 1 : 0;
  }
  const heap = new Heap(size);
  // Without some chance in it, water would run in dead straight lines along the grid.
  const random = makeRandom('water');
  const chance = new Float32Array(size);
  for (let i = 0; i < size; i++) chance[i] = random();

  for (let s = 0; s < steps; s++) {
    // Visit cells from the coast upward. Each one drains to the cell it was reached from, so water
    // always finds a way out, also from hollows.
    let count = 0;
    down.fill(-1);
    heap.clear();
    for (let i = 0; i < size; i++) {
      if (!fixed[i]) continue;
      down[i] = i;
      for (let d = 0; d < 8; d++) {
        const o = i + dirs[d];
        if (o >= 0 && o < size && !fixed[o]) {
          filled[i] = height[i];
          heap.push(i, height[i]);
          break;
        }
      }
    }
    while (heap.length > 0) {
      const i = heap.pop();
      if (!fixed[i]) order[count++] = i;
      const level = filled[i];
      for (let d = 0; d < 8; d++) {
        const o = i + dirs[d];
        if (o < 0 || o >= size || down[o] !== -1) continue;
        filled[o] = Math.max(height[o], level + 1e-7 + 4e-6 * chance[o]);
        down[o] = i;
        heap.push(o, filled[o]);
      }
    }
    // Of the lower neighbors already visited, take the steepest way down.
    for (let c = 0; c < count; c++) {
      const i = order[c];
      let best = (filled[i] - filled[down[i]]) * 0.6;
      for (let d = 0; d < 8; d++) {
        const o = i + dirs[d];
        const drop =
          ((filled[i] - filled[o]) / far[d]) *
          (0.7 + 0.6 * chance[(i * 7 + d * 7919 + s * 131) % size]);
        if (drop > best) {
          best = drop;
          down[i] = o;
        }
      }
    }
    area.fill(0);
    for (let c = count - 1; c >= 0; c--) {
      const i = order[c];
      area[i] += sphere.cell[i] * sphere.cell[i];
      area[down[i]] += area[i];
    }
    for (let c = 0; c < count; c++) {
      const i = order[c];
      const f = (cut * Math.sqrt(area[i])) / sphere.cell[i];
      height[i] = (height[i] + uplift[i] + f * height[down[i]]) / (1 + f);
    }
    if (creep > 0) {
      for (let c = 0; c < count; c++) {
        const i = order[c];
        const mean = (height[i - 1] + height[i + 1] + height[i - n] + height[i + n]) / 4;
        height[i] += (mean - height[i]) * creep;
      }
    }
  }
  return area;
}

class Heap {
  constructor(size) {
    this.keys = new Float32Array(size + 1);
    this.ids = new Int32Array(size + 1);
    this.length = 0;
  }
  clear() {
    this.length = 0;
  }
  push(id, key) {
    const { keys, ids } = this;
    let i = this.length++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      keys[i] = keys[p];
      ids[i] = ids[p];
      i = p;
    }
    keys[i] = key;
    ids[i] = id;
  }
  pop() {
    const { keys, ids } = this;
    const top = ids[0];
    const last = --this.length;
    const key = keys[last];
    const id = ids[last];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= last) break;
      if (c + 1 < last && keys[c + 1] < keys[c]) c++;
      if (keys[c] >= key) break;
      keys[i] = keys[c];
      ids[i] = ids[c];
      i = c;
    }
    keys[i] = key;
    ids[i] = id;
    return top;
  }
}

/**
 * Craters, the oldest first. `fresh` receives the bright dust thrown out by young ones.
 * Sizes are radii in planet radii; there are many more small ones than large ones.
 */
export function addCraters(sphere, height, random, options) {
  const { count, min, max, power = 2, depth = 1, fresh = null, where = null } = options;
  const { n } = sphere;
  const wobble = makeNoise(`rim-${random()}`);
  const list = [];
  for (let c = 0; c < count; c++) {
    const t = random();
    const a = (min ** -power + t * (max ** -power - min ** -power)) ** (-1 / power);
    const p = randomDirection(random);
    p[2] = Math.abs(p[2]);
    // Large ones are mostly old: the small ones lie on top of them.
    list.push({ p, a, age: random() * 0.6 + (a / max) ** 0.4 * 0.4, seed: random() * 100 });
  }
  list.sort((a, b) => b.age - a.age);
  for (const { p, a, age, seed } of list) {
    const [px, py, pz] = p;
    const d = 1 + pz;
    const cu = ((px / d / EDGE + 1) * n) / 2;
    const cv = ((py / d / EDGE + 1) * n) / 2;
    const reach = a * 2.6;
    const cells = (reach / ((d * EDGE * 2) / n)) * (1 + reach) + 2;
    const k0 = Math.max(1, Math.floor(cu - cells));
    const k1 = Math.min(n - 2, Math.ceil(cu + cells));
    const j0 = Math.max(1, Math.floor(cv - cells));
    const j1 = Math.min(n - 2, Math.ceil(cv + cells));
    if (k0 > k1 || j0 > j1) continue;
    if (where && random() > where(px, py, pz)) continue;
    const young = 1 - age;
    // Large craters are shallow for their size and have a flat floor, some with a peak.
    const large = Math.min(1, a / 0.07);
    const deep = depth * a * (0.42 - 0.27 * large) * (0.35 + 0.65 * young);
    const rim = deep * (0.35 + 0.15 * young);
    const bowl = 2.2 + 3.5 * large;
    const peak = large > 0.45 && seed % 1 > 0.35 ? deep * 0.45 : 0;
    const base = linear(height, n, cu - 0.5, cv - 0.5);
    const level = 0.35 + 0.5 * (1 - large);
    for (let j = j0; j <= j1; j++) {
      for (let k = k0; k <= k1; k++) {
        const i = j * n + k;
        const dx = sphere.x[i] - px;
        const dy = sphere.y[i] - py;
        const dz = sphere.z[i] - pz;
        let r = Math.sqrt(dx * dx + dy * dy + dz * dz) / a;
        if (r > 2.6) continue;
        if (a > 0.012) {
          const f = 1.6 / a;
          r *=
            1 +
            0.09 * wobble(dx * f + seed, dy * f, dz * f) +
            0.04 * wobble(dx * f * 4, dy * f * 4 + seed, dz * f * 4);
        }
        const outside = Math.max(0, (2.6 - r) / 1.6);
        let shape;
        if (r < 1) {
          shape = -deep + (deep + rim) * r ** bowl;
          if (peak > 0) shape += peak * Math.max(0, 1 - r / 0.22) ** 1.5;
          // Terraces where the wall of a large crater has slumped.
          if (large > 0.5 && r > 0.6) shape += Math.sin((r - 0.6) * 47) * deep * 0.035;
          height[i] += (base - height[i]) * level * (r < 0.85 ? 1 : (1 - r) / 0.15) + shape;
        } else {
          shape = rim * outside ** 3;
          height[i] += shape;
        }
        if (fresh && young > 0.75) {
          fresh[i] = Math.max(fresh[i], (young - 0.75) * 4 * (r < 1 ? 1 : outside ** 1.5));
        }
      }
    }
  }
}

/**
 * Slopes of the ground along x, y and z, to tilt the light with.
 */
export function slopes(sphere, height) {
  const { n, size, on, x, y, z } = sphere;
  const gx = sphere.field();
  const gy = sphere.field();
  const gz = sphere.field();
  for (let i = n; i < size - n; i++) {
    if (!on[i]) continue;
    const s = 1 / (2 * sphere.cell[i]);
    const gu = (height[i + 1] - height[i - 1]) * s;
    const gv = (height[i + n] - height[i - n]) * s;
    // Directions of the map's rows and columns on the sphere.
    const w = 1 / (1 + z[i]);
    const ux = 1 - x[i] * x[i] * w;
    const uy = -x[i] * y[i] * w;
    const vy = 1 - y[i] * y[i] * w;
    gx[i] = gu * ux + gv * uy;
    gy[i] = gu * uy + gv * vy;
    gz[i] = -gu * x[i] - gv * y[i];
  }
  return { gx, gy, gz };
}

/** How much of the sun reaches each cell past the mountains around it, 0 to 1. */
export function shadows(sphere, height, light, { reach = 0.12, steps = 22, soft = 0.03 } = {}) {
  const { n, size, on, x, y, z } = sphere;
  const out = new Float32Array(size).fill(1);
  const [lx, ly, lz] = light;
  const half = n / 2;
  for (let i = 0; i < size; i++) {
    if (!on[i]) continue;
    const up = lx * x[i] + ly * y[i] + lz * z[i];
    if (up > 0.75 || up < -0.12) continue;
    const along = Math.sqrt(1 - up * up);
    const tx = (lx - up * x[i]) / along;
    const ty = (ly - up * y[i]) / along;
    const tz = (lz - up * z[i]) / along;
    const rise = Math.max(up, 0) / along;
    const h0 = height[i];
    let open = 1;
    for (let s = 1; s <= steps; s++) {
      const d = reach * (s / steps) ** 1.7 + sphere.cell[i];
      const qz = 1 + z[i] + tz * d;
      if (qz < 0.3) break;
      const f = 1 / (qz * EDGE);
      const h = linear(
        height,
        n,
        ((x[i] + tx * d) * f + 1) * half - 0.5,
        ((y[i] + ty * d) * f + 1) * half - 0.5,
      );
      const gap = (h0 + d * rise + (d * d) / 2 - h) / d;
      if (gap < soft) {
        const o = (gap + soft) / (2 * soft);
        if (o < open) open = o;
        if (open <= 0) {
          open = 0;
          break;
        }
      }
    }
    out[i] = open;
  }
  return out;
}
