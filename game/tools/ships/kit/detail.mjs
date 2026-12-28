// Surface detail that follows a hull. Every function takes a hull (or anything
// with the same point/frame/width functions), the name of a strip, and an area:
//   { s: [from, to] across the strip (0..1), z: [from, to] along the ship }
// and returns parts for ship.add().

import { rng } from './rng.mjs';
import { soup } from './mesh.mjs';
import { block, box, footprint, lathe, tube } from './shapes.mjs';

/**
 * Armour plates with gaps between them. The dark hull below shows through the
 * gaps: those are the panel lines, and they have real depth.
 *
 * frames: z values where every strip of the hull breaks at once (the ship's
 *   ribs). Pass the same list to all strips, or the hull looks like cobblestones.
 * columns: plates across (a number, or shares such as [1, 2, 1]).
 * split: chance that a plate between two frames is cut in two along its length;
 *   splitAcross: chance that it is cut in two across.
 * gap, lift (height), bevel, cutSize in units; cut: chance of cut corners;
 * skip: chance of a missing plate; tone: strength of the random light and dark;
 * paint: name or ({ z, column, random, length }) => name (or null for no plate).
 * Left and right strips with the same seed mirror each other, and so do the
 * outer columns of one strip.
 */
export function plates(
  hull,
  strip,
  {
    s = [0, 1],
    z,
    frames = [],
    columns = 1,
    split = 0.35,
    splitAcross = 0.12,
    gap = 0.18,
    lift = 0.22,
    bevel = 0.14,
    cut = 0.1,
    cutSize = 1.6,
    skip = 0,
    paint = 'armour',
    tone = 0.05,
    seed = 1,
  },
) {
  const out = [];
  const mirrored = /left/i.test(strip);
  const widths = Array.isArray(columns) ? columns : Array(columns).fill(1);
  const total = widths.reduce((a, b) => a + b, 0);
  const ribs = [z[0], ...frames.filter((f) => f > z[0] + 1 && f < z[1] - 1), z[1]];
  let edge = 0;
  widths.forEach((share, column) => {
    const s0 = s[0] + ((s[1] - s[0]) * edge) / total;
    edge += share;
    const s1 = s[0] + ((s[1] - s[0]) * edge) / total;
    const port = widths.length > 1 ? column > (widths.length - 1) / 2 : mirrored;
    const pair = Math.min(column, widths.length - 1 - column);
    for (let i = 0; i + 1 < ribs.length; i++) {
      const r = rng(`${seed}/${pair}/${i}`);
      const make = (sa, sb, za, zb) => {
        const info = {
          s: (sa + sb) / 2,
          z: (za + zb) / 2,
          column,
          random: r.next(),
          length: zb - za,
        };
        const corner = () => (r.chance(cut) ? cutSize * r.range(0.6, 1.2) : 0);
        const front = corner(),
          back = corner(),
          side = r.chance(0.5);
        const cuts = side ? [front, 0, 0, back] : [0, front, back, 0];
        const level = 1 + (Math.round(r.range(-2, 2)) / 2) * tone;
        if (r.chance(skip)) return;
        const name = typeof paint === 'function' ? paint(info) : paint;
        const flip = ([a, b, c, d]) => [b, a, d, c];
        if (name)
          out.push({
            geometry: plate(hull, strip, {
              s: [sa, sb],
              z: [za, zb],
              gap,
              lift,
              bevel,
              cuts: port ? flip(cuts) : cuts,
            }),
            paint: name,
            level,
          });
      };
      const [za, zb] = [ribs[i], ribs[i + 1]];
      const parts =
        r.chance(split) && zb - za > 5
          ? [[za, za + (zb - za) * r.pick([0.35, 0.5, 0.65])]]
          : [[za, zb]];
      if (parts[0][1] !== zb) parts.push([parts[0][1], zb]);
      for (const [p, q] of parts) {
        if (r.chance(splitAcross)) {
          const k = r.pick([0.35, 0.5, 0.65]),
            m = s0 + (s1 - s0) * (port ? 1 - k : k);
          const halves = [
            [s0, m],
            [m, s1],
          ];
          for (const [sa, sb] of port ? halves.reverse() : halves) make(sa, sb, p, q);
        } else make(s0, s1, p, q);
      }
    }
  });
  return out;
}

