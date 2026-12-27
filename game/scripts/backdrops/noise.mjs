// Seeded random numbers and noise. The same seed always gives the same picture.

export function hashText(text) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return h;
}

/** Random numbers from 0 to 1. */
export function makeRandom(seed) {
  let a = hashText(String(seed));
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random direction. */
export function randomDirection(random) {
  const z = random() * 2 - 1;
  const a = random() * Math.PI * 2;
  const r = Math.sqrt(1 - z * z);
  return [r * Math.cos(a), r * Math.sin(a), z];
}

/** Gradient noise in space, about -1 to 1. */
export function makeNoise(seed) {
  const random = makeRandom(seed);
  const perm = new Uint8Array(512);
  const order = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  for (let i = 0; i < 512; i++) perm[i] = order[i & 255];
  const g = new Float32Array(256 * 3);
  for (let i = 0; i < 256; i++) g.set(randomDirection(random), i * 3);

  return (x, y, z) => {
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const fz = Math.floor(z);
    const X = fx & 255;
    const Y = fy & 255;
    const Z = fz & 255;
    x -= fx;
    y -= fy;
    z -= fz;
    const u = x * x * x * (x * (x * 6 - 15) + 10);
    const v = y * y * y * (y * (y * 6 - 15) + 10);
    const w = z * z * z * (z * (z * 6 - 15) + 10);
    const a = perm[X] + Y;
    const b = perm[X + 1] + Y;
    const aa = perm[a] + Z;
    const ab = perm[a + 1] + Z;
    const ba = perm[b] + Z;
    const bb = perm[b + 1] + Z;
    let i = perm[aa] * 3;
    const n000 = g[i] * x + g[i + 1] * y + g[i + 2] * z;
    i = perm[ba] * 3;
    const n100 = g[i] * (x - 1) + g[i + 1] * y + g[i + 2] * z;
    i = perm[ab] * 3;
    const n010 = g[i] * x + g[i + 1] * (y - 1) + g[i + 2] * z;
    i = perm[bb] * 3;
    const n110 = g[i] * (x - 1) + g[i + 1] * (y - 1) + g[i + 2] * z;
    i = perm[aa + 1] * 3;
    const n001 = g[i] * x + g[i + 1] * y + g[i + 2] * (z - 1);
    i = perm[ba + 1] * 3;
    const n101 = g[i] * (x - 1) + g[i + 1] * y + g[i + 2] * (z - 1);
    i = perm[ab + 1] * 3;
    const n011 = g[i] * x + g[i + 1] * (y - 1) + g[i + 2] * (z - 1);
    i = perm[bb + 1] * 3;
    const n111 = g[i] * (x - 1) + g[i + 1] * (y - 1) + g[i + 2] * (z - 1);
    const x00 = n000 + u * (n100 - n000);
    const x10 = n010 + u * (n110 - n010);
    const x01 = n001 + u * (n101 - n001);
    const x11 = n011 + u * (n111 - n011);
    const y0 = x00 + v * (x10 - x00);
    const y1 = x01 + v * (x11 - x01);
    return (y0 + w * (y1 - y0)) * 1.6;
  };
}

/** Several layers of noise, each finer and weaker. About -1 to 1. */
export function fbm(noise, x, y, z, octaves, gain = 0.5) {
  let sum = 0;
  let amp = 1;
  let total = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * noise(x, y, z);
    total += amp;
    amp *= gain;
    // Not exactly 2, and shifted, so the layers' grids never line up.
    x = x * 2.03 + 17.1;
    y = y * 2.03 - 9.7;
    z = z * 2.03 + 4.3;
  }
  return sum / total;
}

/** Noise with sharp crests, 0 to 1, for mountain chains and cracks. */
export function ridged(noise, x, y, z, octaves, gain = 0.5) {
  let sum = 0;
  let amp = 1;
  let total = 0;
  let weight = 1;
  for (let o = 0; o < octaves; o++) {
    let n = 1 - Math.abs(noise(x, y, z));
    n *= n * weight;
    weight = Math.min(1, Math.max(0, n * 1.8));
    sum += amp * n;
    total += amp;
    amp *= gain;
    x = x * 2.03 + 11.3;
    y = y * 2.03 + 23.9;
    z = z * 2.03 - 7.7;
  }
  return sum / total;
}

export const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
export const mix = (a, b, t) => a + (b - a) * t;
export const smooth = (a, b, x) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/**
 * Space divided among scattered points. Writes into `out`: distance to the nearest point, distance
 * to the second nearest, the nearest point itself (3 values) and a random number of its own.
 */
export function makeCells(seed) {
  const salt = hashText(String(seed));
  const hash = (i, j, k) => {
    let h = Math.imul(i, 374761393) + Math.imul(j, 668265263) + Math.imul(k, 2147483647) + salt;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return (h ^ (h >>> 16)) >>> 0;
  };
  return (x, y, z, out) => {
    const fx = Math.floor(x);
    const fy = Math.floor(y);
    const fz = Math.floor(z);
    let d1 = 9;
    let d2 = 9;
    for (let a = -1; a <= 1; a++) {
      for (let b = -1; b <= 1; b++) {
        for (let c = -1; c <= 1; c++) {
          const h = hash(fx + a, fy + b, fz + c);
          const px = fx + a + (h & 1023) / 1024;
          const py = fy + b + ((h >>> 10) & 1023) / 1024;
          const pz = fz + c + ((h >>> 20) & 1023) / 1024;
          const d = (px - x) ** 2 + (py - y) ** 2 + (pz - z) ** 2;
          if (d < d1) {
            d2 = d1;
            d1 = d;
            out[2] = px;
            out[3] = py;
            out[4] = pz;
            out[5] = (Math.imul(h, 2654435761) >>> 0) / 4294967296;
          } else if (d < d2) d2 = d;
        }
      }
    }
    out[0] = Math.sqrt(d1);
    out[1] = Math.sqrt(d2);
  };
}
