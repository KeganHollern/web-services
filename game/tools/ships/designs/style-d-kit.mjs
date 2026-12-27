// Shared forms for the ship style "Spearheads". Everything is a "skin": a list of points across
// the ship that changes along z. Skins carry shells (big armour pieces with their own
// curved outline) and blades. Works together with the kit in tools/ships/kit/.
import { Matrix4, Vector3 } from 'three';

import { circle, skin as rings, soup, stations } from '../kit/index.mjs';
import { lerp, lerp3, rgba } from '../kit/mesh.mjs';

export const of = (v, z) => (typeof v === 'function' ? v(z) : v);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (t) => t * t * (3 - 2 * t);
/** 0 before a, 1 after b, soft in between. */
export const ramp = (a, b) => (z) => smooth(clamp((z - a) / (b - a), 0, 1));

/** Natural spline through [z, value] points: the softest line. It can swing past a point. */
export function spline(points) {
  const n = points.length;
  const [z, v] = [points.map((p) => p[0]), points.map((p) => p[1])];
  const m = Array(n).fill(0),
    c = Array(n).fill(0),
    d = Array(n).fill(0);
  for (let i = 1; i < n - 1; i++) {
    const [h0, h1] = [z[i] - z[i - 1], z[i + 1] - z[i]];
    const r = 6 * ((v[i + 1] - v[i]) / h1 - (v[i] - v[i - 1]) / h0);
    const k = 2 * (h0 + h1) - h0 * c[i - 1];
    c[i] = h1 / k;
    d[i] = (r - h0 * d[i - 1]) / k;
  }
  for (let i = n - 2; i > 0; i--) m[i] = d[i] - c[i] * m[i + 1];
  return (q) => {
    const t = clamp(q, z[0], z[n - 1]);
    let i = 0;
    while (i < n - 2 && t > z[i + 1]) i++;
    const h = z[i + 1] - z[i],
      a = (z[i + 1] - t) / h,
      b = 1 - a;
    return a * v[i] + b * v[i + 1] + (((a ** 3 - a) * m[i] + (b ** 3 - b) * m[i + 1]) * h * h) / 6;
  };
}

// Colours by name, so that one surface can carry several paints.
let palette = {};
export const usePalette = (p) => (palette = p);
const ink = (name, level = 1) => rgba(palette[name] ?? name, 1, level);
export const colorOf = ink;

/** Turns a closed mesh right side out if it was built inside out. */
export function outward(g) {
  const p = g.getAttribute('position').array;
  let volume = 0;
  for (let i = 0; i < p.length; i += 9)
    volume +=
      p[i] * (p[i + 4] * p[i + 8] - p[i + 5] * p[i + 7]) -
      p[i + 1] * (p[i + 3] * p[i + 8] - p[i + 5] * p[i + 6]) +
      p[i + 2] * (p[i + 3] * p[i + 7] - p[i + 4] * p[i + 6]);
  if (volume >= 0) return g;
  for (const a of Object.values(g.attributes))
    for (let i = 0; i < a.count; i += 3)
      for (let k = 0; k < a.itemSize; k++) {
        const [u, v] = [(i + 1) * a.itemSize + k, (i + 2) * a.itemSize + k];
        [a.array[u], a.array[v]] = [a.array[v], a.array[u]];
      }
  return g;
}

/**
 * A surface along the ship. across(z) gives points [x, y, dz = 0].
 * sym: the points are the right half, bottom centre to top centre; the left is mirrored.
 * Otherwise they are a closed ring, counter-clockwise seen from behind.
 * paint: name, or (k, z) => name, with k the number of the run between two points.
 */
