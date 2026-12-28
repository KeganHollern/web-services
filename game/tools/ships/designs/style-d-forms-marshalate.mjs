// Big forms for the Marshalate. Facets, prongs, guns, tiers, engines; no small detail.
import { Matrix4 } from 'three';

import { createShip, line, tube, turret } from '../kit/index.mjs';
import { blade, of, shell, skinOf, thruster, usePalette } from './style-d-kit.mjs';

export const PAINT = {
  iron: '#363a43',
  plate: '#484d58',
  edge: '#8d929c',
  dark: '#22252b',
  deep: '#14161a',
  amber: '#e0a030',
};
const start = () => {
  usePalette(PAINT);
  return createShip({ paint: PAINT, light: { window: '#ffc061', engine: '#ff8a2a' } });
};

const burn = (r, opts = {}) =>
  thruster({
    r,
    facets: 8,
    core: '#fff6e0',
    glow: '#ffae45',
    edge: '#f0560f',
    bell: 'dark',
    dark: 'deep',
    ...opts,
  });

/**
 * Faceted hull: half section, bottom centre to top centre. Points as shares of the half
 * width w and of the heights up / down over the edge at y. bevel: height of the edge face.
 */
export const facets = ({
  from,
  to,
  at: zs,
  w,
  up,
  down,
  y = 0,
  belt = 0.12,
  top = 0.36,
  shoulder = [0.72, 0.72],
  bottom = 0.3,
  bilge = [0.78, 0.6],
  rake = 0,
  paint,
}) =>
  skinOf({
    at: zs ?? [from, to],
    sym: true,
    crease: 3,
    paint,
    across: (z) => {
      const [W, u, d, Y, r] = [of(w, z), of(up, z), of(down, z), of(y, z), of(rake, z)];
      const p = [
        [0, -d],
        [W * of(bottom, z), -d],
        [W * bilge[0], -d * bilge[1]],
        [W, -d * of(belt, z)],
        [W, u * of(belt, z)],
        [W * shoulder[0], u * shoulder[1]],
        [W * of(top, z), u],
        [0, u],
      ];
      return p.map(([a, b]) => [a, Y + b, r * b]);
    },
  });
/** Flat armour over runs k0 to k1 of a hull, broken at the z values in `cuts`. ends: how far each end leans, by z. */
export function armour(
  ship,
  skin,
  [k0, k1],
  cuts,
  { gap = 1, lift = 1.2, side = 0.02, paint = 'plate', rim = 'edge', ...rest } = {},
) {
  const n = skin.spans;
  for (let i = 0; i + 1 < cuts.length; i++)
    ship.add(
      shell(skin, {
        z: [cuts[i] + gap / 2, cuts[i + 1] - gap / 2],
        n: 2,
        extra: skin.zs,
        lo: k0 === 0 && skin.sym ? 0 : k0 / n + side,
        hi: k1 === n && skin.sym ? 1 : k1 / n - side,
        lift,
        bevel: 0.5,
        crease: 3,
        paint:
          typeof paint === 'function'
            ? (v, z) => paint(Math.min(n - 1, Math.floor(v * n)), z, i)
            : paint,
        rim,
        ...rest,
      }),
    );
}

/** A closed ring hull with flat faces. pts(z): points counter-clockwise from behind. */
export const prism = (at, pts, paint) => skinOf({ at, crease: 3, paint, across: pts });

/**
 * A tier: an armoured slab with a pointed front on a narrower dark base. Half widths w and
 * heights y0, y1 are lists of [z, value]; the slab has a light chamfered edge.
 */
