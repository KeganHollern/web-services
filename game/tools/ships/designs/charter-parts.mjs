// What the Charter's three ships are made of: a needle hull, curved arms, layered decks,
// round engine housings. Built on the shared skins (style-d-kit.mjs) and details
// (style-d-detail.mjs).
//
// Two rules come from looking at the ships in a real battle, where one pixel is about three
// units of the ship at normal zoom and half a unit at the closest:
//  - Nothing lies less than LIFT above the surface below it, or the two flicker.
//  - Lines on white hull are wide, light and few. Dark is kept for the gaps between the big
//    forms, and small parts sit together in clusters.
import { createShip, rng, soup, stations } from '../kit/index.mjs';
import { rgba } from '../kit/mesh.mjs';
import * as detail from './style-d-detail.mjs';
import { bows, of, oval, ramp, shell, skinOf, usePalette } from './style-d-kit.mjs';

export const PAINT = {
  white: '#e6eaef',
  soft: '#d3dae2',
  seam: '#c0cad5',
  pale: '#b4bfcc',
  line: '#a3afbd',
  grey: '#76828f',
  mid: '#566270',
  dark: '#38414d',
  deep: '#1d232c',
  blue: '#2f86f2',
};
export const ROOMS = ['#ffffff', '#d9ecff', '#d9ecff', '#a9cdf5'];
export const BURN = {
  core: '#f4fbff',
  glow: '#79c6ff',
  edge: '#1c6ae6',
  bell: 'grey',
  dark: 'deep',
};
/** The least room between two layers. */
export const LIFT = 0.45;

/** Paint for machinery in the open, and for machinery deep in a gap. */
export const LIGHT_WORKS = ['line', 'pale', 'pale'];
export const DARK_WORKS = ['line', 'grey', 'mid'];

export const begin = () => {
  usePalette(PAINT);
  return createShip({ paint: PAINT, light: { window: '#d9ecff', engine: '#8fd0ff' } });
};

export const lights = (skin, opts) =>
  detail.lights(skin, { lift: LIFT, size: [0.34, 0.62], step: 1.3, colors: ROOMS, ...opts });
export const marking = (skin, opts) => detail.marking(skin, { lift: LIFT, ...opts });

/** Soft shadow. Light, because deep shade in narrow recesses is grain from afar. */
export const bake = (ship, opts) => detail.bake(ship, { shade: 0.6, ...opts });

/** A blue V round the ridge, straight when seen from above. sweep: how far back it runs per unit of width. */
export const chevron = (skin, { at, wide, sweep = 1.3, over = 0, lo = 0.52, paint = 'blue' }) =>
  marking(skin, {
    lo,
    hi: 0.995,
    z: (v) => {
      let z = at;
      for (let i = 0; i < 4; i++) z = at + sweep * skin.point(v, z)[0];
      return [z, z + wide];
    },
    over,
    paint,
  });

/** Joints between hull plates, across the skin at each z of `at`. */
export const seams = (skin, { lo, hi, at, slant = 0, width = 0.5, over = 0, paint = 'seam' }) => {
  const mid = (lo + hi) / 2;
  return at.map((q) =>
    marking(skin, {
      lo,
      hi,
      z: (v) => [q + (v - mid) * slant, q + width + (v - mid) * slant],
      over,
      paint,
    }),
  );
};

export const mainGun = (ship, skin, v, z, { size = 2.7, over = 0, yaw } = {}) =>
  ship.add(detail.gun({ size, paint: 'soft', dark: 'line', trim: 'white' }), {
    at: skin.frame(v, z, { lift: of(over, z) - 0.1, yaw }),
  });
export const smallGun = (ship, skin, v, z, over = 0, size = 1.1) =>
  ship.add(detail.pointDefence({ size, paint: 'soft', dark: 'line' }), {
    at: skin.frame(v, z, { lift: of(over, z) - 0.05 }),
  });

/**
 * The hull: a dark core that swells from a point, under white armour. z: [nose, stern].
 * open: from where on the armour leaves a trench free beside the ridge, for the decks.
 */