export function skinOf({
  at: zs,
  across,
  sym = false,
  paint = 'armour',
  crease = 30,
  caps = [true, true],
}) {
  const n = across(zs[0]).length;
  const spans = sym ? n - 1 : n;
  /** v runs 0..1 over the points. */
  const point = (v, z) => {
    const p = across(z);
    const t = clamp(v, 0, 1) * spans,
      k = Math.min(Math.floor(t), spans - 1);
    const [x, y, dz = 0] = lerp3(
      [...p[k], 0].slice(0, 3),
      [...p[(k + 1) % n], 0].slice(0, 3),
      t - k,
    );
    return [x, y, z + dz];
  };
  const normal = (v, z) => {
    const e = 0.35 / spans,
      q = 0.6;
    const V = (a, b) => new Vector3(...point(a, b));
    const lo = Math.max(zs[0], z - q),
      hi = Math.min(zs.at(-1), z + q);
    const a =
      sym && v > 1 - 1e-6
        ? new Vector3(-1, 0, 0)
        : sym && v < 1e-6
          ? new Vector3(1, 0, 0)
          : V(v + e, z).sub(V(v - e, z));
    const nrm = a.cross(V(v, hi).sub(V(v, lo))).normalize();
    return nrm;
  };
  const surface = {
    zs,
    spans,
    sym,
    crease,
    point(v, z, lift = 0) {
      const p = point(v, z);
      if (!lift) return p;
      const m = normal(v, z);
      return [p[0] + m.x * lift, p[1] + m.y * lift, p[2] + m.z * lift];
    },
    normal,
    /** Length of one unit of v at (v, z). */
    stretch(v, z) {
      const e = 0.02;
      const a = point(Math.max(0, v - e), z),
        b = point(Math.min(1, v + e), z);
      return (
        Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]) /
        (Math.min(1, v + e) - Math.max(0, v - e))
      );
    },
    frame(v, z, { lift = 0, yaw = 0 } = {}) {
      const p = surface.point(v, z, lift),
        up = normal(v, z);
      const back = new Vector3(...point(v, z + 0.5)).sub(new Vector3(...point(v, z - 0.5)));
      const x = new Vector3().crossVectors(up, back).normalize();
      const m = new Matrix4()
        .makeBasis(x, up, new Vector3().crossVectors(x, up).normalize())
        .setPosition(...p);
      return yaw ? m.multiply(new Matrix4().makeRotationY((yaw * Math.PI) / 180)) : m;
    },
    geometry() {
      const g = soup();
      const color = (k, z) => ink(typeof paint === 'function' ? paint(k, z) : paint);
      const full = (z) => {
        const p = across(z).map(([x, y, dz = 0]) => [x, y, z + dz]);
        if (!sym) return p;
        const left = p
          .slice(1, -1)
          .reverse()
          .map(([x, y, q]) => [-x, y, q]);
        return [...p, ...left];
      };
      const rings = zs.map(full),
        m = rings[0].length;
      const half = (j) => (sym && j >= n - 1 ? m - 1 - j : j);
      for (let i = 0; i + 1 < zs.length; i++)
        for (let j = 0; j < m; j++) {
          const k = (j + 1) % m,
            c = color(half(j), (zs[i] + zs[i + 1]) / 2);
          g.quad(rings[i][j], rings[i][k], rings[i + 1][k], rings[i + 1][j], c, c, c, c);
        }
      const cap = (ring, flip, z) => {
        const mid = [0, 1, 2].map((a) => ring.reduce((s, p) => s + p[a], 0) / m);
        const c = color(-1, z);
        ring.forEach((p, j) => {
          const q = ring[(j + 1) % m];
          if (flip) g.tri(mid, q, p, c, c, c);
          else g.tri(mid, p, q, c, c, c);
        });
      };
      if (caps[0]) cap(rings[0], true, zs[0]);
      if (caps[1]) cap(rings.at(-1), false, zs.at(-1));
      return caps[0] && caps[1] ? outward(g.geometry()) : g.geometry();
    },
  };
  return surface;
}

/**
 * A piece of armour lying on a skin, with a free outline: from lo(z) to hi(z) across it,
 * between two z values. Where lo meets hi it runs out in a point. On a symmetric skin,
 * hi = 1 or lo = 0 crosses the centre line without a seam.
 */
