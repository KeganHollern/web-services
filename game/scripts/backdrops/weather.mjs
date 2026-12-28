// Winds. Clouds and the bands of gas planets are noise that has been carried along by a flow for a
// while: that draws the threads, hooks and spirals that noise alone never has.

import { EDGE, Sphere, linear } from './sphere.mjs';

/**
 * Where the air in each cell came from. `stream(x, y, z)` describes the flow: air follows its
 * contour lines, faster where they are close. Returns the starting places after each of `times`
 * (in ascending order), as maps for `linear`.
 */
export function carry(sphere, stream, times, { coarse = 640, step = 0.02 } = {}) {
  const grid = new Sphere(coarse);
  const psi = grid.fill(stream);
  const n = coarse;
  const vu = grid.field();
  const vv = grid.field();
  // Speeds in cells per unit of time.
  for (let i = n; i < grid.size - n; i++) {
    if (!grid.on[i] || !grid.on[i - 1] || !grid.on[i + 1] || !grid.on[i - n] || !grid.on[i + n])
      continue;
    const c = grid.cell[i];
    vu[i] = (psi[i + n] - psi[i - n]) / (2 * c * c);
    vv[i] = -(psi[i + 1] - psi[i - 1]) / (2 * c * c);
  }
  const u = grid.field();
  const v = grid.field();
  for (let i = 0; i < grid.size; i++) {
    u[i] = i % n;
    v[i] = (i / n) | 0;
  }
  const maps = [];
  let now = 0;
  for (const time of times) {
    const steps = Math.max(1, Math.ceil((time - now) / step));
    const dt = (time - now) / steps;
    for (let s = 0; s < steps; s++) {
      for (let i = 0; i < grid.size; i++) {
        if (!grid.on[i]) continue;
        const mu = u[i] - 0.5 * dt * linear(vu, n, u[i], v[i]);
        const mv = v[i] - 0.5 * dt * linear(vv, n, u[i], v[i]);
        u[i] -= dt * linear(vu, n, mu, mv);
        v[i] -= dt * linear(vv, n, mu, mv);
      }
    }
    now = time;
    maps.push({ u: Float32Array.from(u), v: Float32Array.from(v) });
  }
  const scale = coarse / sphere.n;
  return maps.map((map) => {
    /** The place the air at cell (k, j) came from, written into `out`. */
    return (k, j, out) => {
      const cu = (k + 0.5) * scale - 0.5;
      const cv = (j + 0.5) * scale - 0.5;
      const pu = (((linear(map.u, n, cu, cv) + 0.5) / n) * 2 - 1) * EDGE;
      const pv = (((linear(map.v, n, cu, cv) + 0.5) / n) * 2 - 1) * EDGE;
      const d = 1 + pu * pu + pv * pv;
      out[0] = (2 * pu) / d;
      out[1] = (2 * pv) / d;
      out[2] = 2 / d - 1;
    };
  });
}

/** Adds a storm to a stream function: a whirl around `at`, `size` wide, turning by `spin`. */
export function whirl(at, size, spin) {
  const [cx, cy, cz] = at;
  const l = Math.hypot(cx, cy, cz);
  return (x, y, z) => {
    const c = (x * cx + y * cy + z * cz) / l;
    const d2 = (2 * (1 - c)) / (size * size);
    return d2 > 30 ? 0 : spin * size * size * Math.exp(-d2);
  };
}