export function needle(
  ship,
  {
    z: [z0, z1],
    w,
    up,
    down,
    y = () => 0,
    open = [z1, z1],
    wide = 0.26,
    n = 28,
    thick = [0.55, 1],
  },
) {
  const body = skinOf({
    at: stations(z0, z1, n),
    sym: true,
    crease: 38,
    paint: (k) => (k === 6 ? 'mid' : k > 11 ? 'line' : 'dark'),
    across: (z) =>
      bows({
        w: w(z),
        up: up(z),
        down: down(z),
        y: y(z),
        belt: 0.3 + w(z) * 0.12,
        fullUp: 1.8,
        fullDown: 1.9,
        nUp: 8,
      }),
  });
  ship.add(body);
  const over = (z) => thick[0] + (thick[1] - thick[0]) * ramp(z0 + 4, z0 + (z1 - z0) * 0.5)(z);
  const edge = (z) => {
    const v = 1 - wide * ramp(...open)(z);
    return v > 0.995 ? 1 : v;
  };
  const armour = (opts) =>
    ship.add(shell(body, { n, lift: over, bevel: 0.3, crease: 34, rim: 'line', ...opts }));
  armour({ z: [z0 + 0.2, z1 - 1], lo: 0.5, hi: edge, paint: 'white' });
  armour({ z: [z0 + 0.2, z1 - 1], lo: 0, hi: 0.385, paint: 'pale' });
  return { body, over, edge };
}

/**
 * One swept arm (starboard; call it inside ship.mirror). Outer and inner edge, height and
 * middle height all change along z. White above, pale below, and between them one blue band
 * that follows the outer curve. A lit strip lies sunk into the white above the band.
 * lit: from where to where the strip has windows.
 */
export function arm(
  ship,
  {
    z: [z0, z1],
    n = 28,
    xo,
    xi,
    h,
    y,
    grow,
    inner = () => 0.66,
    blunt = 1.7,
    from = z0,
    paint = 'mid',
    lit,
    rows = [0.304],
    strip = 0.327,
    run = 9,
    window: size,
    seed = 'arm',
  },
) {
  const skin = skinOf({
    at: stations(z0, z1, n),
    crease: 38,
    paint,
    across: (z) =>
      oval({ x: (xo(z) + xi(z)) / 2, y: y(z), w: xo(z) - xi(z), h: h(z), sides: 16, n: blunt }),
  });
  ship.add(skin);
  const low = (z) => grow(z) - LIFT;
  const cover = (opts) =>
    ship.add(shell(skin, { z: [from, z1 - 0.6], n, lift: grow, bevel: 0.3, rim: 'line', ...opts }));
  // The strips overlap a little sideways, so that no dark line runs between them.
  const [front, back] = [lit[0] - run, lit[1] + run];
  const top = (z) => 0.272 + (strip - 0.272) * ramp(front, lit[0])(z) * (1 - ramp(lit[1], back)(z));
  const extra = [0, 0.33, 0.67, 1].flatMap((t) => [lit[0] - run * t, lit[1] + run * t]);
  cover({ lo: top, hi: inner, paint: 'white', extra });
  cover({ lo: 0.03, hi: 0.214, paint: 'pale' });
  cover({ lo: 0.205, hi: 0.281, lift: low, bevel: 0.05, paint: 'blue' });
  cover({
    z: [front, back],
    n: Math.round(n * 0.7),
    lo: 0.279,
    hi: strip + 0.006,
    lift: low,
    bevel: 0.05,
    paint: 'line',
  });
  ship.add(lights(skin, { v: rows, z: lit, over: low, seed, on: 0.7, ...size }));
  return skin;
}

// Rows of windows in the leaning back wall of a deck.
function sternWindows({
  to,
  w,
  low,
  high,
  stern,
  seed,
  size: [length, tall] = [0.55, 0.36],
  step = 1,
}) {
  const g = soup(),
    r = rng(`${seed}/stern`);
  const h = high - low,
    row = tall * 2.5,
    rows = Math.floor((h - tall * 2) / row);
  for (let i = 0; i < rows; i++) {
    const y = low + tall * 1.7 + i * row;
    const z = (q) => to - (stern * (q - low)) / h + LIFT;
    const half = w * (0.98 - (0.34 * (y - low)) / h) - tall * 2;
    for (let x = -half; x < half - length; x += step) {
      if (r.chance(0.35)) continue;
      const c = rgba(r.pick(ROOMS));
      const [a, b] = [y, y + tall];
      g.quad([x + length, a, z(a)], [x + length, b, z(b)], [x, b, z(b)], [x, a, z(a)], c, c, c, c);
    }
  }
  return { geometry: g.geometry(), light: true };
}

