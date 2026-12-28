// The Verdict, the Charter's destroyer. A needle prow that opens into two long curved arms,
// with the engines between them, and a second, shorter prow below.
import { stations, tube } from '../kit/index.mjs';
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
  seams,
  smallGun,
} from './charter-parts.mjs';
import { machinery, masts } from './style-d-detail.mjs';
import { bows, oval, ramp, shell, skinOf, spline } from './style-d-kit.mjs';

export function destroyer() {
  const ship = begin();

  // ---- The hull: a needle that swells, with a gun slot let into the top of the prow.
  const W = spline([
    [-104, 0.3],
    [-80, 2.6],
    [-50, 5.6],
    [-20, 9.6],
    [10, 13],
    [40, 14],
    [72, 12.2],
  ]);
  const up = spline([
    [-104, 0.4],
    [-80, 2.8],
    [-50, 5.1],
    [-20, 7.6],
    [10, 9.6],
    [50, 10],
    [72, 9],
  ]);
  const down = spline([
    [-104, 0.7],
    [-80, 3],
    [-50, 4.4],
    [-20, 5.6],
    [10, 7.2],
    [72, 6.6],
  ]);
  const Y = spline([
    [-104, -1.4],
    [-50, 0.4],
    [0, 1.2],
    [72, 1.6],
  ]);
  const slot = (z) => z > -84.05 && z < -51.95;
  const N = 16; // points from keel to ridge
  const body = skinOf({
    at: stations(-104, 72, 40, [-84.1, -84, -52, -51.9]),
    sym: true,
    crease: 38,
    paint: (k, z) => (k === 6 ? 'mid' : k > 11 ? (z < -51 ? 'grey' : 'line') : 'dark'),
    across: (z) => {
      const p = bows({
        w: W(z),
        up: up(z),
        down: down(z),
        y: Y(z),
        belt: 0.35 + W(z) * 0.12,
        fullUp: 1.6 + 0.5 * ramp(-104, -15)(z),
        fullDown: 1.6 + 0.5 * ramp(-104, -15)(z),
        nUp: 8,
      });
      if (!slot(z)) return p;
      const ridge = p[N - 1][1];
      p[N - 3] = [0.95, ridge - 0.15];
      p[N - 2] = [0.8, ridge - 1.5];
      p[N - 1] = [0, ridge - 1.5];
      return p;
    },
  });
  ship.add(body);
  const over = (z) => 0.5 + 0.8 * ramp(-98, -14)(z);
  const rim = (N - 3) / (N - 1);
  const seam = (z) => 0.5 + 0.48 * Math.min(1, Math.max(0, (z + 38) / 34)) ** 1.15;
  const open = (z) => 0.985 - 0.245 * ramp(-14, 26)(z);
  const white = (opts) =>
    ship.add(
      shell(body, { lift: over, paint: 'white', rim: 'line', bevel: 0.3, crease: 34, ...opts }),
    );
  white({ z: [-103.8, -84.2], n: 8, lo: 0.5, hi: 1 });
  white({ z: [-84.2, -51.8], n: 12, lo: 0.5, hi: rim });
  white({ z: [-51.8, -4], n: 20, lo: (z) => Math.max(0.5, seam(z)), hi: 1 });
  white({
    z: [-37, 71],
    n: 30,
    extra: [-4],
    lo: 0.5,
    hi: (z) => (z < -4 ? Math.min(seam(z) - 0.022, open(z)) : open(z)),
  });
  white({ z: [-103.8, 71], n: 30, lo: 0, hi: 6 / 15 - 0.012, paint: 'pale' });

  // The gun in the slot: a barrel on its bed, between coils.
  const bed = (z) => Y(z) + up(z) - 1.5;
  const pipe = (a, b, r0, r1, paint) =>
    ship.add(tube([0, bed(a) + 0.75, a], [0, bed(b) + 0.75, b], r0, r1, 8), { paint });
  pipe(-90, -53, 0.42, 0.62, 'pale');
  pipe(-91.5, -86.5, 0.72, 0.72, 'grey');
  for (let z = -82; z < -54; z += 4) {
    pipe(z, z + 1.7, 0.86, 0.9, 'grey');
    ship.add(
      tube([0, bed(z + 2.4) + 0.75, z + 2.4], [0, bed(z + 2.9) + 0.75, z + 2.9], 0.7, 0.7, 8),
      { light: 'engine' },
    );
  }

  ship.add(chevron(body, { at: -50.6, wide: 4.4, over, sweep: 1.55 }));
  ship.add(chevron(body, { at: -44.6, wide: 1.3, over, sweep: 1.55 }));
  ship.add(chevron(body, { at: -22, wide: 0.8, over, sweep: 1.1, lo: 0.7, paint: 'seam' }));
  ship.add(seams(body, { lo: 0.02, hi: 0.385, at: [-74, -52], over, slant: 10 }));
  ship.mirror(() => {
    ship.add(lights(body, { v: [6.35 / 15, 6.65 / 15], z: [-88, -40], seed: 'chine', on: 0.6 }));
    ship.add(lights(body, { v: 0.6, z: [-70, -54], over, seed: 'prow', on: 0.45 }));
    // The lit strip along the side of the hull, and two joints behind it.
    ship.add(
      marking(body, {
        lo: 0.63,
        hi: 0.71,
        z: (v) => [18 - (v - 0.67) * 160, 65 - (v - 0.67) * 90],
        over,
        paint: 'soft',
        steps: 12,
        sym: false,
      }),
    );
    ship.add(
      lights(body, {
        v: [0.65, 0.69],
        z: [20, 62],
        over: (z) => over(z) + 0.4,
        seed: 'side',
        on: 0.6,
      }),
    );
    // Trench between the hull and the decks.
    ship.add(
      machinery(body, {
        lo: (z) => open(z) + 0.01,
        hi: 0.93,
        z: [2, 69],
        clusters: 4,
        share: 0.8,
        size: 2.2,
        height: [0.5, 1.4],
        paint: LIGHT_WORKS,
        seed: 'trench',
      }),
    );
  });

  // ---- The second prow below, and the gun between the two.
  const w2 = spline([
    [-66, 0.3],
    [-46, 2.8],
    [-18, 6.6],
    [12, 10],
    [44, 10.6],
    [72, 8.6],
  ]);
  const down2 = spline([
    [-66, 0.8],
    [-46, 3.6],
    [-18, 6.6],
    [12, 8],
    [44, 7.6],
    [72, 5.4],
  ]);
  const up2 = spline([
    [-66, 0.4],
    [-46, 2.2],
    [-18, 4.2],
    [12, 5.6],
    [72, 5],
  ]);
  const y2 = spline([
    [-66, -10.9],
    [-20, -9.6],
    [20, -8.6],
    [72, -6.2],
  ]);
  const keel = skinOf({
    at: stations(-66, 72, 26),
    sym: true,
    crease: 38,
    paint: (k) => (k === 6 ? 'deep' : 'dark'),
    across: (z) =>
      bows({
        w: w2(z),
        up: up2(z),
        down: down2(z),
        y: y2(z),
        belt: 0.3 + w2(z) * 0.13,
        fullUp: 1.9,
        fullDown: 1.7 + 0.4 * ramp(-60, 0)(z),
      }),
  });
  ship.add(keel);
  const over2 = (z) => 0.5 + 0.6 * ramp(-62, -10)(z);
  const lower = (opts) => ship.add(shell(keel, { lift: over2, bevel: 0.3, rim: 'line', ...opts }));
  const trough = (z) => 0.115 * ramp(-20, 6)(z) * (1 - ramp(50, 66)(z));
  lower({ z: [-65.7, -4], n: 14, lo: 0.5, hi: 1, paint: 'pale' });
  lower({ z: [-65.7, 71], n: 28, lo: trough, hi: 0.42, paint: 'white' });
  ship.add(
    seams(keel, { lo: 0.13, hi: 0.41, at: [-14, 14, 42, 58], over: over2, slant: 8, width: 0.4 }),
  );
  ship.mirror(() => {
    ship.add(lights(keel, { v: [6.3 / 14, 6.7 / 14], z: [-50, 68], seed: 'keel', on: 0.6 }));
    ship.add(lights(keel, { v: 0.34, z: [-24, 66], over: over2, seed: 'keel2', on: 0.5 }));
    ship.add(
      machinery(keel, {
        lo: 0.005,
        hi: (z) => Math.max(0.02, trough(z) - 0.01),
        z: [4, 52],
        clusters: 3,
        share: 0.8,
        size: 2.2,
        paint: DARK_WORKS,
        seed: 'hold',
      }),
    );
    for (const z of [-6, 24, 54]) smallGun(ship, keel, 0.2, z, over2);
  });
  const barrel = (z) => 0.9 + 3.4 * ramp(-36, 10)(z);
  ship.add(
    skinOf({
      at: stations(-60, 24, 12),
      crease: 40,
      paint: 'grey',
      across: (z) => oval({ y: -4.6, w: barrel(z) * 2, h: barrel(z) * 1.5, sides: 12 }),
    }),
  );
  ship.add(tube([0, -4.6, -69], [0, -4.6, -58], 1.35, 1.35, 12), { paint: 'mid' });
  ship.add(tube([0, -4.6, -69.2], [0, -4.6, -68.4], 0.8, 0.8, 12), { light: 'engine' });
  for (const z of [-54, -49, -44]) {
    ship.add(tube([0, -4.6, z], [0, -4.6, z + 2.4], 1.6, 1.7, 12), { paint: 'mid' });
    ship.add(tube([0, -4.6, z + 3.1], [0, -4.6, z + 3.8], 1.3, 1.3, 12), { light: 'engine' });
  }

  // ---- The arms. Their outer edge leaves the edge of the prow without a step.
  ship.mirror(() => {
    const xo = spline([
      [-64, W(-64) - 0.35],
      [-50, W(-50) + 0.1],
      [-34, 9.2],
      [-16, 17.6],
      [14, 33.4],
      [44, 43.2],
      [74, 46.8],
      [106, 44],
    ]);
    const xi = spline([
      [-64, W(-64) - 1.6],
      [-50, 3.6],
      [-34, 4.6],
      [-16, 7.6],
      [14, 16.6],
      [44, 26.8],
      [74, 35.4],
      [106, 43.3],
    ]);
    const h = spline([
      [-64, 0.4],
      [-50, 1.8],
      [-34, 4.6],
      [-16, 8.6],
      [14, 11.8],
      [44, 11.8],
      [74, 8.4],
      [106, 0.6],
    ]);
    const y = spline([
      [-64, Y(-64)],
      [-50, Y(-50)],
      [-30, 0.4],
      [14, -0.5],
      [60, -2.5],
      [106, -7],
    ]);
    const grow = (z) => 0.5 + 0.7 * ramp(-46, -8)(z) * (1 - ramp(70, 106)(z));
    const raised = (z) => grow(z) + 0.4;
    const inner = (z) => 0.52 + 0.17 * ramp(-34, 8)(z) - 0.07 * ramp(60, 104)(z);
    const wing = arm(ship, {
      z: [-64, 106],
      n: 32,
      from: -52,
      paint: (k, z) => (z < -36 ? 'white' : 'mid'),
      xo,
      xi,
      h,
      y,
      grow,
      inner,
      lit: [-22, 92],
      rows: [0.296, 0.313],
      run: 14,
    });
    ship.add(
      seams(wing, { lo: 0.34, hi: 0.5, at: [-14, 48, 84], over: grow, slant: 22, width: 0.8 }),
    );
    ship.add(seams(wing, { lo: 0.05, hi: 0.2, at: [-10, 24, 62], over: grow, slant: -20 }));
    // Two broad plates in a second tone, under the guns.
    const plate = (a, b) =>
      ship.add(
        marking(wing, {
          lo: 0.4,
          hi: 0.5,
          z: (v) => [a + (v - 0.45) * 22, b + (v - 0.45) * 22],
          over: grow,
          paint: 'soft',
          steps: 8,
        }),
      );
    plate(-14, 33);
    plate(56, 81);
    ship.add(
      lights(wing, {
        v: [0.13, 0.15],
        z: [-14, 86],
        over: grow,
        lift: 0.15,
        seed: 'arm2',
        on: 0.6,
      }),
    );
    for (const z of [-10, -1, 8, 17, 26]) mainGun(ship, wing, 0.468, z, { over: raised });
    for (const z of [62, 70, 78]) mainGun(ship, wing, 0.46, z, { over: raised, size: 2.3 });
    for (const z of [-22, 38, 44, 50, 90]) smallGun(ship, wing, 0.42, z, grow);
    for (const z of [2, 30, 58]) smallGun(ship, wing, 0.12, z, grow);
    ship.add(
      machinery(wing, {
        lo: (z) => inner(z) + 0.012,
        hi: 0.86,
        z: [-2, 98],
        clusters: 7,
        share: 0.76,
        size: 2,
        height: [0.4, 1.2],
        paint: DARK_WORKS,
        seed: 'inside',
      }),
    );
    ship.add(lights(wing, { v: [0.78, 0.83], z: [0, 92], seed: 'arm3', on: 0.4, lift: 0.5 }));

    // ---- Engine boom on the inside of the arm: two nozzles, one over the other.
    const px = spline([
      [-6, 13.4],
      [14, 19.4],
      [44, 27.6],
      [92, 30],
    ]);
    const pw = (z) => 0.8 + 11.6 * ramp(-6, 38)(z);
    const ph = (z) => 0.8 + 16.4 * ramp(-6, 40)(z);
    const py = -0.9;
    const pod = skinOf({
      at: stations(-6, 84, 12),
      crease: 38,
      paint: (k) => (k > 2 && k < 8 ? 'pale' : 'mid'),
      across: (z) => oval({ x: px(z), y: py, w: pw(z), h: ph(z), sides: 16, n: 2.2 }),
    });
    ship.add(pod);
    const flank = (z) => 0.46 + 0.24 * ramp(0, 34)(z);
    const cover = (opts) => ship.add(shell(pod, { bevel: 0.3, rim: 'line', lift: 0.9, ...opts }));
    cover({ z: [2, 71], n: 16, lo: 0.4, hi: flank, paint: 'white' });
    cover({ z: [16, 71], n: 12, lo: 0.8, hi: 0.985, paint: 'pale' });
    ship.add(seams(pod, { lo: 0.44, hi: 0.68, at: [58], over: 0.9, width: 0.7 }));
    ship.add(lights(pod, { v: [0.615, 0.65], z: [26, 70], over: 0.9, seed: 'pod', on: 0.7 }));
    ship.add(
      machinery(pod, {
        lo: 0.17,
        hi: 0.38,
        z: [14, 71],
        clusters: 3,
        share: 0.8,
        size: 2.5,
        height: [0.4, 1.1],
        paint: LIGHT_WORKS,
        seed: 'podout',
      }),
    );
    ship.add(
      machinery(pod, {
        lo: 0.715,
        hi: 0.79,
        z: [20, 71],
        clusters: 3,
        share: 0.8,
        size: 1.8,
        paint: DARK_WORKS,
        seed: 'podside',
      }),
    );
    mainGun(ship, pod, 0.52, 39, { over: 0.9 });
    mainGun(ship, pod, 0.52, 48, { over: 0.9 });
    smallGun(ship, pod, 0.52, 66, 0.9);
    ship.add(
      machinery(pod, {
        lo: 0.36,
        hi: 0.72,
        z: [71.6, 75.4],
        clusters: 1,
        share: 1,
        size: 1.7,
        height: [0.4, 0.8],
        paint: LIGHT_WORKS,
        seed: 'collar',
      }),
    );
    housing(ship, {
      from: 75.5,
      to: 97,
      x: 30,
      y: py,
      w: 14.2,
      h: 18.8,
      taper: 1.4,
      wall: 0.8,
      depth: 10,
      square: 2.2,
      hood: 1.05,
      ring: [1.6, 3.4],
      joints: [87],
      rows: [0.225, 0.275, 0.725, 0.775],
      lit: [80.5, 93],
      seed: 'shroud',
      engines: [
        [0, 3.4, 85, 4.3],
        [0, -4.5, 87, 3.4],
        [4.2, -1.5, 88, 1],
        [-4.2, -1.5, 88, 1],
      ],
    });
  });

  // ---- Decks. The top one is the bridge.
  const one = deck(ship, {
    from: -28,
    to: 74,
    n: 20,
    seed: 'one',
    gap: 1.5,
    rows: [0.45, 0.54],
    w: spline([
      [-28, 0.2],
      [0, 4.6],
      [24, 7],
      [52, 7.8],
      [74, 7],
    ]),
    y0: spline([
      [-28, 6.8],
      [0, 8.8],
      [24, 9.4],
      [52, 9.4],
      [74, 8.4],
    ]),
    y1: spline([
      [-28, 9],
      [0, 12.2],
      [24, 14.6],
      [52, 15.2],
      [74, 13.4],
    ]),
  });
  const two = deck(ship, {
    from: 4,
    to: 70,
    seed: 'two',
    gap: 1.1,
    stern: 4,
    rows: [0.5],
    w: spline([
      [4, 0.2],
      [20, 3.4],
      [44, 5.8],
      [70, 5.8],
    ]),
    y0: spline([
      [4, 12.4],
      [24, 14.3],
      [52, 14.9],
      [70, 13.4],
    ]),
    y1: spline([
      [4, 13.6],
      [24, 17],
      [48, 18.6],
      [70, 17.6],
    ]),
  });
  const top = deck(ship, {
    from: 32,
    to: 68,
    n: 14,
    seed: 'top',
    gap: 1.15,
    stern: 5,
    rows: [],
    lit: [38, 64],
    w: spline([
      [32, 0.4],
      [44, 3.4],
      [56, 4.7],
      [68, 4.4],
    ]),
    y0: spline([
      [32, 17.2],
      [48, 18.4],
      [68, 17.5],
    ]),
    y1: spline([
      [32, 18.2],
      [44, 20],
      [56, 21.3],
      [68, 20.8],
    ]),
  });
  ship.add(seams(one.slab, { lo: 0.42, hi: 0.99, at: [6, 46], width: 0.7 }));
  ship.add(seams(top.slab, { lo: 0.42, hi: 0.99, at: [55], width: 0.7 }));
  for (const z of [-11, -2]) mainGun(ship, one.slab, 1, z, { size: 2.6 });
  mainGun(ship, two.slab, 1, 17, { size: 2.4 });
  mainGun(ship, two.slab, 1, 26, { size: 2.4 });
  ship.mirror(() => {
    for (const z of [14, 24, 34, 58, 66]) smallGun(ship, one.slab, 0.66, z);
    for (const z of [36, 42, 60]) smallGun(ship, two.slab, 0.7, z);
    ship.add(
      masts(
        [
          [2.4, 60, 3.6],
          [1.3, 62, 2.4],
          [3, 62.6, 1.8],
        ],
        { r: 0.12 },
      ),
      { at: [0, 20.7, 0] },
    );
  });
  ship.add(masts([[0, 59, 4.6]], { r: 0.15, tip: 'red' }), { at: [0, 21, 0] });

  // ---- Stern: the hull runs on into one housing for three engines.
  const collar = skinOf({
    at: stations(62, 80, 5),
    crease: 38,
    paint: 'grey',
    across: () => oval({ y: -0.2, w: 24, h: 22.4, sides: 16, n: 2.4 }),
  });
  ship.add(collar);
  ship.add(
    machinery(collar, {
      lo: 0.02,
      hi: 0.98,
      z: [71.4, 75],
      clusters: 1,
      share: 1,
      size: 2,
      height: [0.4, 0.9],
      paint: LIGHT_WORKS,
      seed: 'ring',
    }),
  );
  housing(ship, {
    from: 75.2,
    to: 98.5,
    y: -0.2,
    w: 26,
    h: 23.6,
    taper: 2.6,
    wall: 1,
    depth: 11,
    sides: 24,
    ring: [1.8, 3.9],
    joints: [88],
    rows: [0.235, 0.265, 0.735, 0.765],
    lit: [81, 95],
    seed: 'stern',
    engines: [
      [0, 4.3, 84, 5.7, { facets: 20 }],
      [5.3, -5, 87, 4.1],
      [-5.3, -5, 87, 4.1],
      [8.6, 1.4, 89, 1.1],
      [-8.6, 1.4, 89, 1.1],
    ],
  });
  return bake(ship, { scale: 0.995 }); // keeps the length under 210
}

export default {
  name: 'charter-destroyer',
  class: 'destroyer',
  build: destroyer,
  limits: { triangles: 45000, kb: 130 }, // docs/style-guide.md
  export: { bits: { POSITION: 12, NORMAL: 7 }, shade: 1 }, // bake() does the shade
};
