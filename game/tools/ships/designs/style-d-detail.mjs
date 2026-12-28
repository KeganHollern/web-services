// Fine detail for the ships: windows, panel lines, guns, engine housings, masts. Everything here
// follows the skins of style-d-kit.mjs.
import { BufferAttribute } from 'three';

import { circle, rng, skin as rings, soup, stations } from '../kit/index.mjs';
import { lerp, lerp3, rgba } from '../kit/mesh.mjs';
import { occlusion } from '../lib/ao.mjs';
import { colorOf, of, outward, skinOf } from './style-d-kit.mjs';

/** The part of a skin between lo and hi, as a strip that the kit's plates and greebles accept. */
export const strip = (skin, lo, hi, over = 0) => {
  const v = (s, z) => lerp(of(lo, z), of(hi, z), s);
  const self = {
    from: skin.zs[0],
    to: skin.zs.at(-1),
    between: (a, b) => skin.zs.filter((z) => z > a + 0.01 && z < b - 0.01),
    point: (_, s, z, lift = 0) => skin.point(v(s, z), z, lift + of(over, z)),
    normal: (_, s, z) => skin.normal(v(s, z), z).toArray(),
    frame: (_, s, z, { lift = 0, yaw } = {}) =>
      skin.frame(v(s, z), z, { lift: lift + of(over, z), yaw }),
    width(_, z) {
      const [a, b] = [self.point('', 0, z), self.point('', 1, z)];
      return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    },
  };
  return self;
};

/**
 * Tiny windows in rows along a skin. v: where across it (number or function of z), or a list of
 * them for several decks. They come in runs with dark gaps, as rooms do.
 */
export function lights(
  skin,
  { v, z, step = 1.25, size = [0.32, 0.62], on = 0.75, over = 0, lift = 0.2, seed = 1, colors },
) {
  const g = soup();
  (Array.isArray(v) ? v : [v]).forEach((row, i) => {
    const r = rng(`${seed}/${i}`);
    let left = 0,
      lit = true;
    for (let q = z[0]; q < z[1]; q += step) {
      if (left-- <= 0) {
        lit = r.chance(on);
        left = lit ? r.int(3, 9) : r.int(1, 4);
      }
      if (!lit || r.chance(0.08)) continue;
      const at = of(row, q),
        half = size[0] / 2 / skin.stretch(at, q),
        h = lift + of(over, q);
      const c = rgba(r.pick(colors));
      g.quad(
        skin.point(at - half, q, h),
        skin.point(at + half, q, h),
        skin.point(at + half, q + size[1], h),
        skin.point(at - half, q + size[1], h),
        c,
        c,
        c,
        c,
      );
    }
  });
  return { geometry: g.geometry(), light: true };
}

/**
 * A flat marking on a skin from lo to hi across it. z(v) gives where it starts and ends along
 * the ship, so stripes can slant. Follows the bends of the skin.
 */
export function marking(skin, { lo, hi, z, over = 0, lift = 0.1, paint, steps = 1, sym = true }) {
  const n = skin.spans;
  const g = soup(),
    c = colorOf(paint);
  const vs = [lo, hi];
  for (let k = 0; k <= n; k++) if (k / n > lo + 1e-4 && k / n < hi - 1e-4) vs.push(k / n);
  vs.sort((a, b) => a - b);
  const p = (v, t) => {
    const [a, b] = z(v),
      q = lerp(a, b, t);
    return skin.point(v, q, lift + of(over, q));
  };
  const flip = ([x, y, q]) => [-x, y, q];
  for (let i = 0; i + 1 < vs.length; i++)
    for (let j = 0; j < steps; j++) {
      const [a, b, t0, t1] = [vs[i], vs[i + 1], j / steps, (j + 1) / steps];
      const q = [p(a, t0), p(b, t0), p(b, t1), p(a, t1)];
      g.quad(...q, c, c, c, c);
      if (skin.sym && sym) g.quad(...[q[1], q[0], q[3], q[2]].map(flip), c, c, c, c);
    }
  return { geometry: g.geometry(), crease: skin.crease };
}

