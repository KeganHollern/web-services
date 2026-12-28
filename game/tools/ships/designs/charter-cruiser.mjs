// The Assize, the Charter's cruiser. Its arms are the two halves of a spearhead: they sweep out
// from the neck, curve back in and run out beside the engines, so the ship is a broad leaf with
// two long windows in it. Six guns on each arm, twelve in all: one for every juror.
import { stations } from '../kit/index.mjs';
import {
  arm,
  bake,
  begin,
  chevron,
  DARK_WORKS,
  deck,
  housing,
  LIGHT_WORKS,
  lights,
  mainGun,
  marking,
  needle,
  seams,
  smallGun,
} from './charter-parts.mjs';
import { machinery, masts } from './style-d-detail.mjs';
import { bows, oval, ramp, shell, skinOf, spline } from './style-d-kit.mjs';

export function cruiser() {
  const ship = begin();

  // ---- The hull: a needle that runs through the middle, from the prow to the engines.
  const w = spline([
    [-65.5, 0.3],
    [-46, 2.8],
    [-24, 6.4],
    [0, 8.2],
    [28, 8.6],
    [49, 8.2],
  ]);
  const { body, over, edge } = needle(ship, {
    z: [-65.5, 49],
    w,
    up: spline([
      [-65.5, 0.4],
      [-46, 2.6],
      [-20, 5.4],
      [8, 7],
      [49, 6.6],
    ]),
    down: spline([
      [-65.5, 0.6],
      [-46, 2.6],
      [-20, 4.8],
      [8, 6.4],
      [49, 6],
    ]),
    y: spline([
      [-65.5, -1],
      [0, 0.4],
      [49, 0.6],
    ]),
    open: [-6, 14],
    wide: 0.25,
  });
  ship.add(chevron(body, { at: -38, wide: 3.4, over }));
  for (const at of [-31, -9]) ship.add(chevron(body, { at, wide: 0.7, over, paint: 'seam' }));
  ship.mirror(() => {
    ship.add(lights(body, { v: 6.5 / 15, z: [-52, 46], seed: 'chine', on: 0.65 }));
    ship.add(lights(body, { v: [0.6, 0.655], z: [2, 45], over, seed: 'side', on: 0.65 }));
    ship.add(
      machinery(body, {
        lo: (z) => edge(z) + 0.012,
        hi: 0.93,
        z: [6, 47],
        clusters: 3,
        share: 0.8,
        size: 1.9,
        height: [0.5, 1.3],
        paint: LIGHT_WORKS,
        seed: 'trench',
      }),
    );
  });
  for (const z of [-27, -18]) mainGun(ship, body, 1, z, { over, size: 2.5 });

  // ---- A shallow second hull below, with the cargo doors and the small guns.
  const keel = skinOf({
    at: stations(-24, 48, 14),
    sym: true,
    crease: 38,
    paint: 'dark',
    across: (z) =>
      bows({
        w: 0.3 + 5.9 * ramp(-26, 14)(z),
        up: 2,
        down: 0.5 + 3.6 * ramp(-24, 16)(z) - 1.4 * ramp(30, 48)(z),
        y: -5.2,
        belt: 0.4,
        fullUp: 2,
        fullDown: 2.2,
      }),
  });
  ship.add(keel);
  ship.add(
    shell(keel, {
      z: [-23, 47],
      n: 14,
      lo: 0,
      hi: 0.41,
      lift: 0.7,
      bevel: 0.3,
      paint: 'white',
      rim: 'grey',
    }),
  );
  ship.add(seams(keel, { lo: 0.02, hi: 0.4, at: [-4, 14, 34], over: 0.7, slant: 6 }));
  ship.mirror(() => {
    ship.add(lights(keel, { v: 0.33, z: [-10, 44], over: 0.7, seed: 'keel', on: 0.55 }));
    for (const z of [4, 24, 42]) smallGun(ship, keel, 0.16, z, 0.7);
  });

  // ---- The arms.
  ship.mirror(() => {
    const xo = spline([
      [-46, w(-46) - 0.3],
      [-34, 6.9],
      [-18, 16.4],
      [0, 27.2],
      [14, 32.2],
      [28, 31.4],
      [44, 24.6],
      [63, 13.4],
    ]);
    const xi = spline([
      [-46, w(-46) - 1.6],
      [-34, 3.4],
      [-18, 7],
      [0, 13.2],
      [14, 17.4],
      [28, 19.4],
      [44, 17.4],
      [63, 12.7],
    ]);
    const h = spline([
      [-46, 0.8],
      [-34, 2.8],
      [-14, 6.6],
      [10, 8.4],
      [30, 7.6],
      [48, 4.6],
      [63, 0.7],
    ]);
    const y = spline([
      [-46, -0.6],
      [-10, -0.6],
      [20, -1.4],
      [63, -3],
    ]);
    const grow = (z) => 0.55 + 0.45 * ramp(-40, -10)(z) * (1 - ramp(44, 63)(z));
    const inner = (z) => 0.56 + 0.13 * ramp(-26, 6)(z) - 0.08 * ramp(40, 62)(z);
    const wing = arm(ship, { z: [-46, 63], n: 34, xo, xi, h, y, grow, inner, lit: [-18, 50] });
    ship.add(
      seams(wing, { lo: 0.345, hi: 0.52, at: [-14, 30, 47], over: grow, slant: 26, width: 0.7 }),
    );
    ship.add(seams(wing, { lo: 0.06, hi: 0.2, at: [-6, 20, 42], over: grow, slant: -20 }));
    // One broad band in a second tone, where the guns stand.
    ship.add(
      marking(wing, {
        lo: 0.4,
        hi: 0.52,
        z: (v) => [-7 + (v - 0.46) * 30, 40 + (v - 0.46) * 20],
        over: grow,
        paint: 'soft',
        steps: 12,
      }),
    );
    ship.add(
      lights(wing, {
        v: [0.12, 0.15],
        z: [-14, 50],
        over: grow,
        lift: 0.15,
        seed: 'arm2',
        on: 0.6,
      }),
    );
    for (const z of [-4, 3.5, 11, 18.5, 26, 33.5])
      mainGun(ship, wing, 0.46, z, { over: (q) => grow(q) + 0.4, size: 2.6 });
    for (const z of [-13, 42, 49]) smallGun(ship, wing, 0.44, z, grow);
    for (const z of [6, 30]) smallGun(ship, wing, 0.12, z, grow);
    ship.add(
      machinery(wing, {
        lo: (z) => inner(z) + 0.014,
        hi: 0.87,
        z: [-4, 56],
        clusters: 5,
        share: 0.72,
        size: 1.9,
        height: [0.4, 1.1],
        paint: DARK_WORKS,
        seed: 'inside',
      }),
    );
    ship.add(lights(wing, { v: 0.8, z: [0, 54], seed: 'arm3', on: 0.5, lift: 0.6 }));
  });

  // ---- One long deck and a raised tier with the bridge.
  const one = deck(ship, {
    from: -13,
    to: 48,
    n: 15,
    seed: 'one',
    gap: 1.3,
    w: spline([
      [-13, 0.2],
      [6, 4],
      [28, 5.6],
      [48, 5.2],
    ]),
    y0: spline([
      [-13, 5.4],
      [8, 6.8],
      [48, 6.6],
    ]),
    y1: spline([
      [-13, 7],
      [6, 9.8],
      [28, 11.4],
      [48, 10.6],
    ]),
  });
  const two = deck(ship, {
    from: 13,
    to: 45,
    n: 12,
    seed: 'two',
    gap: 1.2,
    stern: 3.6,
    rows: [],
    lit: [19, 41],
    w: spline([
      [13, 0.3],
      [24, 3],
      [45, 3.7],
    ]),
    y0: spline([
      [13, 10],
      [26, 11.2],
      [45, 10.7],
    ]),
    y1: spline([
      [13, 11.6],
      [27, 14.9],
      [45, 14.6],
    ]),
  });
  ship.add(seams(one.slab, { lo: 0.62, hi: 0.99, at: [12] }));
  ship.add(seams(two.slab, { lo: 0.42, hi: 0.99, at: [32] }));
  mainGun(ship, one.slab, 1, 1, { size: 2.3 });
  mainGun(ship, one.slab, 1, 8, { size: 2.3 });
  ship.mirror(() => {
    for (const z of [16, 26, 36]) smallGun(ship, one.slab, 0.68, z);
    ship.add(
      masts(
        [
          [1.7, 36, 3],
          [2.5, 38, 1.7],
        ],
        { r: 0.12 },
      ),
      { at: [0, 14.4, 0] },
    );
  });
  ship.add(masts([[0, 35, 3.8]], { r: 0.14, tip: 'red' }), { at: [0, 14.6, 0] });

  // ---- Stern: one large engine over two small ones.
  const collar = skinOf({
    at: stations(44, 52, 3),
    crease: 38,
    paint: 'grey',
    across: () => oval({ y: 0.6, w: 17.4, h: 16, sides: 16, n: 2.4 }),
  });
  ship.add(collar);
  ship.add(
    machinery(collar, {
      lo: 0.02,
      hi: 0.98,
      z: [48.4, 50],
      clusters: 1,
      share: 1,
      size: 1.9,
      height: [0.4, 0.8],
      paint: LIGHT_WORKS,
      seed: 'ring',
    }),
  );
  housing(ship, {
    from: 49.6,
    to: 65.5,
    y: 0.6,
    w: 20.4,
    h: 18.2,
    depth: 9,
    joints: [58],
    rows: [0.225, 0.265, 0.735, 0.775],
    seed: 'housing',
    engines: [
      [0, 2.6, 54, 4.7],
      [4.6, -4.4, 56.5, 3],
      [-4.6, -4.4, 56.5, 3],
    ],
  });
  return bake(ship);
}

export default {
  name: 'charter-cruiser',
  class: 'cruiser',
  build: cruiser,
  limits: { triangles: 25000, kb: 80 }, // docs/style-guide.md
  export: { bits: { POSITION: 12, NORMAL: 7 }, shade: 1 }, // bake() does the shade
};