function tier(
  ship,
  { at, w, y0, y1, base = 0.35, chamfer = 2.2, lean = 1.2, stern = 3, paint = 'plate' },
) {
  const [W, a, b] = [line(w), line(y0), line(y1)];
  const last = at.at(-1);
  const tuck = (z) => (z === last ? -stern : 0);
  ship.add(
    skinOf({
      at,
      sym: true,
      crease: 3,
      paint: 'deep',
      across: (z) => {
        const [x, lo, hi] = [W(z) * 0.86, a(z), a(z) + (b(z) - a(z)) * (base + 0.1)];
        return [
          [0, lo, tuck(z)],
          [x, lo, tuck(z)],
          [x, hi, tuck(z)],
          [0, hi, tuck(z)],
        ];
      },
    }),
  );
  const slab = skinOf({
    at,
    sym: true,
    crease: 3,
    paint: (k) => ['deep', 'iron', 'edge', paint][k] ?? 'dark',
    across: (z) => {
      const [x, lo, hi] = [W(z), a(z), b(z)];
      const foot = lo + (hi - lo) * base,
        c = Math.min(chamfer, x * 0.4);
      return [
        [0, foot, 0],
        [x, foot, 0],
        [x - Math.min(lean, x * 0.2), hi - Math.min(1, (hi - foot) * 0.3), tuck(z) * 0.7],
        [x - Math.min(lean, x * 0.2) - c * 0.5, hi, tuck(z)],
        [0, hi + 0.4, tuck(z)],
      ];
    },
  });
  ship.add(slab);
  return slab;
}

/** The bridge: a chiselled wedge with a brow over a lit slit. y, z: its foot and middle. */
function bridge(ship, { y, z, k = 1 }) {
  const at = (list) => list.map((v) => v * k + z);
  const lower = facets({
    at: at([-22, -4, 9, 14]),
    w: (q) =>
      k *
      line([
        [-22, 3],
        [-4, 8.4],
        [9, 9],
        [14, 7],
      ])((q - z) / k),
    up: (q) =>
      k *
      line([
        [-22, 1],
        [-4, 4],
        [9, 5],
        [14, 4],
      ])((q - z) / k),
    down: 0,
    y,
    belt: 0.45,
    shoulder: [0.9, 0.9],
    top: 0.7,
    paint: (i) => (i === 3 ? 'deep' : i === 4 ? 'edge' : 'iron'),
  });
  ship.add(lower);
  // The lit slit, then the roof with its overhang.
  const roof = (grow, y0, y1, paint, { ends = [-11, 1, 10, 15], ...opts } = {}) => {
    const W = (q) =>
      k *
      grow *
      line([
        [-11, 2.6],
        [1, 6.6],
        [10, 7],
        [15, 5],
      ])((q - z) / k);
    const h = (q) =>
      line([
        [-11, 0.35],
        [1, 0.9],
        [10, 1],
        [15, 0.75],
      ])((q - z) / k);
    const s = skinOf({
      at: at(ends),
      sym: true,
      crease: 3,
      paint,
      across: (q) => {
        const [w, a, b] = [W(q), y + k * y0, y + k * (y0 + (y1 - y0) * h(q))];
        return [
          [0, a],
          [w, a],
          [w * 0.98, a + (b - a) * 0.3],
          [w * 0.62, b - (b - a) * 0.1],
          [w * 0.2, b],
          [0, b],
        ];
      },
    });
    ship.add(s, opts);
  };
  roof(0.8, 2.6, 8, 'deep', { ends: [-4, 1, 10, 12] });
  roof(0.93, 3, 6.4, '#ffc766', { light: 'window', ends: [-11, 1, 10, 14.2] });
  roof(1.06, 4.7, 9.6, (i) => ['dark', 'edge', 'iron', 'plate', 'plate'][i] ?? 'dark');
}

const gun = (ship, at, size = 6.5, barrels = 3) =>
  ship.add(
    turret({ size, barrels, barrel: 1.9, aim: 3, paint: 'iron', dark: 'dark', trim: 'edge' }),
    { at },
  );

