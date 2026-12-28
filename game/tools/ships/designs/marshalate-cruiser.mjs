// Mattock, the Marshalate cruiser: a head and a haft. The head is one broad
// arrow with barbs, the gun in its split point and a ploughshare under it; a slim body with guns
// down both sides pushes from behind. The bridge stands right behind the head, not at the stern.
import { line } from '../kit/index.mjs';
import { bake, marking, masts } from './style-d-detail.mjs';
import { facets, prism } from './style-d-forms-marshalate.mjs';
import {
  armour,
  begin,
  burner,
  cannon,
  EXPORT,
  GAP,
  heatSlots,
  mainGun,
  rooms,
  smallGun,
  tier,
  tones,
  trim,
  works,
} from './marshalate-kit.mjs';

const top = (k) => ['iron', 'iron', 'iron', 'edge', 'iron', 'iron2', 'plate'][k];

function cruiser() {
  const ship = begin();
  // ---- The haft: a long body that widens again for the engines.
  const hull = facets({
    at: [-34, -14, 6, 30, 42, 54],
    w: line([
      [-34, 10],
      [-14, 13],
      [6, 12.8],
      [30, 12],
      [42, 18.4],
      [54, 17.6],
    ]),
    up: line([
      [-34, 5],
      [-14, 8],
      [30, 8.8],
      [42, 9.6],
      [54, 8.8],
    ]),
    down: line([
      [-34, 5],
      [-14, 8.4],
      [6, 9.4],
      [30, 8.8],
      [54, 8],
    ]),
    paint: (k) => (k === 3 ? 'deep' : k > 3 ? 'iron3' : 'dark'),
  });
  ship.add(hull);
  armour(ship, hull, [4, 6], [29, 41.6, 53.6], { lift: 1.3, paint: tones(top, 'stern') });
  armour(ship, hull, [2, 3], [29, 42, 53.6], { lift: 1.2, paint: tones(top, 'flank') });
  armour(ship, hull, [4, 5], [2, 15.4, 28.4], {
    lift: 1,
    side: 0.016,
    paint: tones('iron2', 'side'),
  });
  armour(ship, hull, [0, 2], [-33, -8, 12, 31, 53.6], {
    lift: 1,
    side: 0.02,
    paint: tones('iron', 'belly'),
  });
  armour(ship, hull, [4, 6], [-13, 1], { lift: 1, paint: tones(top, 'neck') });
  ship.mirror(() => {
    trim(ship, hull, [4.04 / 7, 4.22 / 7], [29.6, 53], { over: 1.3 });
    trim(ship, hull, [4.04 / 7, 4.22 / 7], [2.4, 28], { over: 1 });
    works(ship, hull, { lo: 5.04 / 7, hi: 5.96 / 7, z: [2, 28], clusters: 3, seed: 'trench' });
    works(ship, hull, {
      lo: 2.1 / 7,
      hi: 2.9 / 7,
      z: [6, 28],
      clusters: 2,
      height: [0.7, 1.1],
      seed: 'flank',
    });
    rooms(ship, hull, { v: [3.36 / 7, 3.66 / 7], z: [6, 53], seed: 'belt', on: 0.8 });
    // The broadside: four turrets down each side of the haft.
    for (const z of [6, 13, 20, 26.4])
      mainGun(ship, hull.frame(4.56 / 7, z, { lift: 0.9 }), 2.5, 2);
    ship.add(heatSlots({ w: 2.4, length: 4.4, count: 2 }), {
      at: hull.frame(5.5 / 7, 47.6, { lift: 1.3 }),
    });
    for (const z of [33.5, 38.5]) smallGun(ship, hull, 5.4 / 7, z, 1.3);

    // ---- The head. First its cutting edge: two broad prongs with the gun between them.
    const [a, b] = [
      line([
        [-65, 4.4],
        [-50, 3.9],
        [-8, 3.7],
      ]),
      line([
        [-65, 6],
        [-50, 11],
        [-30, 17],
        [-8, 20],
      ]),
    ];
    const [u, d] = [
      line([
        [-65, 0.5],
        [-50, 3.9],
        [-30, 6.6],
        [-8, 7.8],
      ]),
      line([
        [-65, 1.3],
        [-50, 5],
        [-30, 7.4],
        [-8, 8.4],
      ]),
    ];
    const prong = prism(
      [-65, -50, -30, -8],
      (z) => {
        const [i, o] = [a(z), b(z)],
          m = o - i;
        return [
          [i, -d(z)],
          [i + m * 0.45, -d(z)],
          [o, -d(z) * 0.18],
          [o, u(z) * 0.18],
          [i + m * 0.6, u(z) * 0.86],
          [i, u(z)],
        ];
      },
      (k) => ({ 2: 'deep', 3: 'iron3', 4: 'iron3', 5: 'deep' })[k] ?? 'dark',
    );
    ship.add(prong);
    const tone = tones((k) => (k === 3 ? 'iron' : 'plate'), 'prong');
    armour(ship, prong, [3, 5], [-65, -52.6, -48.6, -45, -30, -12], {
      lift: 1,
      paint: tone,
    });
    armour(ship, prong, [0, 2], [-65, -46, -26, -12], {
      lift: 0.9,
      paint: tones('iron', 'prong2'),
    });
    for (const q of [
      [-64.4, -48.9],
      [-44.7, -33],
    ]) {
      trim(ship, prong, [3.03 / 6, 3.26 / 6], q, { over: 1 });
      trim(ship, prong, [3.92 / 6, 4.1 / 6], q, { over: 1 });
    }
    rooms(ship, prong, { v: [2.3 / 6, 2.7 / 6], z: [-55, -40], seed: 'prong', on: 0.75 });
    works(ship, prong, {
      lo: 0.86,
      hi: 0.975,
      z: [-56, -12],
      clusters: 4,
      size: 1.7,
      height: [0.7, 0.9],
      seed: 'slot',
    });
    for (const z of [-40, -34]) smallGun(ship, prong, 4.5 / 6, z, 1);

    // ---- The blade of the head: one long edge that opens towards the barb, its widest point.
    const [i0, o0, t] = [
      line([
        [-46, 9],
        [-6, 12.4],
        [10, 15],
        [33, 34.4],
      ]),
      line([
        [-46, 12],
        [-16, 26.6],
        [2, 33.4],
        [18, 36.4],
        [33, 35.4],
      ]),
      line([
        [-46, 0.42],
        [-16, 0.9],
        [2, 1],
        [18, 0.82],
        [33, 0.08],
      ]),
    ];
    const head = prism(
      [-46, -16, 2, 10, 18, 33],
      (z) => {
        const [i, o, k] = [i0(z), o0(z), t(z)];
        const m = o - i,
          y = -1.4 - (o - 12) * 0.13;
        return [
          [i, y - 6.6 * k],
          [i + m * 0.6, y - 5.8 * k],
          [o, y - 1.5 * k],
          [o, y + 1.5 * k],
          [i + m * 0.66, y + 6.6 * k],
          [i + m * 0.22, y + 11 * k],
          [i, y + 11.6 * k],
        ];
      },
      (k) => (k === 2 ? 'deep' : k === 3 || k === 4 ? 'iron3' : 'dark'),
    );
    ship.add(head);
    armour(ship, head, [3, 4], [-45.6, -16, 10, 32.4], {
      lift: 1.2,
      paint: tones((k) => (k === 3 ? 'iron2' : 'iron'), 'head'),
    });
    armour(ship, head, [4, 6], [-45.6, -28, -9, 10, 32.4], {
      lift: 1.4,
      paint: tones((k) => (k === 5 ? 'plate2' : 'plate'), 'head2'),
    });
    armour(ship, head, [0, 2], [-45, -18, 8, 32], { lift: 1, paint: tones('iron', 'head3') });
    const lip = [3.03 / 7, 3.28 / 7];
    trim(ship, head, lip, [-45, -16.4], { over: 1.2 });
    trim(ship, head, lip, [-15.6, 9.6], { over: 1.2, paint: 'amber' });
    trim(ship, head, lip, [10.4, 32], { over: 1.2 });
    for (const q of [
      [-45, -28.4],
      [-27.6, -9.4],
      [-8.6, 9.6],
      [10.4, 30],
    ])
      trim(ship, head, [3.95 / 7, 4.12 / 7], q, { over: 1.35 });
    rooms(ship, head, { v: [2.3 / 7, 2.7 / 7], z: [-40, 29], seed: 'head', on: 0.8 });
    rooms(ship, head, { v: 3.55 / 7, z: [-24, 8], over: 1.2, seed: 'head2', on: 0.6 });
    for (const z of [-24, -17, -4.6, 1.4])
      mainGun(ship, head.frame(4.5 / 7, z, { lift: 1.3 }), 2.6);
    mainGun(ship, head.frame(0.6 / 7, -6, { lift: 0.9 }), 2.4, 2);
    for (const z of [-33, 14, 20]) smallGun(ship, head, 4.35 / 7, z, 1.4);
    works(ship, head, {
      lo: 5.15 / 7,
      hi: 5.8 / 7,
      z: [-24, 8],
      clusters: 2,
      share: 0.45,
      size: 1.4,
      height: [0.7, 0.9],
      over: 1.4,
      fill: 0.7,
      paint: ['iron', 'plate2', 'plate3'],
      seed: 'hatch',
    });
    works(ship, head, {
      lo: 6.1 / 7,
      hi: 6.85 / 7,
      z: [12, 29],
      clusters: 2,
      height: [0.7, 1],
      seed: 'notch',
    });

    // ---- Side engines, set into the wide stern.
    burner(ship, { x: 12.4, y: 0.2, w: 6.2, h: 7.2, z: [49, 62], r: 4.4, slots: 0, seed: 'side' });
  });
  cannon(ship, { z0: -58.6, z1: -10, r: 2.7, coils: 4 });
  burner(ship, { y: 0.8, w: 8.2, h: 9, z: [50, 65], r: 5.4, small: 1.8, slots: 2, seed: 'mid' });

  // ---- The deck, and on its front half the bridge.
  const deck = tier(ship, {
    at: [-32, -16, 0, 20, 38, 51],
    w: [
      [-32, 1],
      [-12, 7.6],
      [28, 7.6],
      [51, 6],
    ],
    y0: [
      [-32, 5.6],
      [-12, 8.2],
      [51, 8.8],
    ],
    y1: [
      [-32, 7.6],
      [-12, 12.6],
      [10, 13.6],
      [51, 11.2],
    ],
    gap: 1.2,
    seed: 'deck',
    lit: [-18, 48],
    rows: [0.36],
  });
  const bridge = tier(ship, {
    at: [-12, 0, 12, 22, 29],
    w: [
      [-12, 1.2],
      [0, 5],
      [14, 5.8],
      [29, 4.2],
    ],
    y0: [
      [-12, 12.4],
      [0, 13.2],
      [29, 12.6],
    ],
    y1: [
      [-12, 14],
      [0, 17.4],
      [13, 19.4],
      [29, 17.4],
    ],
    gap: 1.1,
    lean: 1.5,
    stern: 2.4,
    seed: 'bridge',
    lit: [-5, 27],
    paint: 'crown',
    skirt: 'iron2',
  });
  ship.mirror(() => {
    for (const q of [
      [-11, -0.3],
      [0.3, 12],
    ])
      trim(ship, bridge.slab, [2.06 / 4, 2.94 / 4], q, { paint: 'amber' });
    for (const z of [33, 43]) smallGun(ship, deck.slab, 0.8, z);
    ship.add(
      masts(
        [
          [2.4, 21, 3.4],
          [3, 23, 2.2],
        ],
        { r: 0.12, paint: 'grey' },
      ),
      { at: [0, 18.4, 0] },
    );
  });
  mainGun(ship, deck.slab.frame(1, -19, { lift: 0.4 }), 2.7);
  for (const z of [34.5, 42]) mainGun(ship, deck.slab.frame(1, z, { lift: 0.4, yaw: 180 }), 2.7);

  // ---- The ploughshare: a deep keel under the head.
  const share = facets({
    at: [-44, -22, -4, 14, 32],
    w: line([
      [-44, 1],
      [-22, 5],
      [-4, 6.4],
      [32, 3.6],
    ]),
    up: 2,
    down: line([
      [-44, 1.4],
      [-22, 7.6],
      [-4, 11],
      [14, 8.6],
      [32, 1.6],
    ]),
    y: line([
      [-44, -4.4],
      [-22, -7],
      [32, -8.4],
    ]),
    belt: 0.16,
    bottom: 0.2,
    bilge: [0.72, 0.66],
    paint: tones(
      (k) => (k === 0 ? 'edge' : k === 1 ? 'iron' : k === 2 ? 'plate' : 'dark'),
      'share',
    ),
  });
  ship.add(share);
  ship.mirror(() => {
    // Hangar in the side of the keel.
    trim(ship, share, [2.12 / 7, 2.9 / 7], [-6, 9], { paint: 'deep' });
    ship.add({
      ...marking(share, {
        lo: 2.34 / 7,
        hi: 2.58 / 7,
        z: () => [-5, 8],
        lift: 0.7 + GAP,
        paint: '#ffb040',
        sym: false,
      }),
      light: true,
    });
    rooms(ship, share, { v: 2.5 / 7, z: [-28, -8], seed: 'share', on: 0.7 });
    works(ship, hull, {
      lo: 0.06,
      hi: 0.98 / 7,
      z: [14, 50],
      clusters: 3,
      over: 0.9,
      height: [0.7, 0.9],
      seed: 'under',
    });
  });
  mainGun(ship, share.frame(0, -30, { lift: -0.1 }), 2.2, 2);
  return bake(ship);
}

export default {
  name: 'marshalate-cruiser',
  class: 'cruiser',
  build: cruiser,
  limits: { triangles: 25000, kb: 80 }, // docs/style-guide.md
  export: EXPORT,
};
