// The Witness, the Charter's frigate. The hull itself splits into two long tails, like a
// swallow's, and the engine burns in the notch between them. It goes, looks and comes back.
import { stations } from '../kit/index.mjs';
import {
  arm,
  bake,
  begin,
  chevron,
  deck,
  housing,
  lights,
  mainGun,
  marking,
  needle,
  seams,
  smallGun,
} from './charter-parts.mjs';
import { machinery, masts } from './style-d-detail.mjs';
import { oval, ramp, skinOf, spline } from './style-d-kit.mjs';

const WORKS = ['pale', 'pale', 'soft']; // lighter than on the large ships: it is one pixel wide in a battle
const PANES = { size: [0.22, 0.4], step: 0.8 }; // a small ship, so smaller windows

export function frigate() {
  const ship = begin();

  // ---- The hull, from the prow to the engine.
  const w = spline([
    [-38, 0.3],
    [-24, 1.9],
    [-8, 4],
    [4, 4.5],
    [14, 3.9],
  ]);
  const { body, over, edge } = needle(ship, {
    z: [-38, 14],
    n: 20,
    w,
    up: spline([
      [-38, 0.4],
      [-24, 1.6],
      [-8, 2.9],
      [4, 3.4],
      [14, 3.2],
    ]),
    down: spline([
      [-38, 0.5],
      [-24, 1.6],
      [-8, 2.7],
      [14, 2.9],
    ]),
    open: [-9, 2],
    wide: 0.27,
    thick: [0.55, 1],
  });
  ship.add(chevron(body, { at: -22.5, wide: 2.3, over }));
  ship.add(chevron(body, { at: -8.5, wide: 0.55, over, paint: 'seam' }));
  mainGun(ship, body, 1, -15, { over, size: 1.5 });
  mainGun(ship, body, 1, -10.6, { over, size: 1.5 });
  ship.mirror(() => {
    ship.add(lights(body, { v: 6.5 / 15, z: [-29, -10], seed: 'chine', on: 0.6, ...PANES }));
    ship.add(
      machinery(body, {
        lo: (z) => edge(z) + 0.012,
        hi: 0.93,
        z: [-1, 12],
        clusters: 1,
        share: 0.7,
        size: 1.05,
        height: [0.4, 0.8],
        paint: WORKS,
        seed: 'trench',
      }),
    );
  });

  // ---- The two tails.
  ship.mirror(() => {
    const xo = spline([
      [-25, w(-25) - 0.3],
      [-16, 4.6],
      [-4, 8],
      [10, 11.4],
      [24, 14.6],
      [38, 19.4],
    ]);
    const xi = spline([
      [-25, w(-25) - 1.4],
      [-16, 1.8],
      [-4, 3],
      [10, 5.2],
      [24, 9.6],
      [38, 18.8],
    ]);
    const h = spline([
      [-25, 0.7],
      [-14, 2.6],
      [2, 4.3],
      [16, 4.2],
      [28, 3],
      [38, 0.6],
    ]);
    const y = spline([
      [-25, -0.3],
      [0, -0.4],
      [16, -0.8],
      [38, -3],
    ]);
    const grow = (z) => 0.52 + 0.16 * ramp(-20, 0)(z) * (1 - ramp(20, 38)(z));
    const inner = (z) => 0.56 + 0.13 * ramp(-10, 10)(z) - 0.08 * ramp(24, 37)(z);
    const tail = arm(ship, {
      z: [-25, 38],
      n: 24,
      xo,
      xi,
      h,
      y,
      grow,
      inner,
      lit: [-8, 28],
      strip: 0.334,
      rows: [0.294, 0.319],
      run: 7,
      window: PANES,
    });
    ship.add(
      seams(tail, { lo: 0.345, hi: 0.475, at: [-7, 23], over: grow, slant: 18, width: 0.55 }),
    );
    ship.add(
      marking(tail, {
        lo: 0.41,
        hi: 0.495,
        z: (v) => [-2 + (v - 0.46) * 18, 17 + (v - 0.46) * 18],
        over: grow,
        paint: 'soft',
        steps: 6,
      }),
    );
    for (const z of [0, 5, 10, 15])
      mainGun(ship, tail, 0.46, z, { over: (q) => grow(q) + 0.4, size: 1.45 });
    for (const z of [-5, 22, 26]) smallGun(ship, tail, 0.45, z, grow, 0.8);
    for (const z of [2, 16]) smallGun(ship, tail, 0.12, z, grow, 0.8);
    ship.add(
      lights(tail, {
        v: 0.14,
        z: [-6, 26],
        over: grow,
        seed: 'under',
        on: 0.6,
        lift: 0.15,
        ...PANES,
      }),
    );
    ship.add(
      machinery(tail, {
        lo: (z) => inner(z) + 0.016,
        hi: 0.8,
        z: [8, 34],
        clusters: 3,
        share: 0.76,
        size: 1.05,
        height: [0.25, 0.5],
        paint: WORKS,
        seed: 'inside',
      }),
    );
  });

  // ---- One low deck that ends over the engine.
  const one = deck(ship, {
    from: -9,
    to: 14,
    n: 10,
    seed: 'one',
    gap: 1,
    stern: 2.6,
    rows: [0.5],
    lit: [-3, 12],
    window: PANES,
    w: spline([
      [-9, 0.2],
      [2, 2.3],
      [14, 2.7],
    ]),
    y0: spline([
      [-9, 2.7],
      [2, 3.3],
      [14, 3.1],
    ]),
    y1: spline([
      [-9, 3.8],
      [3, 5.8],
      [14, 5.9],
    ]),
  });
  // A thin upper layer with the bridge windows. No tower: a frigate stays low.
  const two = deck(ship, {
    from: 0,
    to: 12.6,
    n: 8,
    seed: 'two',
    gap: 0.75,
    stern: 1.6,
    rows: [],
    lit: [2.6, 11.4],
    window: PANES,
    w: spline([
      [0, 0.2],
      [6, 1.5],
      [12.6, 1.8],
    ]),
    y0: spline([
      [0, 5.3],
      [6, 5.9],
      [12.6, 5.8],
    ]),
    y1: spline([
      [0, 6],
      [6, 7.3],
      [12.6, 7.3],
    ]),
  });
  ship.add(masts([[0, 8.6, 2.4]], { r: 0.1, tip: 'red' }), { at: [0, 7.2, 0] });
  ship.mirror(() => {
    for (const z of [2, 7]) smallGun(ship, one.slab, 0.7, z, 0, 0.8);
    ship.add(masts([[0.8, 9.8, 1.6]], { r: 0.09 }), { at: [0, 7.1, 0] });
  });
  ship.add(seams(two.slab, { lo: 0.42, hi: 0.99, at: [6.4], width: 0.4 }));

  // ---- The engine: a large nozzle over a small one.
  const collar = skinOf({
    at: stations(11, 17, 3),
    crease: 38,
    paint: 'grey',
    across: () => oval({ y: 0.4, w: 7.6, h: 8, sides: 16, n: 2.3 }),
  });
  ship.add(collar);
  ship.add(
    machinery(collar, {
      lo: 0.02,
      hi: 0.98,
      z: [13.3, 15],
      clusters: 1,
      share: 0.7,
      size: 1.05,
      height: [0.35, 0.6],
      paint: WORKS,
      seed: 'ring',
    }),
  );
  housing(ship, {
    from: 15,
    to: 26.5,
    y: 0.4,
    w: 9.4,
    h: 10,
    taper: 1.2,
    wall: 0.7,
    depth: 6.5,
    square: 2.2,
    hood: 0.8,
    ring: [1, 2.2],
    joints: [21.4],
    rows: [0.22, 0.26, 0.74, 0.78],
    lit: [18, 24.4],
    window: PANES,
    seed: 'housing',
    engines: [
      [0, 1.2, 18.6, 2.7],
      [0, -3.1, 20.4, 1.2],
    ],
  });
  return bake(ship);
}

export default {
  name: 'charter-frigate',
  class: 'frigate',
  build: frigate,
  limits: { triangles: 15000, kb: 50 }, // docs/style-guide.md
  export: { bits: { POSITION: 12, NORMAL: 7 }, shade: 1 }, // bake() does the shade
};