/** Panel lines: across the skin at each z of `at`, and along it at each v of `along`. */
export function seams(
  skin,
  { lo, hi, at = [], along = [], z, slant = 0, width = 0.16, over = 0, paint = 'line', steps = 8 },
) {
  const mid = (lo + hi) / 2;
  const out = at.map((q) =>
    marking(skin, {
      lo,
      hi,
      z: (v) => [q + (v - mid) * slant, q + width + (v - mid) * slant],
      over,
      paint,
    }),
  );
  for (const v of along) {
    const half = width / 2 / skin.stretch(v, (z[0] + z[1]) / 2);
    out.push(marking(skin, { lo: v - half, hi: v + half, z: () => z, over, paint, steps }));
  }
  return out;
}

const plan = (points, y) => points.map(([x, z]) => [x, y, z]);

// A solid from outlines stacked upwards; the last one is closed.
function stack(layers) {
  const s = soup();
  for (let i = 0; i + 1 < layers.length; i++)
    layers[i].forEach((p, j) => {
      const k = (j + 1) % layers[i].length;
      s.quad(layers[i][k], p, layers[i + 1][j], layers[i + 1][k]);
    });
  const top = layers.at(-1);
  for (let j = 1; j + 1 < top.length; j++) s.tri(top[0], top[j + 1], top[j]);
  return outward(s.geometry());
}

/** A main gun: a low angular house with long barrels. `size` is its width; stands on y = 0, nose to -Z. */
export function gun({ size = 2.8, barrels = 2, reach = 2.1, aim = 5, paint, dark, trim }) {
  const u = size;
  const outline = (k, back = 0) =>
    [
      [0.24, -0.62],
      [0.5, -0.1],
      [0.46, 0.5 - back],
      [0.26, 0.74 - back],
      [-0.26, 0.74 - back],
      [-0.46, 0.5 - back],
      [-0.5, -0.1],
      [-0.24, -0.62],
    ].map(([x, z]) => [x * u * k, z * u * k]);
  const base = circle(u * 0.52, 0, 8, undefined, 0.5).map(([x, z]) => [x, z]);
  const out = [
    { geometry: stack([plan(base, 0), plan(base, u * 0.16)]), paint: dark, crease: 30 },
    {
      geometry: stack([
        plan(outline(1), u * 0.14),
        plan(outline(1), u * 0.34),
        plan(outline(0.72, 0.06), u * 0.52),
      ]),
      paint,
      crease: 20,
    },
  ];
  if (trim)
    out.push({
      geometry: stack([
        plan(
          [
            [0.16, 0],
            [0.16, 0.34],
            [-0.16, 0.34],
            [-0.16, 0],
          ].map(([x, z]) => [x * u, z * u]),
          u * 0.5,
        ),
        plan(
          [
            [0.13, 0.03],
            [0.13, 0.3],
            [-0.13, 0.3],
            [-0.13, 0.03],
          ].map(([x, z]) => [x * u, z * u]),
          u * 0.62,
        ),
      ]),
      paint: trim,
      crease: 20,
    });
  const slope = Math.tan((aim * Math.PI) / 180);
  for (let i = 0; i < barrels; i++) {
    const x = barrels === 1 ? 0 : (i / (barrels - 1) - 0.5) * u * 0.44;
    const ring = (z, r) =>
      circle(r * u, 0, 5).map(([a, b]) => [x + a, u * 0.33 + b - z * u * slope, z * u]);
    out.push({
      geometry: rings([ring(-0.4 - reach, 0.05), ring(-0.4 - reach * 0.5, 0.06), ring(-0.3, 0.1)], {
        capStart: true,
      }),
      paint: dark,
      crease: 45,
    });
  }
  return out;
}

/** A point-defence gun: a stub with one short barrel. */
export function pointDefence({ size = 1, paint, dark }) {
  const u = size;
  const foot = circle(u * 0.5, 0, 6).map(([x, z]) => [x, z]),
    head = circle(u * 0.3, 0, 6).map(([x, z]) => [x, z]);
  const ring = (z, r) => circle(r * u, 0, 4).map(([a, b]) => [a, u * 0.5 + b - z * u * 0.3, z * u]);
  return [
    {
      geometry: stack([plan(foot, 0), plan(foot, u * 0.4), plan(head, u * 0.8)]),
      paint,
      crease: 40,
    },
    {
      geometry: rings([ring(-1.5, 0.07), ring(0, 0.1)], { capStart: true }),
      paint: dark,
      crease: 60,
    },
  ];
}

