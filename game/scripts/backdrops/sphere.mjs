// The half of a planet we see, as a flat square of cells.
//
// The map is stereographic: circles stay circles and angles stay angles, so craters, rivers and
// winds can be worked out on it as if it were flat. The view is along z; x runs right, y down.

export const EDGE = 1.08; // a little beyond the visible rim, so slopes and shadows work there

export class Sphere {
  constructor(n) {
    this.n = n;
    const size = n * n;
    this.size = size;
    this.x = new Float32Array(size);
    this.y = new Float32Array(size);
    this.z = new Float32Array(size);
    /** 1 where the cell is part of the map. */
    this.on = new Uint8Array(size);
    /** Width of a cell in planet radii. */
    this.cell = new Float32Array(size);
    for (let j = 0, i = 0; j < n; j++) {
      const v = (((j + 0.5) / n) * 2 - 1) * EDGE;
      for (let k = 0; k < n; k++, i++) {
        const u = (((k + 0.5) / n) * 2 - 1) * EDGE;
        const r2 = u * u + v * v;
        const d = 1 + r2;
        this.x[i] = (2 * u) / d;
        this.y[i] = (2 * v) / d;
        this.z[i] = (1 - r2) / d;
        this.cell[i] = ((2 / d) * 2 * EDGE) / n;
        this.on[i] = r2 < EDGE * EDGE ? 1 : 0;
      }
    }
  }

  field() {
    return new Float32Array(this.size);
  }

  /** A field from a function of the place on the sphere. */
  fill(fn) {
    const out = this.field();
    const { x, y, z, on, size } = this;
    for (let i = 0; i < size; i++) if (on[i]) out[i] = fn(x[i], y[i], z[i], i);
    return out;
  }

  /** The same field on another grid. */
  resample(field, target) {
    const out = target.field();
    const scale = this.n / target.n;
    for (let j = 0, i = 0; j < target.n; j++) {
      const v = (j + 0.5) * scale - 0.5;
      for (let k = 0; k < target.n; k++, i++) {
        if (target.on[i]) out[i] = cubic(field, this.n, (k + 0.5) * scale - 0.5, v);
      }
    }
    return out;
  }
}

/** Between the four cells around (u, v). */
export function linear(f, n, u, v) {
  const m = n - 1.001;
  u = u < 0 ? 0 : u > m ? m : u;
  v = v < 0 ? 0 : v > m ? m : v;
  const k = u | 0;
  const j = v | 0;
  const a = u - k;
  const b = v - j;
  const i = j * n + k;
  const top = f[i] + (f[i + 1] - f[i]) * a;
  const low = f[i + n] + (f[i + n + 1] - f[i + n]) * a;
  return top + (low - top) * b;
}

function spline(a, b, c, d, t) {
  return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}

/** Smooth curve through the sixteen cells around (u, v). */
export function cubic(f, n, u, v) {
  const k = Math.floor(u);
  const j = Math.floor(v);
  if (k < 1 || j < 1 || k > n - 3 || j > n - 3) return linear(f, n, u, v);
  const a = u - k;
  const i = (j - 1) * n + k;
  const p = spline(f[i - 1], f[i], f[i + 1], f[i + 2], a);
  const i1 = i + n;
  const q = spline(f[i1 - 1], f[i1], f[i1 + 1], f[i1 + 2], a);
  const i2 = i1 + n;
  const r = spline(f[i2 - 1], f[i2], f[i2 + 1], f[i2 + 2], a);
  const i3 = i2 + n;
  const s = spline(f[i3 - 1], f[i3], f[i3 + 1], f[i3 + 2], a);
  return spline(p, q, r, s, v - j);
}

/** Box blur, repeated: close to a soft round blur. `radius` in cells. */
export function blur(field, n, radius, passes = 2) {
  let src = Float32Array.from(field);
  let dst = new Float32Array(field.length);
  const w = 1 / (2 * radius + 1);
  for (let p = 0; p < passes * 2; p++) {
    // Rows, then columns: each pass writes the picture turned on its side.
    for (let j = 0; j < n; j++) {
      const row = j * n;
      let sum = src[row] * (radius + 1);
      for (let k = 1; k <= radius; k++) sum += src[row + k];
      for (let k = 0; k < n; k++) {
        dst[k * n + j] = sum * w;
        const inn = k + radius + 1 < n ? k + radius + 1 : n - 1;
        const out = k - radius > 0 ? k - radius : 0;
        sum += src[row + inn] - src[row + out];
      }
    }
    [src, dst] = [dst, src];
  }
  return src;
}

/** Stretches a field so that the given shares of its cells end at 0 and 1. */
export function normalize(sphere, field, low = 0.01, high = 0.99) {
  const picks = [];
  const step = Math.max(1, Math.floor(sphere.size / 60000));
  for (let i = 0; i < sphere.size; i += step) if (sphere.on[i]) picks.push(field[i]);
  picks.sort((a, b) => a - b);
  const lo = picks[Math.floor(low * (picks.length - 1))];
  const hi = picks[Math.floor(high * (picks.length - 1))];
  for (let i = 0; i < sphere.size; i++) field[i] = (field[i] - lo) / (hi - lo);
  return field;
}
