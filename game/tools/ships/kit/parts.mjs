// Finished parts: engines, guns, masts. Each returns a list for ship.add().

import { Matrix4 } from 'three';

import { circle, cutRect, lerp3, rgba, skin } from './mesh.mjs';
import { beam, block, box, lathe, tube } from './shapes.mjs';

/**
 * Engine. Mounting face at z = 0, exhaust towards +Z.
 * Round: give r. Slot: give w and h (and cut for its corners).
 * depth: how far in the light sits; plume: length of the exhaust (0 for none).
 * hood: how far the top edge is cut back, so that the light shows from above.
 */
export function nozzle({
  r,
  w = r * 2,
  h = r * 2,
  cut = Math.min(w, h) * 0.3,
  length = 8,
  wall = Math.min(w, h) * 0.09,
  depth = length * 0.55,
  sides = 16,
  hood = 0,
  plume = length * 1.6,
  core = '#ffffff',
  glow = '#8fd6ff',
  edge = '#2f7ccc',
  paint = 'machine',
  lip = 'machineLight',
}) {
  const ring = (off, z) => {
    const p = r
      ? circle(r - off, z, sides, undefined, 0.5)
      : cutRect(w - off * 2, h - off * 2, Math.max(cut - off * 0.6, 0.05), z);
    // The hood slopes the outer end so that the upper edge is shorter.
    const share = Math.max(0, (z - (length - depth)) / depth);
    return p.map(([x, y, q]) => [x, y, q - hood * share * (y / h + 0.5)]);
  };
  const t = Math.min(w, h) * 0.06;
  const back = length - depth;
  const out = [
    {
      geometry: skin([
        ring(t * 2.2, 0),
        ring(t * 2.2, length * 0.12),
        ring(0, length * 0.2),
        ring(0, length * 0.5),
        ring(t, length * 0.55),
        ring(t, length * 0.86),
      ]),
      paint,
      crease: 35,
    },
    {
      geometry: skin([
        ring(t, length * 0.86),
        ring(t * 0.4, length * 0.88),
        ring(t * 0.4, length),
        ring(wall, length),
        ring(wall * 1.2, length * 0.9),
      ]),
      paint: lip,
      crease: 35,
    },
    {
      geometry: skin([ring(wall * 1.2, length * 0.9), ring(wall * 1.6, back)], {
        colors: [rgba(edge, 1, 0.25), rgba(edge)],
      }),
      light: true,
    },
  ];
  const small = Math.min(w, h) / 2;
  const disc = [
    ring(wall * 1.6, back),
    ring(small * 0.55, back + 0.02),
    ring(small * 0.93, back + 0.04),
  ];
  // Rings run outwards-in here, so the skin faces the exhaust side.
  const mid = lerp3(rgba(glow), rgba(core), 0.35).concat(1);
  out.push({
    geometry: skin(disc, { colors: [rgba(edge), mid, rgba(core)], capEnd: true }),
    light: true,
  });
  if (plume) {
    const flame = (off, len, a, color, tail) => ({
      geometry: skin(
        [
          ring(wall * 1.6 + off, back + 0.1),
          ring(wall * 1.6 + off * 1.1, length),
          ring(small * 0.55 + off * 0.4, length + len * 0.45),
          ring(small * 0.93, length + len),
        ],
        { colors: [rgba(color, a), rgba(color, a * 0.8), rgba(tail, a * 0.35), rgba(tail, 0)] },
      ),
      light: true,
    });
    out.push(
      flame(small * 0.12, plume, 0.5, glow, edge),
      flame(small * 0.4, plume * 0.55, 0.45, core, glow),
    );
  }
  return out;
}