/** Two or more long guns with glowing coils: from the muzzle at z0 back to z1. */
function cannon(ship, { x = 0, y = 0, z0, z1, r = 3.4, coils = 5 }) {
  const pipe = (a, b, ra, paint, rb = ra) =>
    ship.add(tube([x, y, a], [x, y, b], ra, rb, 8), { paint, crease: 3 });
  pipe(z0 + 3, z1, r * 0.8, 'deep', r);
  pipe(z0, z0 + 13, r * 1.25, 'iron');
  pipe(z0 + 4, z0 + 6, r * 1.5, 'edge');
  ship.add(tube([x, y, z0 - 0.15], [x, y, z0 + 1], r * 0.72, r * 0.72, 8), { light: 'engine' });
  const step = (z1 - z0 - 18) / coils;
  for (let i = 0; i < coils; i++) {
    const z = z0 + 18 + i * step;
    pipe(z, z + step * 0.55, r * 1.35, 'dark');
    ship.add(tube([x, y, z + step * 0.66], [x, y, z + step * 0.82], r * 1.04, r * 1.04, 8), {
      light: 'engine',
    });
  }
}

const top = (k) => ['iron', 'iron', 'iron', 'edge', 'iron', 'plate', 'plate'][k];

function halberd() {
  const ship = start();
  // Main hull: a neck behind the prongs, a waist, then the stern.
  const hull = facets({
    at: [-36, -8, 24, 54, 76, 92],
    w: line([
      [-36, 13],
      [-8, 22],
      [24, 24],
      [54, 22],
      [76, 33],
      [92, 30],
    ]),
    up: line([
      [-36, 7],
      [-8, 11],
      [24, 13],
      [54, 13],
      [76, 14.5],
      [92, 12.5],
    ]),
    down: line([
      [-36, 7],
      [-8, 12],
      [24, 15],
      [54, 14],
      [76, 13],
      [92, 10.5],
    ]),
    paint: (k) => (k === 3 ? 'deep' : 'dark'),
  });
  ship.add(hull);
  armour(ship, hull, [4, 6], [46, 66, 91], { lift: 2.4, paint: top });
  armour(ship, hull, [2, 3], [40, 66, 91], { lift: 2.2, paint: top });
  armour(ship, hull, [6, 7], [-34, 91], { lift: 0.8, paint: top });
  armour(ship, hull, [0, 2], [-34, 4, 44, 88], { lift: 1.4, paint: 'iron' });

  ship.mirror(() => {
    // Prong: a chisel, straight on the inside.
    const inner = line([
      [-104, 7.8],
      [-88, 6.6],
      [-4, 6.2],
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
          [b, -d * 0.14],
          [b, u * 0.14],
          [a + m * 0.62, u * 0.86],
          [a, u],
        ];
      },
      (k) => ['dark', 'dark', 'deep', 'dark', 'dark', 'deep'][k] ?? 'dark',
    );
    ship.add(prong);
    armour(ship, prong, [3, 5], [-104, -76, -72, -42, -18], {
      lift: 1.4,
      paint: (k, z, i) => (i === 1 ? 'amber' : k === 3 ? 'iron' : 'plate'),
    });
    armour(ship, prong, [0, 2], [-104, -62, -14], { lift: 1.2, paint: 'iron' });

    // Axe-head shoulder: leading edge swept back, a barb behind.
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
          [o, y - 1.6 * k],
          [o, y + 1.6 * k],
          [i + m * 0.7, y + 8.4 * k],
          [i + m * 0.2, y + 15.6 * k],
          [i, y + 16.4 * k],
        ];
      },
      (k) => (k === 2 ? 'deep' : 'dark'),
    );
    ship.add(shoulder);
    armour(ship, shoulder, [3, 6], [-41, 5, 27, 53], {
      lift: 1.8,
      side: 0.012,
      paint: (k) => ['', '', '', 'iron', 'plate', 'plate'][k],
    });
    armour(ship, shoulder, [0, 2], [-40, 5, 52], { lift: 1.4, paint: 'iron' });
    gun(ship, shoulder.frame(4.5 / 7, -4, { lift: 2 }));
    gun(ship, shoulder.frame(4.45 / 7, 17, { lift: 2 }));

    // Hip blades beside the engines.
    ship.add(
      blade({
        lead: [
          [27, 1, 50],
          [38, -5, 76],
          [42, -9, 92],
        ],
        trail: [
          [27, 1, 90],
          [38, -5, 98],
          [42, -9, 106],
        ],
        thick: [9, 2],
        facet: true,
        straight: true,
        paint: 'iron',
        edge: 'edge',
        tail: 'dark',
      }),
    );
    ship.add(burn(8), { at: [21, 0.4, 88] });
    ship.add(burn(3.6), { at: [9.6, -7, 91] });
  });
  cannon(ship, { z0: -94, z1: -8, r: 3.7 });

  tier(ship, {
    at: [-30, 4, 60, 90],
    w: [
      [-30, 1.5],
      [4, 13.5],
      [60, 13.5],
      [90, 10],
    ],
    y0: [
      [-30, 9],
      [4, 11],
      [90, 9],
    ],
    y1: [
      [-30, 12],
      [4, 19],
      [60, 20],
      [90, 15],
    ],
  });
  tier(ship, {
    at: [2, 26, 68, 82],
    w: [
      [2, 1.5],
      [26, 9.5],
      [68, 9.5],
      [82, 7],
    ],
    y0: [
      [2, 17],
      [26, 19],
      [82, 16],
    ],
    y1: [
      [2, 20],
      [26, 26],
      [68, 26.5],
      [82, 23],
    ],
    paint: 'iron',
  });
  bridge(ship, { y: 24.4, z: 57, k: 1.05 });
  gun(ship, new Matrix4().makeTranslation(0, 19, 6), 7);
  ship.add(burn(10), { at: [0, 3.4, 88] });
  return ship;
}