/** Thin masts in a small group. Stands on y = 0; list of [x, z, height]. */
export function masts(list, { r = 0.13, rake = 0.18, paint = 'pale', tip } = {}) {
  const out = [];
  for (const [x, z, h] of list) {
    const ring = (y, k) => circle(r * k, 0, 4).map(([a, b]) => [x + a, y, z + b + y * rake]);
    out.push({
      geometry: outward(rings([ring(0, 1.6), ring(h * 0.3, 1), ring(h, 0.35)])),
      paint,
      crease: 60,
    });
    if (tip)
      out.push({ geometry: outward(rings([ring(h, 1.6), ring(h + 0.35, 1.2)])), light: tip });
  }
  return out;
}

/**
 * Engine with depth: a dark bell, a glowing throat, an inner ring and a plug in the
 * middle, `small` leaves both out. No spokes: they made the glow look like a round window. Mounting face at z = 0, exhaust towards +Z. The bell is meant to sit inside
 * a housing (see cowl).
 */
export function drive({
  r,
  length = r * 1.7,
  plume = r * 6,
  facets = 16,
  small = false,
  core = '#ffffff',
  glow = '#7cc8ff',
  edge = '#1f6fe0',
  bell = 'grey',
  dark = 'deep',
}) {
  const ring = (k, z) => circle(r * k, z * length, facets, undefined, 0.5);
  const crease = facets < 12 ? 15 : 35;
  const out = [];
  const solid = (list, paint, opts) =>
    out.push({
      geometry: rings(
        list.map((q) => ring(...q)),
        opts,
      ),
      paint,
      crease,
    });
  const light = (list, colors) =>
    out.push({
      geometry: rings(
        list.map((q) => ring(...q)),
        { colors },
      ),
      light: true,
    });
  // Bell with a light lip.
  solid(
    small
      ? [
          [1, 0],
          [0.92, 0.9],
        ]
      : [
          [1, 0],
          [1, 0.42],
          [0.92, 0.48],
          [0.9, 0.88],
        ],
    dark,
  );
  solid(
    [
      [0.92, 0.86],
      [0.97, 0.89],
      [0.94, 1],
      [0.85, 1],
      [0.81, 0.95],
    ],
    bell,
  );
  // Behind the see-through glow, so that nothing shines through.
  solid(
    [
      [0.86, 0.97],
      [0.76, 0.5],
      [0.2, 0.4],
    ],
    dark,
    { capEnd: true },
  );
  const mix = lerp3(rgba(glow), rgba(core), 0.6).concat(1);
  if (small)
    light(
      [
        [0.81, 0.95],
        [0.76, 0.66],
        [0.4, 0.6],
        [0.02, 0.6],
      ],
      [rgba(edge), rgba(glow), rgba(core), rgba(core)],
    );
  else {
    light(
      [
        [0.81, 0.95],
        [0.78, 0.8],
        [0.74, 0.64],
        [0.66, 0.54],
        [0.24, 0.54],
      ],
      [rgba(edge, 1, 0.3), rgba(edge), rgba(glow), rgba(core), mix],
    );
    // Inner ring and plug: dark shapes against the light.
    solid(
      [
        [0.5, 0.62],
        [0.5, 0.74],
        [0.475, 0.74],
        [0.47, 0.62],
      ],
      bell,
    );
    solid(
      [
        [0.25, 0.52],
        [0.22, 0.7],
        [0.1, 0.84],
      ],
      bell,
      { capEnd: true },
    );
  }
  if (plume) {
    const sides = Math.min(facets, 12);
    const flame = (k, len, a, c, tail) => {
      const p = (f, z) => circle(r * k * f, z, sides, undefined, 0.5);
      out.push({
        geometry: rings(
          [
            p(1, length * 0.86),
            p(1.02, length * 1.08),
            p(0.84, length + len * 0.36),
            p(0.42, length + len),
          ],
          { colors: [rgba(c, 0), rgba(c, a * 0.7), rgba(tail, a * 0.34), rgba(tail, 0)] },
        ),
        light: true,
      });
    };
    flame(0.78, plume, 0.36, glow, edge);
    if (!small) flame(0.44, plume * 0.62, 0.45, core, glow);
  }
  return out;
}