/** Gun turret, 1 unit = the width of its house. Nose to -Z, stands on y = 0. */
export function turret({
  size = 6,
  barrels = 2,
  barrel = 1.5,
  aim = 6,
  paint = 'armour',
  dark = 'machine',
  trim,
}) {
  const u = size;
  const out = [
    {
      geometry: lathe(
        [
          [u * 0.62, 0],
          [u * 0.62, u * 0.1],
          [u * 0.54, u * 0.16],
          [u * 0.54, u * 0.2],
        ],
        { sides: 14 },
      ),
      paint: dark,
    },
  ];
  const house = [
    [u * 0.26, -u * 0.52],
    [-u * 0.26, -u * 0.52],
    [-u * 0.5, -u * 0.12],
    [-u * 0.5, u * 0.38],
    [-u * 0.34, u * 0.58],
    [u * 0.34, u * 0.58],
    [u * 0.5, u * 0.38],
    [u * 0.5, -u * 0.12],
  ];
  out.push({
    geometry: block(house, u * 0.36, {
      bevel: u * 0.07,
      taper: u * 0.05,
      base: u * 0.18,
      slope: -0.1,
    }),
    paint,
  });
  out.push({
    geometry: box(u * 0.34, u * 0.1, u * 0.3, { base: u * 0.52, bevel: u * 0.03 }),
    at: new Matrix4().makeTranslation(0, 0, u * 0.16),
    paint: trim ?? dark,
  });
  // Range-finder ears and an ammunition box at the back.
  for (const side of [-1, 1])
    out.push({
      geometry: box(u * 0.12, u * 0.13, u * 0.3, { base: u * 0.3, bevel: u * 0.03 }),
      at: new Matrix4().makeTranslation(side * u * 0.5, 0, u * 0.12),
      paint: dark,
    });
  out.push({
    geometry: box(u * 0.44, u * 0.22, u * 0.18, { base: u * 0.2, bevel: u * 0.04 }),
    at: new Matrix4().makeTranslation(0, 0, u * 0.62),
    paint: dark,
  });
  const pitch = new Matrix4().makeRotationX((aim * Math.PI) / 180);
  for (let i = 0; i < barrels; i++) {
    const x = barrels === 1 ? 0 : (i / (barrels - 1) - 0.5) * u * 0.44;
    const at = new Matrix4().makeTranslation(x, u * 0.37, -u * 0.4).multiply(pitch);
    const l = u * barrel,
      b = u * 0.055;
    out.push({
      geometry: skin(
        [
          circle(b * 0.95, -l, 7),
          circle(b * 0.95, -l * 0.86, 7),
          circle(b * 0.7, -l * 0.84, 7),
          circle(b, -l * 0.35, 7),
          circle(b * 1.7, -l * 0.33, 7),
          circle(b * 1.7, 0, 7),
        ],
        { capStart: true },
      ),
      at,
      paint: dark,
      crease: 40,
    });
  }
  return out;
}

/** Mast with cross-arms. Stands on y = 0. */
export function mast({ height = 10, r = 0.28, arms = 2, paint = 'machineLight', tip }) {
  const out = [
    { geometry: tube([0, 0, 0], [0, height, 0], r, r * 0.35, 5), paint },
    { geometry: box(r * 5, r * 3, r * 6, {}), paint: 'machine' },
  ];
  for (let i = 0; i < arms; i++) {
    const y = height * (0.55 + 0.3 * (i / Math.max(1, arms - 1 || 1))),
      l = height * (0.2 - i * 0.05);
    out.push({
      geometry: beam([
        { z: -l, w: r * 0.8, h: r * 0.8 },
        { z: l, w: r * 0.8, h: r * 0.8 },
      ]),
      at: new Matrix4().makeRotationY(i % 2 ? 0 : Math.PI / 2).setPosition(0, y, 0),
      paint,
    });
  }
  if (tip) out.push({ geometry: box(r * 1.6, r * 1.6, r * 1.6, { base: height }), light: tip });
  return out;
}

/** Shallow dish on a strut, looking along +Y before you turn it. */
export function dish({ r = 3, paint = 'armour', dark = 'machine', sides = 14 }) {
  return [
    { geometry: tube([0, 0, 0], [0, r * 0.5, 0], r * 0.16, r * 0.12, 6), paint: dark },
    {
      geometry: lathe(
        [
          [r * 0.2, r * 0.4],
          [r * 0.75, r * 0.58],
          [r, r * 0.8],
          [r * 0.96, r * 0.84],
          [r * 0.7, r * 0.68],
          [0.01, r * 0.58],
        ],
        { sides },
      ),
      paint,
      crease: 40,
    },
    { geometry: tube([0, r * 0.55, 0], [0, r * 1.05, 0], r * 0.05, r * 0.03, 5), paint: dark },
  ];
}

/** Flat sensor or radiator panel standing on edge: length along Z, height along Y. */
export function fin({
  length = 14,
  height = 8,
  thick = 0.7,
  sweep = 0.4,
  tipLength = 0.6,
  paint = 'armour',
}) {
  const l = length / 2,
    t = thick / 2,
    tip = l * tipLength;
  const ring = (y, half, k) => [
    [k, y, -half + y * sweep],
    [0, y, -half - k + y * sweep],
    [-k, y, -half + y * sweep],
    [-k, y, half + y * sweep],
    [0, y, half + k + y * sweep],
    [k, y, half + y * sweep],
  ];
  return [
    {
      geometry: skin(
        [ring(0, l, t), ring(height * 0.96, tip, t * 0.7), ring(height, tip * 0.94, t * 0.3)],
        { capEnd: true },
      ),
      paint,
      crease: 20,
    },
  ];
}
