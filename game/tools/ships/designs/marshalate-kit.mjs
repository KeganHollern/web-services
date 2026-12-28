// What the three ships of the Marshalate share: paint, armour, tiers, guns and engines. Built on
// the shared forms (style-d-*). Two rules come from the game's battle camera:
// - Layers keep half a unit or more between them (GAP): less flickers at normal zoom.
// - A destroyer is about 65 pixels long, so tone changes from plane to plane and light edges are
//   2 units wide. Thin lines across the hull only make grain there.
import { createShip, line, rng, soup, tube } from '../kit/index.mjs';
import { rgba } from '../kit/mesh.mjs';
import { cowl, drive, gun, lights, machinery, marking, pointDefence } from './style-d-detail.mjs';
import { of, shell, skinOf, usePalette } from './style-d-kit.mjs';

export const GAP = 0.5;

// Blue enough that the game's warm tint leaves them grey, and not brown. Each step from deep to
// edge is about twice as light as the one before.
export const PAINT = {
  crown: '#97a4b8',
  plate: '#76839a',
  plate2: '#7f8ca3',
  plate3: '#6c788e',
  iron: '#525b6b',
  iron2: '#596374',
  iron3: '#4a5261',
  edge: '#b3c0d4',
  rim: '#66728a',
  line: '#3a414d',
  grey: '#667186',
  mid: '#4a5260',
  dark: '#2c323b',
  deep: '#13161b',
  amber: '#e8a42c',
};
export const ROOMS = ['#fff0cf', '#ffc061', '#ffc061', '#f09a3a'];
export const BURN = {
  facets: 8,
  core: '#fff6e0',
  glow: '#ffae45',
  edge: '#f0560f',
  bell: 'grey',
  dark: 'deep',
};
export const EXPORT = { bits: { POSITION: 12, NORMAL: 7 }, shade: 1 }; // bake() has put the shade in

export const begin = () => {
  usePalette(PAINT);
  return createShip({ paint: PAINT, light: { window: '#ffc061', engine: '#ff8a2a' } });
};

/** Neighbouring plates differ a little in tone, so that a dark hull still shows its build. */
export const tones = (family, seed) => {
  const r = rng(`tone/${seed}`);
  const known = new Map();
  return (k, z, i = Math.round(z)) => {
    const key = `${k}/${i}`;
    if (!known.has(key)) known.set(key, r.pick(['', '2', '3', '']));
    const name = typeof family === 'function' ? family(k) : family;
    return /^(plate|iron)$/.test(name) ? name + known.get(key) : name;
  };
};

/**
 * Flat armour over runs k0 to k1 of a skin, broken at the z values in `cuts`. `lips`: runs at
 * its long sides that are painted as a light edge.
 */