/**
 * The housing round an engine or a group of them: the hull runs on past the nozzles as a
 * thick-walled ring. outline(t): closed ring of [x, y] at the front (t = 0) and the back
 * (t = 1) edge. cut(x, y): how far the back edge is cut away there, so that the glow shows.
 * Returns the parts, and the outside as a skin for lines and lights.
 */
export function cowl({
  from,
  to,
  n = 4,
  outline,
  wall = 1,
  cut = () => 0,
  depth = 8,
  paint = 'white',
  lip = 'pale',
  inside = 'deep',
  crease = 35,
}) {
  const ringAt = (t, shrink = 0, dz = 0) => {
    const pts = outline(t);
    const c = [0, 1].map((a) => pts.reduce((s, p) => s + p[a], 0) / pts.length);
    return pts.map(([x, y]) => {
      const d = Math.hypot(x - c[0], y - c[1]) || 1,
        k = 1 - shrink / d;
      return [c[0] + (x - c[0]) * k, c[1] + (y - c[1]) * k, lerp(from, to - cut(x, y), t) + dz];
    });
  };
  const skin = skinOf({
    at: stations(from, to, n),
    paint,
    crease,
    caps: [false, false],
    across: (z) => {
      const t = (z - from) / (to - from);
      return outline(t).map(([x, y]) => [x, y, -cut(x, y) * t]);
    },
  });
  const front = [ringAt(0, wall * 1.6, 0.4), ringAt(0)];
  const back = [ringAt(1), ringAt(1, wall * 0.35, 0.35), ringAt(1, wall, 0.1)];
  const inner = [ringAt(1, wall, 0.1), ringAt(1, wall * 1.25, -depth)];
  return {
    skin,
    parts: [
      { geometry: skin.geometry(), crease },
      { geometry: rings(front), paint: lip, crease },
      { geometry: rings(back), paint: lip, crease },
      { geometry: rings(inner, { capEnd: true }), paint: inside, crease },
    ],
  };
}

/**
 * Clustered machinery on part of a skin: boxes, ducts and pipes that follow its bends, in
 * patches with gaps between them. Far lighter than the kit's greebles: a box is ten triangles.
 */