function trident() {
  const ship = start();
  // The ram: a long chisel that becomes the hull.
  const hull = facets({
    at: [-105, -84, -40, -4, 30, 60, 80, 92],
    w: line([
      [-105, 1.2],
      [-84, 6],
      [-40, 11],
      [-4, 17],
      [30, 20],
      [60, 20],
      [80, 27],
      [92, 24],
    ]),
    up: line([
      [-105, 0.6],
      [-84, 4.5],
      [-40, 8.6],
      [-4, 12],
      [30, 14],
      [60, 14],
      [92, 11],
    ]),
    down: line([
      [-105, 5],
      [-84, 8.5],
      [-40, 11.6],
      [-4, 14],
      [30, 15],
      [60, 13.6],
      [92, 9],
    ]),
    top: line([
      [-105, 0.3],
      [-40, 0.3],
      [30, 0.4],
    ]),
    paint: (k) => (k === 3 ? 'deep' : 'dark'),
  });
  ship.add(hull);
  const nose = (k, z, i) => (i === 1 ? 'amber' : top(k));
  armour(ship, hull, [4, 7], [-105, -72, -68, -38, 0], { lift: 1.5, paint: nose });
  armour(ship, hull, [4, 6], [46, 70, 91], { lift: 2.4, paint: top });
  armour(ship, hull, [0, 3], [-105, -72, -28, 14, 54, 90], { lift: 1.6, paint: top });

  ship.mirror(() => {
    // Claw: out from the hull, then forward to a point.
    const a = line([
      [-70, 32.6],
      [-46, 27],
      [-20, 24],
      [-2, 14],
      [44, 14],
      [60, 22],
    ]);
    const b = line([
      [-70, 33.6],
      [-46, 38],
      [-10, 43],
      [16, 42],
      [44, 32],
      [60, 24],
    ]);
    const t = line([
      [-70, 0.2],
      [-46, 0.62],
      [-10, 1],
      [30, 1],
      [60, 0.5],
    ]);
    const claw = prism(
      [-70, -46, -20, -10, -2, 16, 44, 60],
      (z) => {
        const [i, o, k] = [a(z), b(z), t(z)];
        const m = o - i,
          y = -2;
        return [
          [i, y - 8 * k],
          [i + m * 0.6, y - 9 * k],
          [o, y - 1.6 * k],
          [o, y + 1.6 * k],
          [i + m * 0.66, y + 9.4 * k],
          [i + m * 0.16, y + 13 * k],
          [i, y + 11 * k],
        ];
      },
      (k) => (k === 2 ? 'deep' : 'dark'),
    );
    ship.add(claw);
    armour(ship, claw, [3, 6], [-70, -43, -39, -9, 17, 45], {
      lift: 1.7,
      side: 0.012,
      paint: (k, z, i) => (i === 1 ? 'amber' : ['', '', '', 'iron', 'plate', 'plate'][k]),
    });
    armour(ship, claw, [0, 2], [-68, -30, 20, 58], { lift: 1.4, paint: 'iron' });
    cannon(ship, { x: 20.5, y: -1.4, z0: -62, z1: -4, r: 2.5, coils: 4 });
    gun(ship, claw.frame(4.5 / 7, -24, { lift: 2 }), 6);
    gun(ship, claw.frame(4.5 / 7, 6, { lift: 2 }), 7);
    ship.add(
      blade({
        lead: [
          [24, 1, 48],
          [33, -5, 74],
          [37, -8, 92],
        ],
        trail: [
          [24, 1, 90],
          [33, -5, 98],
          [37, -8, 106],
        ],
        thick: [9, 2],
        facet: true,
        straight: true,
        paint: 'iron',
        edge: 'edge',
        tail: 'dark',
      }),
    );
    ship.add(burn(6.6), { at: [17.5, 0.4, 88] });
    ship.add(burn(3.6), { at: [8.6, -6, 91] });
  });
  tier(ship, {
    at: [-24, 10, 60, 90],
    w: [
      [-24, 1.5],
      [10, 13],
      [60, 13.5],
      [90, 10],
    ],
    y0: [
      [-24, 10],
      [10, 12],
      [90, 9],
    ],
    y1: [
      [-24, 13],
      [10, 20.4],
      [60, 21],
      [90, 15],
    ],
  });
  tier(ship, {
    at: [6, 32, 68, 82],
    w: [
      [6, 1.5],
      [32, 9.5],
      [68, 9.5],
      [82, 7],
    ],
    y0: [
      [6, 18],
      [32, 20],
      [82, 16],
    ],
    y1: [
      [6, 21],
      [32, 27],
      [68, 27.5],
      [82, 23.4],
    ],
    paint: 'iron',
  });
  bridge(ship, { y: 25.4, z: 57, k: 1.05 });
  ship.add(burn(8.4), { at: [0, 4, 88] });
  return ship;
}

