// Cities seen from far away: grey blocks by day, a net of light by night.

import { clamp01, fbm, makeCells, makeNoise, smooth } from './noise.mjs';
import { blur } from './sphere.mjs';
import { light, tint } from './render.mjs';

/**
 * Builds a city over `color` wherever `crowd` (0 to 1) says people live. Returns the lights.
 */
export function build(sphere, seed, color, crowd, options = {}) {
  const o = {
    districts: 52,
    roofs: ['#8d9198', '#5d636d', '#b3b2ac'],
    lamp: '#ffd194',
    cold: '#e6ecff',
    bright: 1,
    ...options,
  };
  const wide = makeNoise(`${seed}-city`);
  const fine = makeNoise(`${seed}-block`);
  const districts = makeCells(`${seed}-districts`);
  const regions = makeCells(`${seed}-regions`);
  const roofs = o.roofs.map(light);
  const lampColor = light(o.lamp);
  const coldColor = light(o.cold);
  const lamps = sphere.field();
  const cool = sphere.field();
  const a = new Float32Array(6);
  const b = new Float32Array(6);
  const c = [0, 0, 0];
  for (let i = 0; i < sphere.size; i++) {
    if (!sphere.on[i] || crowd[i] < 0.01) continue;
    const x = sphere.x[i];
    const y = sphere.y[i];
    const z = sphere.z[i];
    const wx = x + 0.02 * fbm(wide, x * 9, y * 9, z * 9, 3);
    const wy = y + 0.02 * fbm(wide, x * 9, y * 9 + 5, z * 9, 3);
    districts(wx * o.districts, wy * o.districts, z * o.districts, a);
    regions(wx * o.districts * 0.11, wy * o.districts * 0.11, z * o.districts * 0.11, b);
    const own = a[5];
    // Streets run along each district's own two directions.
    const turn = Math.floor(own * 7) * 0.45;
    const dx = wx * o.districts - a[2];
    const dy = wy * o.districts - a[3];
    const s = (dx * Math.cos(turn) + dy * Math.sin(turn)) * 7;
    const t = (dy * Math.cos(turn) - dx * Math.sin(turn)) * 7;
    const bs = Math.floor(s);
    const bt = Math.floor(t);
    const block = hash2(bs, bt, own);
    const street = Math.min(s - bs, 1 - (s - bs), t - bt, 1 - (t - bt));
    const ring = a[1] - a[0];
    const highway = b[1] - b[0];
    const g = fbm(fine, x * 70, y * 70, z * 70, 3, 0.6);
    const m = fbm(wide, x * 4, y * 4, z * 4, 5, 0.55);
    // Built-up share: dense in the middle, broken up at the edges.
    const dense = smooth(0.12, 0.7, crowd[i] + 0.3 * m + 0.18 * (own - 0.5) + 0.12 * g);
    const pick = clamp01(0.5 + 0.9 * m + 0.35 * (own - 0.5) + 0.35 * (block - 0.5));
    for (let q = 0; q < 3; q++) {
      c[q] =
        pick < 0.5
          ? roofs[0][q] + (roofs[1][q] - roofs[0][q]) * pick * 2
          : roofs[1][q] + (roofs[2][q] - roofs[1][q]) * (pick - 0.5) * 2;
      c[q] *= (0.72 + 0.5 * block) * (street < 0.14 ? 0.72 : 1) * (ring < 0.07 ? 0.8 : 1);
    }
    const under = [color[0][i], color[1][i], color[2][i]];
    tint(under, c, dense * 0.92);
    for (let q = 0; q < 3; q++) color[q][i] = under[q];
    // Lights: whole quarters sleep, others never do. Great roads run between them.
    const awake = 0.2 + 0.8 * hash2(bt, bs, own + 0.37);
    const life = smooth(
      -0.15,
      0.45,
      fbm(wide, x * 7 + 30, y * 7, z * 7, 5, 0.62) + 0.4 * (crowd[i] - 0.5),
    );
    // Each region has its center, brighter or duller than the next one.
    const middle = Math.exp(-((b[0] / (0.1 + 0.2 * b[5])) ** 2)) * (0.35 + 0.65 * b[5]);
    const core = middle * smooth(0.2, 0.9, crowd[i] + 0.3 * m + 0.2 * g);
    let lamp = 0.012 + life * (0.9 * block ** 6 * awake + (street < 0.16 ? 0.16 * awake : 0.03));
    lamp += (0.06 + 0.5 * life) * (1 - smooth(0.01, 0.055, ring)) * (0.25 + 0.75 * awake);
    lamp += core * (0.25 + 0.9 * block * awake);
    lamp *= dense;
    lamp +=
      smooth(0.02, 0.35, crowd[i]) *
      (0.4 + 0.5 * life) *
      (1 - smooth(0.002, 0.009, highway)) *
      (0.3 + 0.7 * awake);
    lamps[i] = lamp * o.bright;
    cool[i] = core * 0.6 + smooth(0.8, 1, block) * 0.4;
  }
  const haze = blur(lamps, sphere.n, Math.round(sphere.n / 200), 2);
  const glow = [sphere.field(), sphere.field(), sphere.field()];
  for (let i = 0; i < sphere.size; i++) {
    const v = lamps[i] ** 1.5 * 1.1 + haze[i] * 0.09;
    for (let q = 0; q < 3; q++)
      glow[q][i] = v * (lampColor[q] + (coldColor[q] - lampColor[q]) * clamp01(cool[i]));
  }
  return glow;
}

function hash2(i, j, own) {
  let h = Math.imul(i + 811, 374761393) + Math.imul(j + 377, 668265263) + Math.floor(own * 1e6);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}