export function machinery(
  skin,
  {
    lo,
    hi,
    z,
    clusters = 3,
    share = 0.8,
    size = 1.8,
    height = [0.4, 1.1],
    over = 0,
    seed = 1,
    paint = ['grey', 'dark', 'mid'],
    fill = 0.88,
  },
) {
  const r = rng(`${seed}/machinery`);
  const g = soup();
  const step = (z[1] - z[0]) / clusters;
  const piece = (v0, v1, z0, z1, h, name, inset = 0.12) => {
    const c = colorOf(name, r.pick([0.86, 1, 1.12]));
    const dv = (v1 - v0) * inset,
      dz = Math.min(0.14, (z1 - z0) * inset);
    const o = of(over, (z0 + z1) / 2);
    const low = [
      [v0, z0],
      [v1, z0],
      [v1, z1],
      [v0, z1],
    ].map(([v, q]) => skin.point(v, q, o - 0.15));
    const top = [
      [v0 + dv, z0 + dz],
      [v1 - dv, z0 + dz],
      [v1 - dv, z1 - dz],
      [v0 + dv, z1 - dz],
    ].map(([v, q]) => skin.point(v, q, o + h));
    g.quad(...top, c, c, c, c);
    for (let i = 0; i < 4; i++) {
      const k = (i + 1) % 4;
      g.quad(low[i], low[k], top[k], top[i], c, c, c, c);
    }
  };
  for (let i = 0; i < clusters; i++) {
    const a = z[0] + step * (i + r.range(0, 1 - share)),
      b = a + step * share;
    const mid = (a + b) / 2;
    const [l0, h0] = [of(lo, mid), of(hi, mid)];
    const wide = Math.abs(h0 - l0) * skin.stretch((l0 + h0) / 2, mid);
    const cols = Math.max(1, Math.round(wide / size)),
      rows = Math.max(1, Math.round((b - a) / size));
    const v = (s, q) => lerp(of(lo, q), of(hi, q), s);
    for (let j = 0; j < cols; j++) {
      let k = 0;
      while (k < rows) {
        const kind = r.next();
        const run = kind < 0.25 ? r.int(2, 5) : kind < 0.5 ? 2 : 1; // long ducts and single boxes
        const z0 = a + ((b - a) * k) / rows,
          z1 = Math.min(b, a + ((b - a) * (k + run)) / rows) - 0.22;
        k += run;
        if (!r.chance(fill)) continue;
        const [s0, s1] = [(j + 0.08) / cols, (j + 0.92) / cols];
        const q = (z0 + z1) / 2,
          h = r.range(height[0], height[1]);
        if (kind < 0.25) {
          // Two pipes side by side.
          const w = (s1 - s0) * 0.32;
          piece(v(s0, q), v(s0 + w, q), z0, z1, h * 0.55, paint[0], 0.25);
          piece(v(s1 - w, q), v(s1, q), z0, z1, h * 0.55, paint[0], 0.25);
        } else {
          const d = r.range(0, 0.25) * (s1 - s0);
          piece(v(s0 + d, q), v(s1, q), z0, z1, h, r.pick(paint));
          if (r.chance(0.35))
            piece(
              v(s0 + d + (s1 - s0) * 0.25, q),
              v(s1 - (s1 - s0) * 0.2, q),
              z0 + 0.3,
              z0 + (z1 - z0) * 0.6,
              h * 1.4,
              r.pick(paint),
            );
        }
      }
    }
  }
  const geometry = g.geometry();
  geometry.userData.piece = 30; // corners in one box: bake() gives each a single shade
  return { geometry, crease: 20 };
}

/**
 * Bakes soft shadow into the paint, in place of the exporter's own (set `shade: 1` there).
 * Large surfaces get it corner by corner in fine steps, so smooth hulls stay smooth. Small
 * parts get one shade each, which saves about a fifth of the file. scale: final size.
 */
export function bake(
  ship,
  { shade = 0.3, reach = 26, fine = 9, small = 5, rays = 40, scale = 1 } = {},
) {
  if (scale !== 1) for (const p of ship.parts) p.geometry.scale(scale, scale, scale);
  const solid = ship.parts.filter((p) => !p.lit);
  const join = (name) => {
    const all = solid.map((p) => p.geometry.getAttribute(name).array);
    const out = new Float32Array(all.reduce((n, a) => n + a.length, 0));
    let o = 0;
    for (const a of all) {
      out.set(a, o);
      o += a.length;
    }
    return out;
  };
  const open = occlusion(join('position'), join('normal'), { reach, rays });
  const step = (v, n) => shade + (1 - shade) * (Math.round(v ** 0.9 * n) / n);
  let o = 0;
  for (const part of solid) {
    const g = part.geometry,
      n = g.getAttribute('position').count;
    const own = g.getAttribute('color');
    g.computeBoundingSphere();
    const piece = g.userData.piece ?? (g.boundingSphere.radius < small ? n : 1);
    const color = new Float32Array(n * 4);
    for (let i = 0; i < n; i += piece) {
      let sum = 0;
      for (let j = i; j < i + piece; j++) sum += open[o + j];
      const k = step(sum / piece, piece > 1 ? 6 : fine);
      for (let j = i; j < i + piece; j++)
        for (let a = 0; a < 4; a++)
          color[j * 4 + a] = (own ? own.array[j * 4 + a] : part.color[a]) * (a < 3 ? k : 1);
    }
    g.setAttribute('color', new BufferAttribute(color, 4));
    o += n;
  }
  return ship;
}
