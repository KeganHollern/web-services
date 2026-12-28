// Millstone, the Marshalate destroyer: a split prow with one great gun in the slot, heavy
// axe-head shoulders with a second pair behind them, stepped tiers and three engines.
import { line } from '../kit/index.mjs';
import { bake, cowl, drive, marking, masts } from './style-d-detail.mjs';
import { facets, prism } from './style-d-forms-marshalate.mjs';
import {
  armour,
  begin,
  BURN,
  cannon,
  chamfered,
  EXPORT,
  heatSlots,
  mainGun,
  rooms,
  smallGun,
  tier,
  tones,
  trim,
  works,
} from './marshalate-kit.mjs';

// Tones of the main hull by run, from the bottom centre up: the flat top is lighter than its slopes.
const top = (k) => ['iron', 'iron', 'iron', 'edge', 'iron', 'iron2', 'plate'][k];

export function destroyer() {
  const ship = begin();
  // ---- Main hull: a neck behind the prongs, a waist, then the stern.
  const hull = facets({
    at: [-36, -8, 24, 54, 74, 90],
    w: line([
      [-36, 13],
      [-8, 22],
      [24, 24],
      [54, 23],
      [74, 31],
      [90, 29],
    ]),
    up: line([
      [-36, 7],
      [-8, 11],
      [24, 12.6],
      [54, 12.6],
      [74, 13.6],
      [90, 12],
    ]),
    down: line([
      [-36, 7],
      [-8, 12],
      [24, 14],
      [54, 13],
      [74, 12.6],
      [90, 11],
    ]),
    paint: (k) => (k === 3 ? 'deep' : 'dark'),
  });
  ship.add(hull);
  armour(ship, hull, [4, 6], [52, 63, 74, 84], { lift: 2, gap: 0.7, paint: tones(top, 'stern') });
  armour(ship, hull, [2, 3], [44, 60, 74, 84], { lift: 1.8, gap: 0.7, paint: tones(top, 'flank') });
  armour(ship, hull, [0, 2], [-34, -10], { lift: 1.2, gap: 0.8, paint: 'iron' });
  armour(ship, hull, [1, 2], [-10, 12, 34, 54, 84], {
    lift: 1.4,
    gap: 0.9,
    paint: tones(() => 'iron', 'belly'),
  });
  // Trenches beside the tiers, full of machinery; and rooms in the belt at the stern.
  ship.mirror(() => {
    works(ship, hull, {
      lo: 5.02 / 7,
      hi: 5.98 / 7,
      z: [-22, 51],
      clusters: 6,
      share: 0.9,
      size: 2.1,
      height: [0.7, 2],
      seed: 'trench',
    });
    works(ship, hull, {
      lo: 6.05 / 7,
      hi: 0.94,
      z: [-10, 82],
      clusters: 5,
      share: 0.8,
      size: 1.8,
      height: [0.7, 1.2],
      seed: 'trench2',
    });
    works(ship, hull, {
      lo: 4.08 / 7,
      hi: 4.95 / 7,
      z: [18, 51.5],
      clusters: 3,
      share: 0.92,
      size: 2.1,
      height: [0.7, 1.5],
      seed: 'waist',
    });
    works(ship, hull, {
      lo: 2.1 / 7,
      hi: 2.92 / 7,
      z: [28, 44],
      clusters: 2,
      share: 0.9,
      size: 2.1,
      height: [0.7, 1.2],
      seed: 'waist2',
    });
    rooms(ship, hull, { v: [3.35 / 7, 3.65 / 7], z: [30, 88], seed: 'belt', on: 0.8 });
    works(ship, hull, {
      lo: 0.1,
      hi: 6.9 / 7,
      z: [84.6, 88.6],
      clusters: 1,
      share: 1,
      size: 2.1,
      height: [0.7, 1.4],
      seed: 'collar',
    });
    mainGun(ship, hull.frame(5.5 / 7, 68, { lift: 1.9 }), 2.9);
    // Heat slots over the side engine.
    ship.add(heatSlots({ w: 3.6, length: 7.6, count: 3 }), {
      at: hull.frame(5.5 / 7, 79, { lift: 2 }),
    });
  });

  ship.mirror(() => {
    // ---- Prong: a chisel, straight on the inside.
    const inner = line([
      [-104, 7.8],
      [-88, 6.8],
      [-4, 6.4],
    ]);
    const outer = line([
      [-104, 8.8],
      [-86, 13],
      [-50, 17],
      [-22, 22],
      [-4, 22],
    ]);
    const up = line([
      [-104, 0.6],
      [-86, 5],
      [-50, 8],
      [-22, 10.6],
      [-4, 11],
    ]);
    const down = line([
      [-104, 1.6],
      [-86, 7],
      [-50, 10],
      [-22, 11.4],
      [-4, 12],
    ]);
    const prong = prism(
      [-104, -86, -50, -22, -4],
      (z) => {
        const [a, b, u, d] = [inner(z), outer(z), up(z), down(z)];
        const m = b - a;
        return [
          [a, -d],
          [a + m * 0.45, -d],
          [b, -d * 0.16],
          [b, u * 0.16],
          [a + m * 0.62, u * 0.86],
          [a, u],
        ];
      },
      (k) => ['dark', 'dark', 'deep', 'iron3', 'iron3', 'deep'][k] ?? 'dark',
    );
    ship.add(prong);
    const skinTone = tones((k) => (k === 3 ? 'iron' : 'plate'), 'prong');
    armour(ship, prong, [3, 5], [-104, -88, -77, -72.6, -46, -18], {
      lift: 1.3,
      gap: 0.55,
      paint: skinTone,
    });
    armour(ship, prong, [0, 2], [-104, -80, -56, -34, -14], {
      lift: 1.1,
      gap: 0.6,
      paint: tones(() => 'iron', 'prong2'),
    });
    rooms(ship, prong, { v: 3.5 / 6, z: [-68, -24], over: 1.3, seed: 'prong3', on: 0.45 });
    rooms(ship, prong, { v: [2.3 / 6, 2.7 / 6], z: [-84, -26], seed: 'prong', on: 0.72 });
    // Light edges: along the ridge and along the outside. They draw the ship against black space.
    trim(ship, prong, [3.9 / 6, 4.12 / 6], [-103, -77.4], { over: 1.3 });
    trim(ship, prong, [3.9 / 6, 4.12 / 6], [-72.2, -18.4], { over: 1.3 });
    trim(ship, prong, [3.02 / 6, 3.3 / 6], [-103.4, -30], { over: 1.3 });
    works(ship, prong, {
      lo: 0.86,
      hi: 0.975,
      z: [-90, -14],
      clusters: 6,
      share: 0.85,
      size: 1.9,
      height: [0.7, 0.9],
      seed: 'slot',
    });
    for (const z of [-66, -50, -36]) smallGun(ship, prong, 4.45 / 6, z, 1.3);
    for (const z of [-60, -40]) smallGun(ship, prong, 0.9 / 6, z, 1.1);

    // ---- Axe-head shoulder: leading edge swept back, a barb behind.
    const a = line([
      [-42, 15],
      [22, 15],
      [36, 24],
      [54, 39],
    ]);
    const b = line([
      [-42, 16.4],
      [-14, 27],
      [6, 42],
      [28, 43.5],
      [54, 40],
    ]);
    const t = line([
      [-42, 0.4],
      [-14, 0.9],
      [6, 1],
      [28, 1],
      [54, 0.1],
    ]);
    const shoulder = prism(
      [-42, -14, 6, 22, 28, 36, 54],
      (z) => {
        const [i, o, k] = [a(z), b(z), t(z)];
        const m = o - i;
        const y = -3 - 1.5 * ((o - 16) / 27);
        return [
          [i, y - 9 * k],
          [i + m * 0.6, y - 8 * k],
          [o, y - 1.8 * k],
          [o, y + 1.8 * k],
          [i + m * 0.7, y + 8.4 * k],
          [i + m * 0.2, y + 15.2 * k],
          [i, y + 16 * k],
        ];
      },
      (k) => (k === 2 ? 'deep' : k === 3 || k === 4 ? 'iron3' : 'dark'),
    );
    ship.add(shoulder);
    const cuts = [-41, -13, 6, 27.5, 53];
    armour(ship, shoulder, [3, 4], cuts, {
      lift: 1.5,
      gap: 0.6,
      side: 0.012,
      paint: tones((k) => (k === 3 ? 'iron2' : 'iron'), 'axe'),
    });
    armour(ship, shoulder, [4, 6], [-41, -13, 6, 27.5, 53], {
      lift: 1.9,
      gap: 0.8,
      side: 0.012,
      paint: tones((k) => (k === 5 ? 'plate2' : 'plate'), 'axe2'),
    });
    armour(ship, shoulder, [0, 2], [-40, -14, 5, 28, 52], {
      lift: 1.3,
      gap: 0.7,
      paint: tones(() => 'iron', 'axe3'),
    });
    // The cutting edge: amber where it is broadest, light steel before and behind it.
    const lip = [3.03 / 7, 3.24 / 7];
    trim(ship, shoulder, lip, [-40, -13.4], { over: 1.5 });
    trim(ship, shoulder, lip, [-12.6, 27], { over: 1.5, paint: 'amber' });
    trim(ship, shoulder, [3.03 / 7, 3.3 / 7], [28, 52.6], { over: 1.5 });
    // The ridge, where the slope meets the top.
    for (const [q0, q1] of [
      [-40, -13.4],
      [-12.6, 5.6],
      [6.4, 27],
      [28, 50],
    ])
      trim(ship, shoulder, [3.96 / 7, 4.12 / 7], [q0, q1], { over: 1.7 });
    rooms(ship, shoulder, {
      v: [3.45 / 7, 3.58 / 7],
      z: [-10, 25],
      over: 1.5,
      seed: 'axe2',
      on: 0.5,
    });
    rooms(ship, shoulder, { v: [2.3 / 7, 2.7 / 7], z: [-34, 48], seed: 'axe', on: 0.8 });
    rooms(ship, shoulder, {
      v: [1.72 / 7, 1.84 / 7],
      z: [-24, 38],
      over: 1.3,
      seed: 'axe3',
      on: 0.5,
    });
    for (const z of [-22, -6.5, 1.5, 10, 18.5])
      mainGun(ship, shoulder.frame(4.5 / 7, z, { lift: 1.8 }), z < -10 ? 2.6 : 3.2);
    for (const z of [2, 14]) mainGun(ship, shoulder.frame(0.5 / 7, z, { lift: 1.2 }), 2.8);
    for (const z of [-30, 24, 33, 42]) smallGun(ship, shoulder, 4.3 / 7, z, 1.9);
    for (const z of [-20, 8, 32]) smallGun(ship, shoulder, 1.4 / 7, z, 1.3);
    // Hatches and vents, in clusters on the calm plates.
    works(ship, shoulder, {
      lo: 5.12 / 7,
      hi: 5.8 / 7,
      z: [-10, 26],
      clusters: 3,
      share: 0.4,
      size: 1.5,
      height: [0.7, 0.9],
      over: 1.9,
      fill: 0.7,
      paint: ['iron', 'plate2', 'plate3'],
      seed: 'hatch',
    });
    works(ship, shoulder, {
      lo: 3.62 / 7,
      hi: 3.9 / 7,
      z: [-8, 38],
      clusters: 3,
      share: 0.35,
      size: 1.3,
      height: [0.7, 0.9],
      over: 1.5,
      fill: 0.7,
      paint: ['iron2', 'plate3', 'iron3'],
      seed: 'hatch2',
    });
    works(ship, prong, {
      lo: 4.62 / 6,
      hi: 4.92 / 6,
      z: [-72, -20],
      clusters: 4,
      share: 0.4,
      size: 1.3,
      height: [0.7, 0.9],
      over: 1.3,
      fill: 0.75,
      paint: ['iron', 'plate2', 'plate3'],
      seed: 'hatch3',
    });
    works(ship, shoulder, {
      lo: 0.4 / 7,
      hi: 0.9 / 7,
      z: [-30, 44],
      clusters: 4,
      share: 0.4,
      size: 1.6,
      height: [0.7, 0.9],
      over: 1.3,
      fill: 0.7,
      paint: ['iron2', 'iron3', 'plate3'],
      seed: 'hatch4',
    });
    // The inside of the barb looks over the waist: machinery in the notch.
    works(ship, shoulder, {
      lo: 6.1 / 7,
      hi: 6.85 / 7,
      z: [23, 50],
      clusters: 2,
      share: 0.9,
      size: 2,
      height: [0.7, 1.1],
      seed: 'notch',
    });

    // ---- Armour blades beside the engines: a second, smaller axe head.
    const tip = line([
      [50, 24],
      [70, 40.5],
      [88, 43],
      [106, 41.5],
    ]);
    const root = line([
      [50, 22],
      [86, 27],
      [106, 40.4],
    ]);
    const thick = line([
      [50, 0.3],
      [68, 1],
      [88, 1],
      [106, 0.12],
    ]);
    const drop = (x) => 3 - (x - 22) * 0.62;
    const guard = prism(
      [50, 70, 88, 106],
      (z) => {
        const [i, o, k] = [root(z), tip(z), thick(z)];
        const m = i + (o - i) * 0.62;
        return [
          [i, drop(i) - 4.2 * k],
          [m, drop(m) - 3.8 * k],
          [o, drop(o) - 1.2 * k],
          [o, drop(o) + 1.2 * k],
          [m, drop(m) + 4.4 * k],
          [i, drop(i) + 4.6 * k],
        ];
      },
      (k) => (k === 2 ? 'deep' : k === 3 || k === 4 ? 'iron3' : 'dark'),
    );
    ship.add(guard);
    armour(ship, guard, [3, 5], [51, 71, 88, 105], {
      lift: 1,
      gap: 0.7,
      side: 0.015,
      paint: tones((k) => (k === 3 ? 'iron' : 'plate'), 'guard'),
    });
    armour(ship, guard, [0, 2], [51, 71, 88, 105], {
      lift: 0.9,
      gap: 0.7,
      side: 0.015,
      paint: tones(() => 'iron', 'guard2'),
    });
    trim(ship, guard, [3.04 / 6, 3.28 / 6], [53, 104], { over: 1 });
    trim(ship, guard, [3.94 / 6, 4.1 / 6], [54, 87.6], { over: 1 });
    rooms(ship, guard, { v: 3.55 / 6, z: [70, 87], over: 1, seed: 'guard2', on: 0.55 });
    rooms(ship, guard, { v: 2.5 / 6, z: [62, 98], seed: 'guard', on: 0.6 });
    for (const z of [74, 82]) smallGun(ship, guard, 4.5 / 6, z, 1);

    // ---- Side engine in its housing.
    const side = cowl({
      from: 84,
      to: 101,
      n: 2,
      outline: (q) => chamfered(20.4, 0.2, 9.2 - 0.9 * q, 11 - 1.4 * q, 4.4),
      wall: 1.2,
      depth: 9,
      paint: 'iron2',
      lip: 'edge',
      cut: (x, y) => 0.55 * Math.abs(y),
      crease: 3,
    });
    ship.add(side.parts);
    armour(ship, side.skin, [0, 8], [84.6, 92.6], {
      lift: 0.8,
      gap: 0.6,
      side: 0.004,
      paint: tones((k) => (k === 4 ? 'plate' : k === 3 || k === 5 ? 'iron2' : 'iron'), 'cowl'),
    });
    ship.add(drive({ r: 6.3, ...BURN, plume: 46 }), { at: [20.4, 1.5, 88.5] });
    ship.add(drive({ r: 2.2, ...BURN, small: true }), { at: [20.4, -6.6, 92] });
  });
  cannon(ship, { z0: -95, z1: -8, r: 3.6 });

  // ---- Middle engine block.
  const block = cowl({
    from: 83,
    to: 104,
    n: 2,
    outline: (q) => chamfered(0, 1, 13 - 1.2 * q, 13.4 - 1.6 * q, 5.6),
    wall: 1.4,
    depth: 11,
    paint: 'iron2',
    lip: 'edge',
    cut: (x, y) => 0.6 * Math.abs(y - 1),
    crease: 3,
  });
  ship.add(block.parts);
  armour(ship, block.skin, [0, 8], [84, 93.6], {
    lift: 0.9,
    gap: 0.6,
    side: 0.004,
    paint: tones((k) => (k === 4 ? 'plate' : k === 3 || k === 5 ? 'iron2' : 'iron'), 'block'),
  });
  ship.add(drive({ r: 8, ...BURN, plume: 58 }), { at: [0, 3.2, 88] });
  ship.add(heatSlots({ w: 5.2, length: 5.4, count: 2 }), {
    at: block.skin.frame(4.5 / 8, 91, { lift: 0.9 }),
  });
  ship.mirror(() => ship.add(drive({ r: 2.7, ...BURN, small: true }), { at: [6, -7.2, 93.5] }));

  // ---- Tiers. The third is the bridge: low and wide, with a lit line under its brow.
  const one = tier(ship, {
    at: [-32, -12, 4, 22, 40, 60, 76, 88],
    w: [
      [-32, 1],
      [4, 11.4],
      [60, 12],
      [88, 9.4],
    ],
    y0: [
      [-32, 8.6],
      [4, 11.6],
      [60, 12.6],
      [88, 11.6],
    ],
    y1: [
      [-32, 11.4],
      [4, 18],
      [60, 19.6],
      [88, 16.6],
    ],
    gap: 1.6,
    seed: 'one',
    lit: [-14, 82],
    rows: [0.31, 0.39],
    paint: 'plate',
    roof: [-24, -8, 3.5],
  });
  const two = tier(ship, {
    at: [4, 22, 40, 58, 70, 80],
    w: [
      [4, 1],
      [26, 8.4],
      [66, 9],
      [80, 7.4],
    ],
    y0: [
      [4, 17.6],
      [26, 18.6],
      [60, 19.5],
      [80, 17.4],
    ],
    y1: [
      [4, 19.4],
      [26, 23.8],
      [60, 25],
      [80, 22.6],
    ],
    gap: 1.3,
    seed: 'two',
    lit: [15, 76],
    rows: [0.34],
    paint: 'plate',
    skirt: 'iron2',
    roof: [9, 20, 31],
  });
  const bridge = tier(ship, {
    at: [31, 44, 58, 66, 73],
    w: [
      [31, 1.6],
      [46, 6.6],
      [64, 7.4],
      [73, 5.8],
    ],
    y0: [
      [31, 23.8],
      [46, 24.4],
      [60, 25],
      [73, 23.6],
    ],
    y1: [
      [31, 25.6],
      [46, 28.6],
      [62, 30.2],
      [73, 28.6],
    ],
    gap: 1.25,
    lean: 1.8,
    stern: 2.5,
    seed: 'bridge',
    paint: 'crown',
    skirt: 'iron2',
    lit: [37, 70],
  });
  // The brow.
  ship.mirror(() => {
    for (const q of [
      [32, 43.6],
      [44.4, 58],
    ])
      trim(ship, bridge.slab, [2.06 / 4, 2.94 / 4], q, { paint: 'amber' });
  });
  for (const z of [-19, -4]) mainGun(ship, one.slab.frame(1, z, { lift: 0.5 }), 3.2);
  mainGun(ship, two.slab.frame(1, 14, { lift: 0.5 }), 2.8);
  mainGun(ship, two.slab.frame(1, 23.5, { lift: 0.5 }), 3);
  ship.mirror(() => {
    for (const z of [12, 22, 32, 42, 52, 64]) smallGun(ship, one.slab, 0.79, z);
    for (const z of [34, 44, 54, 72]) smallGun(ship, two.slab, 0.8, z);
    works(ship, two.slab, {
      lo: 0.78,
      hi: 0.92,
      z: [37, 66],
      clusters: 2,
      share: 0.7,
      size: 1.4,
      height: [0.7, 0.9],
      seed: 'roof',
    });
    ship.add(
      masts(
        [
          [3.4, 63, 4.2],
          [4.4, 65, 2.8],
          [2.6, 66, 2],
        ],
        { r: 0.12, paint: 'grey' },
      ),
      { at: [0, 30, 0] },
    );
  });
  ship.add(masts([[0, 60, 5.4]], { r: 0.16, paint: 'grey', tip: 'red' }), { at: [0, 30.3, 0] });

  // ---- Underside: a keel with a hangar on each side, guns, and trenches along it.
  const keel = facets({
    at: [-26, -6, 14, 32, 50, 66, 80],
    w: line([
      [-26, 2],
      [-6, 8.6],
      [50, 9.4],
      [80, 6],
    ]),
    up: 2,
    down: line([
      [-26, 1.4],
      [-6, 6],
      [32, 7.6],
      [60, 7.2],
      [80, 2.6],
    ]),
    y: line([
      [-26, -10],
      [-6, -12.6],
      [24, -14],
      [80, -12],
    ]),
    belt: 0.1,
    bottom: 0.42,
    bilge: [0.86, 0.72],
    paint: tones((k) => (k === 0 || k === 1 ? 'iron' : k === 2 ? 'plate' : 'dark'), 'keel'),
  });
  ship.add(keel);
  ship.mirror(() => {
    works(ship, hull, {
      lo: 0.03,
      hi: 0.98 / 7,
      z: [-6, 80],
      clusters: 6,
      share: 0.85,
      size: 2.1,
      height: [0.7, 1.4],
      seed: 'under',
    });
    // Hangar: a dark mouth with a lit strip.
    trim(ship, keel, [2.1 / 7, 2.92 / 7], [15, 31], { paint: 'deep' });
    ship.add({
      ...marking(keel, {
        lo: 2.3 / 7,
        hi: 2.5 / 7,
        z: () => [16, 30],
        lift: 1.2,
        paint: '#ffb040',
        sym: false,
      }),
      light: true,
    });
    rooms(ship, keel, { v: [2.35 / 7, 2.65 / 7], z: [36, 72], seed: 'keel', on: 0.7 });
    rooms(ship, keel, { v: [2.35 / 7, 2.65 / 7], z: [-16, 12], seed: 'keel2', on: 0.7 });
    for (const z of [-2, 40, 62]) smallGun(ship, keel, 1.4 / 7, z);
  });
  for (const z of [2, 13, 52]) mainGun(ship, keel.frame(0, z, { lift: -0.1 }), 2.8);
  return bake(ship, { scale: 0.995 }); // keeps the length under 210
}

export default {
  name: 'marshalate-destroyer',
  class: 'destroyer',
  build: destroyer,
  limits: { triangles: 45000, kb: 130 }, // docs/style-guide.md
  export: EXPORT,
};
