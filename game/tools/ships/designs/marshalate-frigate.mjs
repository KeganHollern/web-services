// Billhook, the Marshalate frigate: a slim split prow, and on each side a hooked blade whose
// point runs forward. The only one of the six ships whose shoulders point ahead. One big engine.
import { line } from '../kit/index.mjs';
import { bake, masts } from './style-d-detail.mjs';
import { facets, prism } from './style-d-forms-marshalate.mjs';
import {
  armour,
  begin,
  burner,
  cannon,
  EXPORT,
  mainGun,
  rooms,
  smallGun,
  tier,
  tones,
  trim,
  works,
} from './marshalate-kit.mjs';

const top = (k) => ['iron', 'iron', 'iron', 'edge', 'iron', 'iron2', 'plate'][k];

function frigate() {
  const ship = begin();
  const hull = facets({
    at: [-20, -6, 8, 20, 29],
    w: line([
      [-20, 5],
      [-6, 6.4],
      [8, 7],
      [20, 8.2],
      [29, 8.4],
    ]),
    up: line([
      [-20, 3.4],
      [-6, 4.8],
      [29, 5.6],
    ]),
    down: line([
      [-20, 3.6],
      [-6, 5],
      [8, 5.6],
      [29, 5],
    ]),
    paint: (k) => (k === 3 ? 'deep' : k > 3 ? 'iron3' : 'dark'),
  });
  ship.add(hull);
  armour(ship, hull, [4, 5], [-10, 4, 17.4, 28.6], {
    lift: 0.8,
    gap: 0.5,
    side: 0.016,
    paint: tones('iron2', 'top'),
  });
  armour(ship, hull, [6, 7], [-19.4, -11], { lift: 0.9, gap: 0.5, paint: 'plate3' });
  armour(ship, hull, [0, 3], [-19, -4, 12, 28.6], {
    lift: 0.7,
    gap: 0.5,
    side: 0.02,
    paint: tones(top, 'low'),
  });
  ship.mirror(() => {
    rooms(ship, hull, { v: [3.35 / 7, 3.68 / 7], z: [-19, 28], seed: 'belt', on: 0.75 });
    // Machinery beside the deck.
    works(ship, hull, {
      lo: 5.05 / 7,
      hi: 6.3 / 7,
      z: [-12, 27],
      clusters: 4,
      size: 1.6,
      height: [0.7, 1.1],
      seed: 'trench',
    });
    // ---- Prong.
    const [a, b, u, d] = [
      line([
        [-37.6, 2.2],
        [-28, 1.9],
        [-8, 1.8],
      ]),
      line([
        [-37.6, 3],
        [-28, 4.9],
        [-8, 6.7],
      ]),
      line([
        [-37.6, 0.4],
        [-28, 2.3],
        [-8, 4.4],
      ]),
      line([
        [-37.6, 0.9],
        [-28, 2.8],
        [-8, 4.6],
      ]),
    ];
    const prong = prism(
      [-37.6, -28, -8],
      (z) => {
        const [i, o] = [a(z), b(z)],
          m = o - i;
        return [
          [i, -d(z)],
          [i + m * 0.45, -d(z)],
          [o, -d(z) * 0.22],
          [o, u(z) * 0.22],
          [i + m * 0.6, u(z) * 0.86],
          [i, u(z)],
        ];
      },
      (k) => ({ 2: 'deep', 3: 'iron3', 4: 'iron3', 5: 'deep' })[k] ?? 'dark',
    );
    ship.add(prong);
    const tone = tones((k) => (k === 3 ? 'iron2' : 'plate'), 'prong');
    armour(ship, prong, [3, 5], [-37.6, -28, -25.4, -18, -10.4], {
      lift: 0.7,
      gap: 0.5,
      paint: tone,
    });
    armour(ship, prong, [0, 2], [-37.6, -25, -11], { lift: 0.6, gap: 0.5, paint: 'iron' });
    for (const q of [
      [-37.2, -28.3],
      [-25.1, -10.7],
    ])
      trim(ship, prong, [3.03 / 6, 3.36 / 6], q, { over: 0.7, lift: 0.6 });
    rooms(ship, prong, { v: 2.5 / 6, z: [-30, -20], seed: 'prong', on: 0.75 });
    works(ship, prong, {
      lo: 0.86,
      hi: 0.97,
      z: [-32, -14],
      clusters: 2,
      size: 1.4,
      height: [0.7, 0.9],
      seed: 'slot',
    });
    smallGun(ship, prong, 4.5 / 6, -21.6, 0.7);

    // ---- The hook: rooted at the stern, broad in the middle, its point ahead and turned in.
    const [i0, o0, t] = [
      line([
        [-12.5, 16],
        [-1, 14.2],
        [11, 7],
        [30, 7],
      ]),
      line([
        [-12.5, 16.8],
        [-1, 20],
        [11, 21.4],
        [23, 19.4],
        [30, 11],
      ]),
      line([
        [-12.5, 0.12],
        [-1, 0.72],
        [11, 1],
        [23, 1],
        [30, 0.72],
      ]),
    ];
    const hook = prism(
      [-12.5, -1, 11, 23, 30],
      (z) => {
        const [i, o, k] = [i0(z), o0(z), t(z)];
        const m = o - i,
          y = -0.4 - Math.max(0, o - 9) * 0.13;
        return [
          [i, y - 3.4 * k],
          [i + m * 0.55, y - 3 * k],
          [o, y - 1.05 * k],
          [o, y + 1.05 * k],
          [i + m * 0.56, y + 3.9 * k],
          [i, y + 4.9 * k],
        ];
      },
      (k) => (k === 2 ? 'deep' : k === 3 || k === 4 ? 'iron3' : 'dark'),
    );
    ship.add(hook);
    armour(ship, hook, [3, 5], [-12.2, -1, 11, 22.6, 29.6], {
      lift: 0.8,
      gap: 0.5,
      side: 0.015,
      paint: tones((k) => (k === 3 ? 'iron2' : 'plate'), 'hook'),
    });
    armour(ship, hook, [0, 2], [-12.2, 5, 18, 29.6], {
      lift: 0.7,
      gap: 0.5,
      side: 0.015,
      paint: tones('iron', 'hook2'),
    });
    const lip = [3.03 / 6, 3.3 / 6];
    trim(ship, hook, lip, [-12, 10.7], { over: 0.8, lift: 0.6, paint: 'amber' });
    trim(ship, hook, lip, [11.3, 29.2], { over: 0.8, lift: 0.6 });
    for (const q of [
      [-0.7, 10.7],
      [11.3, 22.3],
    ])
      trim(ship, hook, [3.93 / 6, 4.1 / 6], q, { over: 0.8, lift: 0.6 });
    rooms(ship, hook, { v: [2.36 / 6, 2.68 / 6], z: [-4, 28], seed: 'hook', on: 0.75 });
    rooms(ship, hook, { v: 3.6 / 6, z: [2, 21], over: 0.8, seed: 'hook2', on: 0.6 });
    works(ship, hook, {
      lo: 5.1 / 6,
      hi: 5.88 / 6,
      z: [-9, 10],
      clusters: 2,
      size: 1.4,
      height: [0.7, 0.9],
      seed: 'inner',
    });
    works(ship, hook, {
      lo: 4.4 / 6,
      hi: 4.8 / 6,
      z: [11.6, 28],
      clusters: 2,
      share: 0.5,
      size: 1.3,
      height: [0.7, 0.9],
      over: 0.8,
      fill: 0.75,
      paint: ['iron', 'plate2', 'plate3'],
      seed: 'hatch',
    });
    for (const z of [3, 7.6]) mainGun(ship, hook.frame(4.36 / 6, z, { lift: 0.7 }), 1.9, 2);
    mainGun(ship, hook.frame(0.7 / 6, 8, { lift: 0.6 }), 1.8, 2);
    for (const z of [-4, 15, 25]) smallGun(ship, hook, 4.3 / 6, z, 0.8);
  });
  cannon(ship, { z0: -35, z1: -10, r: 1.45, coils: 2, rails: false });
  burner(ship, { y: 0.4, w: 9.4, h: 6.8, z: [24.6, 38], r: 5, small: 1.3, slots: 3, seed: 'mid' });

  // ---- One low deck in two steps. No tower.
  const deck = tier(ship, {
    at: [-16, -4, 8, 18, 27],
    w: [
      [-16, 0.8],
      [-2, 4],
      [12, 4.4],
      [27, 3.6],
    ],
    y0: [
      [-16, 3.8],
      [-2, 4.8],
      [27, 5.2],
    ],
    y1: [
      [-16, 5],
      [-2, 7.6],
      [11, 8.4],
      [27, 7.4],
    ],
    gap: 0.9,
    lean: 1.1,
    chamfer: 1.3,
    stern: 2,
    seed: 'deck',
    lit: [-9, 25],
  });
  const bridge = tier(ship, {
    at: [-1, 7, 15, 21],
    w: [
      [-1, 0.8],
      [7, 2.8],
      [15, 3],
      [21, 2.2],
    ],
    y0: [
      [-1, 7.4],
      [7, 8],
      [21, 7.6],
    ],
    y1: [
      [-1, 8.4],
      [7, 10.4],
      [14, 11.2],
      [21, 10],
    ],
    gap: 0.7,
    lean: 0.9,
    chamfer: 1.1,
    stern: 1.6,
    seed: 'bridge',
    lit: [3, 19],
    paint: 'crown',
    skirt: 'iron2',
  });
  ship.mirror(() => {
    trim(ship, bridge.slab, [2.06 / 4, 2.94 / 4], [-0.4, 6.8], { lift: 0.6, paint: 'amber' });
    smallGun(ship, deck.slab, 0.82, 23.4);
  });
  mainGun(ship, deck.slab.frame(1, -5.4, { lift: 0.3 }), 1.9, 2);
  ship.add(
    masts(
      [
        [0.8, 17, 2.4],
        [-0.8, 18, 1.6],
      ],
      { r: 0.1, paint: 'grey' },
    ),
    { at: [0, 10.8, 0] },
  );

  // ---- A short keel.
  const keel = facets({
    at: [-14, -2, 14, 26],
    w: line([
      [-14, 0.8],
      [-2, 3],
      [14, 3.4],
      [26, 2],
    ]),
    up: 1.5,
    down: line([
      [-14, 0.6],
      [-2, 2.6],
      [14, 2.8],
      [26, 0.8],
    ]),
    y: line([
      [-14, -3.6],
      [-2, -5],
      [26, -5],
    ]),
    belt: 0.1,
    bottom: 0.4,
    bilge: [0.86, 0.72],
    paint: tones((k) => (k < 2 ? 'iron' : k === 2 ? 'plate' : 'dark'), 'keel'),
  });
  ship.add(keel);
  ship.mirror(() => rooms(ship, keel, { v: 2.5 / 7, z: [-6, 22], seed: 'keel', on: 0.7 }));
  for (const z of [2, 9]) mainGun(ship, keel.frame(0, z, { lift: -0.1 }), 1.8, 2);
  return bake(ship);
}

export default {
  name: 'marshalate-frigate',
  class: 'frigate',
  build: frigate,
  limits: { triangles: 15000, kb: 50 }, // docs/style-guide.md
  export: EXPORT,
};