/** One plate that bends with the hull. cuts: corner sizes [front s0, front s1, back s1, back s0]. */
export function plate(
  hull,
  strip,
  { s, z, gap = 0.4, lift = 0.4, bevel = 0.3, cuts = [0, 0, 0, 0], sink = 0.05 },
) {
  const g = soup();
  const zMid = (z[0] + z[1]) / 2;
  const w = Math.max(hull.width(strip, zMid), 0.01);
  const shape = (inset) => {
    const z0 = z[0] + inset,
      z1 = z[1] - inset;
    const room = Math.min((z1 - z0) * 0.45, (s[1] - s[0]) * w * 0.45);
    const c = cuts.map((v) => Math.max(0, Math.min(v, room) - inset * 0.58));
    const at = (q) => {
      const here = Math.max(hull.width(strip, q), 0.01);
      const l = Math.max(c[0] - (q - z0), c[3] - (z1 - q), 0) + inset;
      const e = Math.max(c[1] - (q - z0), c[2] - (z1 - q), 0) + inset;
      return [s[0] + l / here, s[1] - e / here];
    };
    return { z0, z1, c, at };
  };
  const outer = shape(gap / 2),
    inner = shape(gap / 2 + bevel);
  if (outer.z1 - outer.z0 < bevel * 2.2 || (s[1] - s[0]) * w < gap + bevel * 2.2)
    return g.geometry();
  const mids = hull.between(z[0] + gap + bevel + 0.2, z[1] - gap - bevel - 0.2);
  // One row of points at every corner cut and every bend; outer and inner rows pair up.
  const rows = (o, y) =>
    [o.z0, o.z0 + o.c[0], o.z0 + o.c[1], ...mids, o.z1 - o.c[2], o.z1 - o.c[3], o.z1]
      .sort((p, q) => p - q)
      .map((q) => o.at(q).map((across) => hull.point(strip, across, q, y)));
  const low = rows(outer, -sink),
    top = rows(inner, lift);
  for (let i = 0; i + 1 < top.length; i++) {
    g.quad(top[i][0], top[i][1], top[i + 1][1], top[i + 1][0]);
    g.quad(low[i][1], low[i + 1][1], top[i + 1][1], top[i][1]);
    g.quad(low[i + 1][0], low[i][0], top[i][0], top[i + 1][0]);
  }
  const e = top.length - 1;
  g.quad(low[0][0], low[0][1], top[0][1], top[0][0]);
  g.quad(low[e][1], low[e][0], top[e][0], top[e][1]);
  return g.geometry();
}

/** A long raised rail along the hull, to draw a line over many plates. */
export function rail(hull, strip, { s = 0.5, z, width = 0.8, height = 0.7, paint = 'armourDark' }) {
  const half = width / 2 / Math.max(hull.width(strip, (z[0] + z[1]) / 2), 0.01);
  return [
    {
      geometry: plate(hull, strip, {
        s: [s - half, s + half],
        z,
        gap: 0,
        lift: height,
        bevel: Math.min(width, height) * 0.25,
      }),
      paint,
    },
  ];
}

/** Rows of small lit windows. on: share that is lit; the rest is left out. */
export function windows(
  hull,
  strip,
  {
    s = [0.3, 0.7],
    z,
    rows = 2,
    size = [0.5, 1.1],
    step = 2,
    on = 0.6,
    lift = 0.32,
    light = 'window',
    seed = 1,
  },
) {
  const r = rng(`${seed}/win/${strip}/${z}`);
  const g = soup();
  for (let row = 0; row < rows; row++) {
    const across = rows === 1 ? (s[0] + s[1]) / 2 : s[0] + ((s[1] - s[0]) * row) / (rows - 1);
    for (let q = z[0]; q + size[1] <= z[1]; q += step) {
      if (!r.chance(on)) continue;
      const half = size[0] / 2 / Math.max(hull.width(strip, q), 0.01);
      const p = (a, b) => hull.point(strip, a, b, lift);
      g.quad(
        p(across - half, q),
        p(across + half, q),
        p(across + half, q + size[1]),
        p(across - half, q + size[1]),
      );
    }
  }
  return [{ geometry: g.geometry(), light }];
}