function maul() {
  const ship = start();
  // Two jaws, one over the other, with the gun between them.
  const upper = facets({
    at: [-104, -88, -50, -14, 20, 60, 90],
    w: line([
      [-104, 1],
      [-88, 5],
      [-50, 11.4],
      [-14, 19],
      [20, 23],
      [60, 20],
      [90, 20],
    ]),
    up: line([
      [-104, 0.8],
      [-88, 4],
      [-50, 8.4],
      [-14, 10],
      [20, 11.4],
      [90, 10],
    ]),
    down: line([
      [-104, 3.4],
      [-88, 4.6],
      [-50, 5],
      [-14, 6],
      [90, 8],
    ]),
    y: line([
      [-104, 0.5],
      [-50, 6],
      [20, 9],
      [90, 8],
    ]),
    belt: 0.2,
    top: line([
      [-104, 0.2],
      [-50, 0.26],
      [20, 0.44],
    ]),
    bottom: 0.5,
    paint: (k) => (k === 3 ? 'deep' : 'dark'),
  });
  ship.add(upper);
  armour(ship, upper, [4, 7], [-104, -70, -66, -40, -10, 24, 58, 88], {
    lift: 1.7,
    paint: (k, z, i) => (i === 1 ? 'amber' : top(k)),
  });
  armour(ship, upper, [1, 3], [-104, -84, -46, -10], { lift: 1, paint: 'iron' });
  const lower = facets({
    at: [-80, -62, -30, 0, 30, 60, 86],
    w: line([
      [-80, 0.8],
      [-62, 4.6],
      [-30, 10.4],
      [0, 16],
      [30, 18],
      [60, 16],
      [86, 15],
    ]),
    up: line([
      [-80, 1.4],
      [-62, 3],
      [-30, 4],
      [86, 6],
    ]),
    down: line([
      [-80, 2],
      [-62, 6],
      [-30, 9.6],
      [0, 12],
      [30, 12],
      [86, 7],
    ]),
    y: line([
      [-80, -9],
      [-30, -11],
      [20, -11],
      [86, -8],
    ]),
    belt: 0.16,
    paint: (k) => (k === 3 ? 'deep' : 'dark'),
  });
  ship.add(lower);
  armour(ship, lower, [0, 3], [-80, -56, -18, 20, 54, 84], { lift: 1.6, paint: top });
  armour(ship, lower, [4, 6], [-80, -56, -18], { lift: 1, paint: top });
  cannon(ship, { y: -1.6, z0: -88, z1: -14, r: 3.4 });
  ship.mirror(() => {
    // Cheek: a tall leaning slab of armour that ties the jaws together.
    const o = line([
      [-34, 18],
      [-6, 27],
      [18, 31],
      [50, 26],
      [76, 29],
      [92, 26],
    ]);
    const u = line([
      [-34, 2],
      [-6, 13],
      [18, 16],
      [50, 15],
      [76, 15],
      [92, 11],
    ]);
    const d = line([
      [-34, 3],
      [-6, 14],
      [18, 17],
      [50, 15],
      [76, 14],
      [92, 10],
    ]);
    const cheek = prism(
      [-34, -6, 18, 50, 76, 92],
      (z) => [
        [12, -d(z)],
        [o(z) - 8, -d(z)],
        [o(z), -d(z) * 0.16],
        [o(z), u(z) * 0.2],
        [o(z) - 7, u(z)],
        [12, u(z) + 1],
      ],
      (k) => (k === 2 ? 'deep' : 'dark'),
    );
    ship.add(cheek);
    armour(ship, cheek, [3, 5], [-34, -4, 34, 62, 91], {
      lift: 2,
      paint: (k) => (k === 3 ? 'iron' : 'plate'),
    });
    armour(ship, cheek, [0, 2], [-32, -2, 34, 62, 90], { lift: 1.8, paint: 'iron' });
    gun(ship, cheek.frame(4.5 / 6, 14, { lift: 2 }), 6.5);
    gun(ship, cheek.frame(4.5 / 6, 48, { lift: 2 }), 6.5);
    ship.add(
      blade({
        lead: [
          [26, -4, 38],
          [34, -13, 70],
          [38, -18, 90],
        ],
        trail: [
          [26, -4, 88],
          [34, -13, 96],
          [38, -18, 104],
        ],
        thick: [8, 1.6],
        facet: true,
        straight: true,
        paint: 'iron',
        edge: 'edge',
        tail: 'dark',
      }),
    );
    ship.add(burn(6), { at: [17.5, 7, 89] });
    ship.add(burn(6), { at: [17.5, -7.4, 89] });
  });
  tier(ship, {
    at: [-20, 14, 60, 90],
    w: [
      [-20, 1.5],
      [14, 12],
      [60, 12.5],
      [90, 9],
    ],
    y0: [
      [-20, 16],
      [14, 18],
      [90, 15],
    ],
    y1: [
      [-20, 19.4],
      [14, 26],
      [60, 26.6],
      [90, 21],
    ],
  });
  bridge(ship, { y: 24.8, z: 56, k: 1.15 });
  ship.add(facets({ at: [-24, 30], w: 15, up: 9, down: 9, y: -1, belt: 0.5, paint: 'deep' }));
  ship.add(burn(8), { at: [0, 0, 87] });
  return ship;
}

export default {
  name: 'style-d-forms-marshalate',
  class: 'destroyer',
  export: {
    bits: { NORMAL: 8 },
    aoSteps: [0.12, 0.25, 0.36, 0.46, 0.55, 0.63, 0.7, 0.77, 0.83, 0.89, 0.95, 1],
  },
  variants: { halberd, trident, maul },
};