export function shell(
  skin,
  {
    z: [z0, z1],
    n = 20,
    extra = [],
    lo = 0,
    hi = 1,
    lift = 1,
    sink = 0.5,
    bevel = 0.4,
    paint = 'armour',
    rim = paint,
    crease = 30,
  },
) {
  const g = soup();
  const count = skin.spans;
  const zs = stations(
    z0,
    z1,
    n,
    extra.filter((q) => q > z0 && q < z1),
  );
  const color = (v, z, name) => ink(typeof name === 'function' ? name(v, z) : name);
  const rows = zs.map((z, i) => {
    let a = clamp(of(lo, z), 0, 1),
      b = clamp(of(hi, z), 0, 1);
    if (a > b) a = b = (a + b) / 2;
    const openA = skin.sym && a <= 1e-6,
      openB = skin.sym && b >= 1 - 1e-6;
    const end = i === 0 || i === zs.length - 1;
    const q =
      i === 0
        ? Math.min(z + bevel, (zs[0] + zs[1]) / 2)
        : i === zs.length - 1
          ? Math.max(z - bevel, (zs.at(-1) + zs.at(-2)) / 2)
          : z;
    const room = (b - a) * 0.45;
    const ia = openA ? 0 : Math.min(bevel / skin.stretch(a, z), room),
      ib = openB ? 0 : Math.min(bevel / skin.stretch(b, z), room);
    const top = [],
      vs = [];
    for (let k = 0; k <= count; k++) {
      const v = clamp(k / count, a + ia, b - ib);
      vs.push(v);
      top.push(skin.point(v, q, of(lift, z)));
    }
    return {
      z,
      a,
      b,
      vs,
      top,
      end,
      low: [skin.point(a, z, -sink), skin.point(b, z, -sink)],
      openA,
      openB,
    };
  });
  for (let i = 0; i + 1 < rows.length; i++) {
    const [p, q] = [rows[i], rows[i + 1]];
    const zm = (p.z + q.z) / 2;
    for (let k = 0; k < count; k++) {
      const c = color((p.vs[k] + p.vs[k + 1] + q.vs[k] + q.vs[k + 1]) / 4, zm, paint);
      g.quad(p.top[k], p.top[k + 1], q.top[k + 1], q.top[k], c, c, c, c);
    }
    const c = color(0, zm, rim);
    if (!p.openA || !q.openA) g.quad(p.low[0], p.top[0], q.top[0], q.low[0], c, c, c, c);
    if (!p.openB || !q.openB) g.quad(p.top[count], p.low[1], q.low[1], q.top[count], c, c, c, c);
  }
  // Front and back faces.
  for (const [row, flip] of [
    [rows[0], true],
    [rows.at(-1), false],
  ]) {
    const c = color(0, row.z, rim);
    for (let k = 0; k < count; k++) {
      const [a, b] = [row.vs[k], row.vs[k + 1]];
      if (b - a < 1e-6) continue;
      const wide = (v) => lerp(row.a, row.b, (v - row.vs[0]) / (row.vs[count] - row.vs[0]));
      const [d, e] = [skin.point(wide(a), row.z, -sink), skin.point(wide(b), row.z, -sink)];
      if (flip) g.quad(d, e, row.top[k + 1], row.top[k], c, c, c, c);
      else g.quad(e, d, row.top[k], row.top[k + 1], c, c, c, c);
    }
  }
  const out = [{ geometry: g.geometry(), crease }];
  if (!skin.sym) return out;
  // The left side.
  const m = soup();
  const p = out[0].geometry.getAttribute('position').array,
    col = out[0].geometry.getAttribute('color').array;
  for (let i = 0; i < p.length; i += 9) {
    const t = [0, 6, 3].map((o) => [-p[i + o], p[i + o + 1], p[i + o + 2]]);
    const c = [...col.slice((i / 9) * 12, (i / 9) * 12 + 4)];
    m.tri(...t, c, c, c);
  }
  out.push({ geometry: m.geometry(), crease });
  return joined(out, crease);
}

// One geometry from several, so that normals run through over the centre line.
function joined(parts, crease) {
  const g = soup();
  for (const { geometry } of parts) {
    const p = geometry.getAttribute('position').array,
      c = geometry.getAttribute('color').array;
    for (let i = 0; i < p.length / 9; i++) {
      const at = (k) => [...p.slice(i * 9 + k * 3, i * 9 + k * 3 + 3)];
      const col = [...c.slice(i * 12, i * 12 + 4)];
      g.tri(at(0), at(1), at(2), col, col, col);
    }
  }
  return [{ geometry: g.geometry(), crease }];
}