/** A painted or lit strip lying on the surface, for stripes and light bars. */
export function band(hull, strip, { s, z, lift = 0.32, paint, light, color }) {
  const g = soup();
  const zs = [z[0], ...hull.between(z[0], z[1]), z[1]];
  for (let i = 0; i + 1 < zs.length; i++) {
    const p = (a, b) => hull.point(strip, a, b, lift);
    g.quad(p(s[0], zs[i]), p(s[1], zs[i]), p(s[1], zs[i + 1]), p(s[0], zs[i + 1]));
  }
  return [{ geometry: g.geometry(), paint, light, color }];
}

/**
 * Machinery: boxes, tanks, hatches, ducts and pipe runs on a grid, so that
 * nothing overlaps. fill: share of cells used; size: cell size in units.
 */
export function greebles(
  hull,
  strip,
  {
    s = [0.1, 0.9],
    z,
    size = 4,
    height = [0.6, 1.8],
    fill = 0.75,
    lift = 0,
    paint = ['machine', 'machineLight'],
    kinds = ['box', 'box', 'low', 'tank', 'vent', 'pipes', 'hatch'],
    seed = 1,
  },
) {
  const r = rng(`${seed}/greeble/${strip}/${z}`);
  const out = [];
  const length = z[1] - z[0];
  const rowsN = Math.max(1, Math.round(length / size));
  for (let i = 0; i < rowsN; i++) {
    const zc = z[0] + (length * (i + 0.5)) / rowsN;
    const w = hull.width(strip, zc) * (s[1] - s[0]);
    const cols = Math.max(1, Math.round(w / size));
    const cw = w / cols,
      cd = length / rowsN;
    for (let j = 0; j < cols; j++) {
      const kind = r.pick(kinds),
        color = r.pick(paint),
        h = r.range(height[0], height[1]);
      const fw = cw * r.range(0.6, 0.92),
        fd = cd * r.range(0.6, 0.95);
      const level = 1 + (Math.round(r.range(-2, 2)) / 2) * 0.12;
      if (!r.chance(fill)) continue;
      const at = hull.frame(strip, s[0] + ((s[1] - s[0]) * (j + 0.5)) / cols, zc, { lift });
      const add = (geometry, p = color) => out.push({ geometry, at, paint: p, level });
      if (kind === 'box') {
        add(box(fw, h, fd, { taper: h * 0.12 }));
        if (r.chance(0.5)) add(box(fw * 0.5, h * 0.35, fd * 0.45, { base: h, bevel: 0.1 }));
      } else if (kind === 'low') {
        add(block(footprint(fw, fd, { cut: Math.min(fw, fd) * 0.3 }), h * 0.45, { bevel: 0.15 }));
      } else if (kind === 'tank') {
        const rad = Math.min(fw * 0.42, h * 0.7);
        add(tube([0, rad * 0.6, -fd / 2], [0, rad * 0.6, fd / 2], rad, rad, 8));
      } else if (kind === 'vent') {
        add(vent(fw, fd, h * 0.5));
      } else if (kind === 'pipes') {
        const n = r.int(2, 3),
          rad = Math.min(0.32, fw / n / 3);
        for (let k = 0; k < n; k++) {
          const x = ((k + 0.5) / n - 0.5) * fw;
          add(tube([x, rad, -cd / 2], [x, rad, cd / 2], rad, rad, 5));
        }
      } else {
        const rad = Math.min(fw, fd) * 0.42;
        add(
          lathe(
            [
              [rad, 0],
              [rad, h * 0.3],
              [rad * 0.8, h * 0.42],
              [rad * 0.3, h * 0.42],
            ],
            { sides: 8 },
          ),
        );
      }
    }
  }
  return out;
}

/** Louvred vent: a row of slanted blades in a frame. */
export function vent(w, d, h = 0.6, blades = Math.max(3, Math.round(d / 0.9))) {
  const g = soup();
  const step = d / blades;
  for (let i = 0; i < blades; i++) {
    const z = -d / 2 + i * step,
      x = w / 2;
    const t = step * 0.55;
    g.quad([x, h, z + t], [-x, h, z + t], [-x, 0, z + step], [x, 0, z + step]);
    g.quad([x, 0, z], [-x, 0, z], [-x, h, z + t], [x, h, z + t]);
    g.tri([x, 0, z], [x, h, z + t], [x, 0, z + step]);
    g.tri([-x, 0, z + step], [-x, h, z + t], [-x, 0, z]);
  }
  return g.geometry();
}