/**
 * A deck: a white slab with a pointed front that hangs over a dark, lit wall. w: half width;
 * y0: what it stands on; gap: height of the wall; y1: roof. rows: rows of windows in the slab.
 */
export function deck(
  ship,
  {
    from,
    to,
    n = 18,
    w,
    y0,
    y1,
    gap = 1.2,
    paint = 'white',
    stern = 3,
    seed,
    rows = [0.48],
    lit = [from + 14, to - 5],
    wall: wallPaint = 'line',
    window: size,
  },
) {
  const at = stations(from, to, n);
  const g = (z) => gap * ramp(from, from + (to - from) * 0.2)(z);
  const tail = ramp(from + (to - from) * 0.86, to);
  const wall = skinOf({
    at,
    sym: true,
    paint: wallPaint,
    crease: 24,
    across: (z) => {
      const [W, a, back] = [of(w, z) * 0.9, of(y0, z), -stern * 1.2 * tail(z)];
      return [
        [0, a - 2.5, back],
        [W, a - 2.5, back],
        [W, a + g(z) + 0.2, back],
        [0, a + g(z) + 0.2, back],
      ];
    },
  });
  ship.add(wall);
  const slab = skinOf({
    at,
    sym: true,
    paint: (k) => ['grey', 'pale', paint, paint, paint][k] ?? 'grey',
    crease: 24,
    across: (z) => {
      const [W, a, b] = [of(w, z), of(y0, z) + g(z), of(y1, z)];
      const h = Math.max(b - a, 0.1);
      return [
        [0, a],
        [W, a],
        [W, a + Math.min(0.5, h * 0.3)],
        [W * 0.88, b - h * 0.14],
        [W * 0.68, b],
        [0, b + h * 0.04],
      ].map(([x, y]) => [x, y, -stern * tail(z) * ((y - a) / h)]);
    },
  });
  ship.add(slab);
  ship.mirror(() => {
    if (gap > 0.7)
      ship.add(
        lights(wall, {
          v: (z) => (2.5 + g(z) * 0.5) / (2.7 + g(z)) / 3 + 1 / 3,
          z: lit,
          seed: `${seed}w`,
          on: 0.85,
          lift: 0.3,
          ...size,
        }),
      );
    if (rows.length) ship.add(lights(slab, { v: rows, z: lit, seed: `${seed}s`, ...size }));
  });
  ship.add(
    sternWindows({
      to,
      w: of(w, to),
      low: of(y0, to) + g(to),
      high: of(y1, to),
      stern,
      seed,
      ...(size && { size: [size.size[1], size.size[0]], step: size.step }),
    }),
  );
  return { slab, wall };
}

/**
 * Round housing for the engines at (x, y), with a blue ring at its front, joints and windows.
 * w, h: size at the front; it narrows by `taper`. engines: [dx, dy, dz, radius] each.
 */
export function housing(
  ship,
  {
    from,
    to,
    x = 0,
    y = 0,
    w,
    h,
    taper = 1.8,
    wall = 0.9,
    depth = 9,
    sides = 20,
    square = 2.3,
    hood = 0.85,
    ring = [1.4, 3.2],
    engines,
    joints = [],
    rows = [0.24, 0.76],
    lit = [from + 5, to - 4],
    window: size,
    seed,
  },
) {
  const { skin, parts } = detail.cowl({
    from,
    to,
    outline: (t) => oval({ x, y, w: w - taper * t, h: h - taper * t, sides, n: square }),
    wall,
    depth,
    cut: (_, q) => hood * Math.abs(q - y),
  });
  ship.add(parts);
  ship.add(marking(skin, { lo: 0, hi: 1, z: () => ring.map((d) => from + d), paint: 'blue' }));
  if (joints.length) ship.add(seams(skin, { lo: 0, hi: 1, at: joints, width: 0.6, paint: 'seam' }));
  if (rows.length) ship.add(lights(skin, { v: rows, z: lit, seed, on: 0.75, ...size }));
  for (const [dx, dy, z, r, more] of engines)
    ship.add(detail.drive({ r, ...BURN, ...(r < 2 ? { small: true, facets: 10 } : {}), ...more }), {
      at: [x + dx, y + dy, z],
    });
  return skin;
}