/** Smooth path through points in space, t = 0..1. */
export function path(points) {
  const n = points.length - 1;
  return (t) => {
    const u = clamp(t, 0, 1) * n,
      i = Math.min(Math.floor(u), n - 1),
      f = u - i;
    const p = [points[Math.max(0, i - 1)], points[i], points[i + 1], points[Math.min(n, i + 2)]];
    return [0, 1, 2].map((a) => {
      const [p0, p1, p2, p3] = p.map((q) => q[a]);
      const m1 = i === 0 ? p2 - p1 : (p2 - p0) / 2,
        m2 = i === n - 1 ? p2 - p1 : (p3 - p1) / 2;
      const f2 = f * f,
        f3 = f2 * f;
      return (
        (2 * f3 - 3 * f2 + 1) * p1 +
        (f3 - 2 * f2 + f) * m1 +
        (-2 * f3 + 3 * f2) * p2 +
        (f3 - f2) * m2
      );
    });
  };
}

/**
 * A blade or fin between a leading and a trailing edge, both given as points from root to tip.
 * thick: thickness at root and tip. facet: hard ridge instead of a rounded section.
 * edge: paint of the leading edge strip.
 */
export function blade({
  lead,
  trail,
  thick: [t0, t1],
  n = 8,
  facet = false,
  straight = false,
  paint = 'armour',
  edge = paint,
  tail = paint,
}) {
  const [a, b] = straight
    ? [lead, trail].map((q) => (t) => {
        const u = t * (q.length - 1),
          i = Math.min(Math.floor(u), q.length - 2);
        return lerp3(q[i], q[i + 1], u - i);
      })
    : [path(lead), path(trail)];
  const steps = straight ? stations(0, 1, lead.length) : stations(0, 1, n);
  const mid = (t) => lerp3(a(t), b(t), 0.4);
  const shape = facet
    ? [
        [0, 0],
        [0.1, 0.42],
        [0.42, 1],
        [0.84, 0.72],
        [1, 0.12],
      ]
    : [
        [0, 0],
        [0.07, 0.42],
        [0.24, 0.86],
        [0.45, 1],
        [0.78, 0.66],
        [1, 0.08],
      ];
  const rings = steps.map((t) => {
    const e = 0.02,
      u = new Vector3(...mid(Math.min(1, t + e))).sub(new Vector3(...mid(Math.max(0, t - e))));
    const up = new Vector3(-u.y, u.x, 0).normalize(); // square to the span, across the flight line
    const [p, q] = [a(t), b(t)],
      half = lerp(t0, t1, t) / 2;
    const at = (c, h) => {
      const o = lerp3(p, q, c);
      return [o[0] + up.x * h * half, o[1] + up.y * h * half, o[2]];
    };
    return [
      ...shape.map(([c, h]) => at(c, h)),
      ...shape
        .slice(1)
        .reverse()
        .map(([c, h]) => at(c, -h)),
    ];
  });
  const g = soup(),
    m = rings[0].length,
    s = shape.length;
  for (let i = 0; i + 1 < rings.length; i++)
    for (let j = 0; j < m; j++) {
      const k = (j + 1) % m;
      const near = j === 0 || j === m - 1,
        far = j === s - 1 || j === s - 2 || j === s;
      const c = ink(near ? edge : far ? tail : paint);
      g.quad(rings[i][j], rings[i][k], rings[i + 1][k], rings[i + 1][j], c, c, c, c);
    }
  for (const [ring, flip] of [
    [rings[0], true],
    [rings.at(-1), false],
  ]) {
    const c = ink(edge),
      o = [0, 1, 2].map((x) => ring.reduce((v, p) => v + p[x], 0) / m);
    ring.forEach((p, j) => {
      const q = ring[(j + 1) % m];
      if (flip) g.tri(o, q, p, c, c, c);
      else g.tri(o, p, q, c, c, c);
    });
  }
  return { geometry: outward(g.geometry()), crease: facet ? 3 : 32 };
}

/**
 * Half of a sleek cross-section, bottom centre to top centre: an upper and a lower bow over
 * a sharp edge at half width w. up / down: height above and below the edge; full: how full
 * the bows are (1 = straight to a ridge, 2 = round, 4 = boxy); belt: height of the edge band.
 */