export function armour(
  ship,
  skin,
  [k0, k1],
  cuts,
  { gap = 0.6, lift = 1, side = 0.012, paint = 'plate', rim = 'rim', sink = 0.4, ...rest } = {},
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
        sink,
        bevel: 0.45,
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

/** A raised strip along a skin: the light edges and the amber ones. lo, hi: across the skin. */
export const trim = (ship, skin, [lo, hi], z, { over = 0, lift = 0.7, paint = 'edge' } = {}) =>
  ship.add(
    shell(skin, {
      z,
      n: 2,
      extra: skin.zs,
      lo,
      hi,
      lift: over + lift,
      sink: -over + 0.1,
      bevel: 0.2,
      crease: 3,
      paint,
    }),
  );

/** Windows in rows. */
export const rooms = (ship, skin, opts) =>
  ship.add(lights(skin, { colors: ROOMS, lift: GAP, step: 1.4, ...opts }));

export const works = (ship, skin, opts) =>
  ship.add(machinery(skin, { size: 2.1, height: [0.8, 1.8], share: 0.9, ...opts }));

export const mainGun = (ship, at, size = 3.1, barrels = 3) =>
  ship.add(
    gun({ size, barrels, reach: 1.9, aim: 4, paint: 'plate2', dark: 'dark', trim: 'edge' }),
    { at },
  );
export const smallGun = (ship, skin, v, z, over = 0) =>
  ship.add(pointDefence({ size: 1.05, paint: 'plate2', dark: 'dark' }), {
    at: skin.frame(v, z, { lift: of(over, z) - 0.05 }),
  });

/**
 * A tier: armoured slab with a pointed front, over a dark wall with lit rooms. Lists of
 * [z, value]: half width w, foot y0, roof y1. gap: height of the wall. roof: plates on top,
 * from the front to the last value.
 */
export function tier(
  ship,
  {
    at,
    w,
    y0,
    y1,
    gap = 1.5,
    lean = 1.4,
    chamfer = 1.8,
    stern = 3,
    seed,
    lit,
    rows = [],
    roof = [],
    paint = 'plate',
    skirt = 'iron',
  },
) {
  const [W, A, B] = [line(w), line(y0), line(y1)];
  const [first, last] = [at[0], at.at(-1)];
  const g = (z) => gap * Math.min(1, (z - first) / 12);
  const tuck = (z) => (z === last ? -stern : 0);
  const wall = skinOf({
    at,
    sym: true,
    crease: 3,
    paint: 'deep',
    across: (z) => {
      const x = W(z) * 0.88,
        d = tuck(z) * 0.6;
      return [
        [0, A(z) - 2.5, d],
        [x, A(z) - 2.5, d],
        [x, A(z) + g(z) + 0.2, d],
        [0, A(z) + g(z) + 0.2, d],
      ];
    },
  });
  ship.add(wall);
  const slab = skinOf({
    at,
    sym: true,
    crease: 3,
    paint: tones((k) => ['deep', skirt, 'edge', paint][k] ?? 'iron3', seed),
    across: (z) => {
      const [x, a, b] = [W(z), A(z) + g(z), B(z)];
      const l = Math.min(lean, x * 0.2),
        c = Math.min(chamfer, x * 0.35),
        h = Math.max(0.2, b - a);
      return [
        [0, a, 0],
        [x, a, 0],
        [x - l, b - Math.min(c * 0.5, h * 0.3), tuck(z) * 0.75],
        [x - l - c, b, tuck(z)],
        [0, b + 0.4, tuck(z)],
      ];
    },
  });
  ship.add(slab);
  if (roof.length)
    armour(ship, slab, [3, 4], roof, { lift: 0.6, side: 0.02, paint: tones(paint, `${seed}r`) });
  ship.mirror(() => {
    rooms(ship, wall, {
      v: (z) => (2.5 + g(z) * 0.5) / (2.7 + g(z)) / 3 + 1 / 3,
      z: lit,
      seed: `${seed}w`,
      step: 1.2,
      on: 0.85,
    });
    if (rows.length)
      rooms(ship, slab, { v: rows, z: [lit[0], lit[1] - 3], seed: `${seed}s`, on: 0.68 });
  });
  // Rooms in the back wall.
  const s = soup(),
    r = rng(`${seed}/stern`);
  const [x, a, b] = [W(last), A(last) + gap, B(last)];
  for (let y = a + 0.7; y < b - 0.8; y += 0.75)
    for (let q = -x + 1.8 + (y - a) * 0.5; q < x - 2 - (y - a) * 0.5; q += 0.85) {
      if (r.chance(0.45)) continue;
      const z = (h) => last - (stern * (h - a)) / (b - a) + GAP;
      const c = rgba(r.pick(ROOMS));
      s.quad(
        [q + 0.44, y, z(y)],
        [q + 0.44, y + 0.26, z(y + 0.26)],
        [q, y + 0.26, z(y + 0.26)],
        [q, y, z(y)],
        c,
        c,
        c,
        c,
      );
    }
  ship.add({ geometry: s.geometry(), light: true });
  return { slab, wall };
}

/** The great gun: a barrel between rails, with glowing coils and a hollow muzzle. */
export function cannon(ship, { y = 0, z0, z1, r = 3.4, coils = 6, rails = true }) {
  const pipe = (a, b, ra, paint, rb = ra) =>
    ship.add(tube([0, y, a], [0, y, b], ra, rb, 8), { paint, crease: 3 });
  pipe(z0 + 9, z1, r * 0.78, 'dark', r);
  // Muzzle: thick ring round a dark bore with a glow inside.
  const muzzle = cowl({
    from: -z0 - 12,
    to: -z0,
    n: 1,
    outline: () =>
      [...Array(8)].map((_, i) => [
        Math.cos(((i + 0.5) * Math.PI) / 4) * r * 1.22,
        Math.sin(((i + 0.5) * Math.PI) / 4) * r * 1.22,
      ]),
    wall: r * 0.4,
    depth: 6,
    paint: 'iron2',
    lip: 'edge',
    crease: 3,
  });
  ship.group({ at: [0, y, 0], rotate: [0, 180, 0] }, () => {
    ship.add(muzzle.parts);
    ship.add(drive({ r: r * 0.86, length: 8, plume: 0, small: true, ...BURN }), {
      at: [0, 0, -z0 - 8.6],
    });
  });
  pipe(z0 + 3.4, z0 + 5.4, r * 1.45, 'edge');
  const step = (z1 - z0 - 15) / coils;
  for (let i = 0; i < coils; i++) {
    const z = z0 + 15 + i * step;
    pipe(z, z + step * 0.3, r * 1.34, 'grey');
    pipe(z + step * 0.34, z + step * 0.58, r * 1.34, 'mid');
    ship.add(tube([0, y, z + step * 0.68], [0, y, z + step * 0.86], r * 1.06, r * 1.06, 8), {
      light: 'engine',
    });
  }
  if (rails)
    ship.mirror(() => {
      for (const h of [-0.95, 0.95])
        ship.add(tube([r * 1.15, y + r * h, z0 + 8], [r * 1.15, y + r * h, z1], 0.42, 0.42, 6), {
          paint: 'grey',
        });
    });
}

export const chamfered = (x, y, w, h, c) => [
  [x - w + c, y - h],
  [x + w - c, y - h],
  [x + w, y - h + c],
  [x + w, y + h - c],
  [x + w - c, y + h],
  [x - w + c, y + h],
  [x - w, y + h - c],
  [x - w, y - h + c],
];

/**
 * Heat slots for the top of an engine housing: glowing bars across the ship between dark blades.
 * They are the engine light that the battle camera sees from above. Lies round the origin on
 * y = 0, half width w; stand it on a skin.frame().
 */
export function heatSlots({ w, length, count = 3 }) {
  const s = soup(),
    g = soup();
  const slab = (a, b, half, low, high, color, into, sides = color) => {
    const quad = (...q) => {
      const c = rgba(PAINT[q[0][1] === q[2][1] ? color : sides] ?? color);
      into.quad(...q, c, c, c, c);
    };
    quad([-half, high, b], [half, high, b], [half, high, a], [-half, high, a]);
    quad([-half, low, b], [half, low, b], [half, high, b], [-half, high, b]);
    quad([half, low, a], [-half, low, a], [-half, high, a], [half, high, a]);
    quad([half, low, b], [half, low, a], [half, high, a], [half, high, b]);
    quad([-half, low, a], [-half, low, b], [-half, high, b], [-half, high, a]);
  };
  const [z0, step] = [-length / 2, length / count];
  slab(z0 - 0.8, -z0 + 0.8, w + 0.8, -1, GAP, 'deep', s, 'iron2');
  for (let i = 0; i < count; i++) {
    const a = z0 + i * step;
    slab(a + step * 0.12, a + step * 0.7, w, GAP, GAP * 2, '#ff7d1e', g);
    slab(a + step * 0.76, a + step * 1.06, w + 0.5, 0.2, GAP * 2.7, 'grey', s);
  }
  return [
    { geometry: s.geometry(), crease: 5 },
    { geometry: g.geometry(), light: true },
  ];
}

/** An engine in an angular housing, with armour round its front half and heat slots on top. */
export function burner(ship, { x = 0, y = 0, w, h, z: [z0, z1], r, small, slots = 3, seed = 'b' }) {
  const outline = (q) => chamfered(x, y, w - 0.07 * w * q, h - 0.11 * h * q, w * 0.45);
  const box = cowl({
    from: z0,
    to: z1,
    n: 2,
    outline,
    wall: Math.min(1.4, 0.7 + w * 0.05),
    depth: (z1 - z0) * 0.55,
    paint: 'iron2',
    lip: 'edge',
    cut: (a, b) => 0.6 * Math.abs(b - y),
    crease: 3,
  });
  ship.add(box.parts);
  const half = z0 + (z1 - z0) * 0.5;
  armour(ship, box.skin, [0, 8], [z0 + 0.4, half], {
    lift: 0.8,
    side: 0.004,
    paint: tones((k) => (k === 4 ? 'plate' : k === 3 || k === 5 ? 'iron2' : 'iron'), `${seed}${x}`),
  });
  if (slots)
    ship.add(heatSlots({ w: w * 0.38, length: (half - z0) * 0.62, count: slots }), {
      at: box.skin.frame(4.5 / 8, (z0 + half) / 2, { lift: 0.8 }),
    });
  // Rooms in the front half, vents and pipes behind it. An engine off the centre line is itself
  // drawn inside a mirror(), and shows only its outer side.
  const sides = x ? (fn) => fn() : (fn) => ship.mirror(fn);
  sides(() => {
    if (h > 6)
      rooms(ship, box.skin, {
        v: [2.36 / 8, 2.64 / 8],
        z: [z0 + 1, half - 1],
        over: 0.8,
        seed: `${seed}r${x}`,
        on: 0.7,
      });
    for (const [lo, hi] of [
      [2.12 / 8, 2.88 / 8],
      [3.2 / 8, 3.8 / 8],
    ])
      works(ship, box.skin, {
        lo,
        hi,
        z: [half + 0.6, z1 - h * 0.42],
        clusters: 1,
        size: 1.8,
        height: [0.6, 0.9],
        fill: 0.8,
        paint: ['iron', 'iron3', 'grey'],
        seed: `${seed}v${x}${lo}`,
      });
  });
  ship.add(drive({ r, ...BURN, plume: r * 7 }), {
    at: [x, y + (small ? h * 0.13 : 0), z1 - r * 1.7 - 1.5],
  });
  if (small)
    ship.add(drive({ r: small, ...BURN, small: true }), {
      at: [x, y - h + small * 1.7, z1 - small * 1.7 - h * 0.35],
    });
  return box;
}

export { cowl, drive, lights, machinery, marking };