export function bows({
  w,
  up,
  down,
  y = 0,
  belt = 0,
  fullUp = 2,
  fullDown = fullUp,
  power = 1,
  nUp = 7,
  nDown = 6,
}) {
  const bow = (x, full) => (1 - Math.min(1, x) ** full) ** power;
  const out = [];
  for (let i = 0; i <= nDown; i++) {
    const x = Math.sin(((i / nDown) * Math.PI) / 2);
    out.push([w * x, y - belt / 2 - down * bow(x, fullDown)]);
  }
  for (let i = 0; i <= nUp; i++) {
    const x = Math.cos(((i / nUp) * Math.PI) / 2);
    out.push([w * x, y + belt / 2 + up * bow(x, fullUp)]);
  }
  return out;
}

/** Closed oval ring round (x, y); n: 2 = ellipse, more = squarer. */
export function oval({ x = 0, y = 0, w, h, sides = 16, n = 2.4 }) {
  return Array.from({ length: sides }, (_, i) => {
    const a = ((i + 0.5) / sides) * Math.PI * 2 - Math.PI / 2;
    const [c, s] = [Math.cos(a), Math.sin(a)];
    return [
      x + (w / 2) * Math.sign(c) * Math.abs(c) ** (2 / n),
      y + (h / 2) * Math.sign(s) * Math.abs(s) ** (2 / n),
    ];
  });
}

/**
 * Engine: mounting face at z = 0, exhaust towards +Z. A stepped bell with a glowing gap round
 * its waist (that one shows from above), a deep throat that gets brighter inwards, and a
 * plume. facets: number of flat sides (6 or 8 for the hard side, 20 for the smooth one).
 */
export function thruster({
  r,
  length = r * 1.7,
  plume = r * 5,
  facets = 20,
  turn = 0.5,
  core = '#ffffff',
  glow = '#7cc8ff',
  edge = '#1f6fe0',
  bell = 'grey',
  dark = 'deep',
  squash = 1,
}) {
  const ring = (k, z) => circle(r * k, z * length, facets, r * k * squash, turn);
  const hex = (n) => palette[n] ?? n;
  const crease = facets < 12 ? 15 : 35;
  const out = [];
  const solid = (list, paint) =>
    out.push({ geometry: rings(list.map((q) => ring(...q))), paint: hex(paint), crease });
  solid(
    [
      [0.72, 0],
      [0.86, 0.06],
      [1, 0.16],
      [1, 0.4],
      [0.93, 0.46],
      [0.8, 0.46],
    ],
    bell,
  );
  solid(
    [
      [0.8, 0.58],
      [0.95, 0.58],
      [0.97, 0.62],
      [0.88, 0.98],
      [0.86, 1],
      [0.79, 1],
      [0.76, 0.96],
    ],
    dark,
  );
  // Behind the glow: the glow is see-through, so without this other engines would show in it.
  out.push({
    geometry: rings([ring(0.78, 0.975), ring(0.75, 0.8), ring(0.72, 0.68), ring(0.3, 0.66)], {
      capEnd: true,
    }),
    paint: hex(dark),
    crease,
  });
  const light = (list, colors) =>
    out.push({
      geometry: rings(
        list.map((q) => ring(...q)),
        { colors, capEnd: list.at(-1)[0] < 0.1 },
      ),
      light: true,
    });
  light(
    [
      [0.82, 0.45],
      [0.82, 0.59],
    ],
    [rgba(glow), rgba(edge)],
  );
  // Throat: rings run from the lip inwards, so that they face the exhaust.
  const mix = lerp3(rgba(glow), rgba(core), 0.5).concat(1);
  light(
    [
      [0.76, 0.965],
      [0.73, 0.8],
      [0.7, 0.7],
      [0.56, 0.68],
      [0.38, 0.69],
      [0.02, 0.7],
    ],
    [rgba(edge, 1, 0.25), rgba(edge), rgba(glow), mix, rgba(core), rgba(core)],
  );
  if (plume) {
    const flame = (k, len, a, c, tail) => {
      const p = (f, z) => circle(r * k * f, z, facets, r * k * f * squash, turn);
      out.push({
        geometry: rings(
          [
            p(1, length * 0.74),
            p(1.02, length),
            p(0.72, length + len * 0.4),
            p(0.06, length + len),
          ],
          { colors: [rgba(c, 0), rgba(c, a * 0.75), rgba(tail, a * 0.35), rgba(tail, 0)] },
        ),
        light: true,
      });
    };
    flame(0.7, plume, 0.42, glow, edge);
    flame(0.42, plume * 0.55, 0.6, core, glow);
  }
  return out;
}
