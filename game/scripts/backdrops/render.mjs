// Turns the maps of a planet into the picture: sunlight, air, clouds, stars.

import { makeNoise, makeRandom, clamp01, smooth } from './noise.mjs';
import { EDGE, linear } from './sphere.mjs';

export const WIDTH = 2752;
export const HEIGHT = 1504;

const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toScreen = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/** '#rrggbb' as three light values from 0 to 1. */
export function light(hex) {
  const v = parseInt(hex.slice(1), 16);
  return [toLinear((v >> 16) / 255), toLinear(((v >> 8) & 255) / 255), toLinear((v & 255) / 255)];
}

/** A range of colors: `stops` are pairs of a value and a color. Writes into `out`. */
export function ramp(stops) {
  const at = stops.map((s) => s[0]);
  const colors = stops.map((s) => light(s[1]));
  return (t, out) => {
    let i = 0;
    while (i < at.length - 2 && t > at[i + 1]) i++;
    const f = clamp01((t - at[i]) / (at[i + 1] - at[i]));
    for (let c = 0; c < 3; c++) out[c] = colors[i][c] + (colors[i + 1][c] - colors[i][c]) * f;
  };
}

/** Blends `color` into `out`. */
export function tint(out, color, t) {
  for (let c = 0; c < 3; c++) out[c] += (color[c] - out[c]) * t;
}

export function direction(x, y, z) {
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

/**
 * Paints the planet over `picture` (linear RGB).
 *
 * view: { cx, cy, radius } in pixels. sun: { from, color, soft }.
 * planet: color [r, g, b] fields, slopes, shade, gloss, glow [r, g, b], glowByDay, clouds, air, flat.
 */
export function paintPlanet(picture, sphere, view, sun, planet) {
  const { cx, cy, radius } = view;
  const { n } = sphere;
  const half = n / 2;
  const [lx, ly, lz] = sun.from;
  const { color, slopes, shade, gloss, glow, clouds, air } = planet;
  const flat = planet.flat ?? 0;
  const bump = planet.bump ?? 1;
  const night = planet.night ?? [0.0012, 0.0015, 0.0021];
  const soft = sun.soft ?? 0.03;
  const SUB = 3;
  const margin = Math.ceil(radius * (1 + (air ? air.height * 9 : 0.01))) + 2;
  const x0 = Math.max(0, Math.floor(cx - margin));
  const x1 = Math.min(WIDTH - 1, Math.ceil(cx + margin));
  const y0 = Math.max(0, Math.floor(cy - margin));
  const y1 = Math.min(HEIGHT - 1, Math.ceil(cy + margin));
  const trans = [1, 1, 1];
  const skyColor = air ? air.color : trans;

  for (let py = y0; py <= y1; py++) {
    for (let px = x0; px <= x1; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let covered = 0;
      for (let s = 0; s < SUB * SUB; s++) {
        const x = (px + ((s % SUB) + 0.5) / SUB - cx) / radius;
        const y = (py + (((s / SUB) | 0) + 0.5) / SUB - cy) / radius;
        const q = x * x + y * y;
        if (q >= 1) {
          if (!air) continue;
          // Air seen edge-on beyond the rim.
          const d = Math.sqrt(q);
          const thick = Math.exp(-(d - 1) / air.height);
          const lit = smooth(-0.32, 0.45, (x * lx + y * ly) / d);
          const v = thick * lit * air.rim;
          r += v * air.color[0];
          g += v * air.color[1];
          b += v * air.color[2];
          continue;
        }
        covered++;
        const z = Math.sqrt(1 - q);
        const f = 1 / ((1 + z) * EDGE);
        const u = (x * f + 1) * half - 0.5;
        const v = (y * f + 1) * half - 0.5;
        const up = x * lx + y * ly + z * lz;

        // Light left after its way through the air: warm and weak near the day's edge.
        const day = smooth(-soft, soft * 3, up);
        if (air) {
          const path = 1 / (Math.max(up, 0) + 0.09);
          for (let c = 0; c < 3; c++) trans[c] = Math.exp(-air.sunset[c] * path);
        }

        let nx = x;
        let ny = y;
        let nz = z;
        let direct = up;
        if (slopes) {
          nx -= bump * linear(slopes.gx, n, u, v);
          ny -= bump * linear(slopes.gy, n, u, v);
          nz -= bump * linear(slopes.gz, n, u, v);
          const l = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
          nx *= l;
          ny *= l;
          nz *= l;
          direct = nx * lx + ny * ly + nz * lz;
        }
        if (direct < 0) direct = 0;
        // Dust throws light back: rock without air stays bright toward its rim.
        if (flat > 0)
          direct =
            direct * (1 - flat) +
            flat * ((direct / (direct + z * 0.8 + 0.05)) * 0.95) * smooth(0, 0.1, up);
        direct *= day;
        if (shade) direct *= linear(shade, n, u, v);

        let cr = linear(color[0], n, u, v);
        let cg = linear(color[1], n, u, v);
        let cb = linear(color[2], n, u, v);
        const sky = air ? air.fill * day * Math.max(0.05, up) : 0;

        let cloud = 0;
        let lightOnGround = direct;
        if (clouds) {
          cloud = linear(clouds.map, n, u, v);
          // The clouds' shadow falls away from the sun.
          const hx = x + (lx - up * x) * clouds.high;
          const hy = y + (ly - up * y) * clouds.high;
          const hz = z + (lz - up * z) * clouds.high;
          const hf = 1 / ((1 + hz) * EDGE);
          const over = linear(
            clouds.map,
            n,
            (hx * hf + 1) * half - 0.5,
            (hy * hf + 1) * half - 0.5,
          );
          lightOnGround *= 1 - over * clouds.shadow;
        }
        cr *= lightOnGround * trans[0] + sky * skyColor[0] + night[0];
        cg *= lightOnGround * trans[1] + sky * skyColor[1] + night[1];
        cb *= lightOnGround * trans[2] + sky * skyColor[2] + night[2];

        if (gloss) {
          const w = linear(gloss, n, u, v);
          if (w > 0.01) {
            // The sun mirrored in water, spread by waves.
            const hz2 = lz + 1;
            const hl = 1 / Math.sqrt(lx * lx + ly * ly + hz2 * hz2);
            const h = Math.max(0, (nx * lx + ny * ly + nz * hz2) * hl);
            const spot =
              planet.glint * h ** planet.glintSize +
              planet.glint * 0.25 * h ** (planet.glintSize / 5);
            const m = spot * w * day * (1 - cloud * 0.8);
            cr += m * trans[0];
            cg += m * trans[1] * 0.97;
            cb += m * trans[2] * 0.9;
          }
        }
        if (glow) {
          const cover = 1 - cloud * 0.75;
          const dark = planet.glowByDay ? 1 : 1 - smooth(-0.1, 0.1, up);
          cr += linear(glow[0], n, u, v) * dark * cover;
          cg += linear(glow[1], n, u, v) * dark * cover;
          cb += linear(glow[2], n, u, v) * dark * cover;
        }
        if (clouds && cloud > 0.002) {
          const tone = 0.6 + 0.4 * cloud;
          cloud = Math.min(1, cloud * 1.35);
          let tilt = up;
          if (clouds.slopes) {
            tilt -=
              clouds.bump *
              (linear(clouds.slopes.gx, n, u, v) * lx +
                linear(clouds.slopes.gy, n, u, v) * ly +
                linear(clouds.slopes.gz, n, u, v) * lz);
          }
          const w = Math.max(0, tilt * 0.8 + up * 0.2) * smooth(-soft * 1.5, soft * 4, up);
          cr += (clouds.color[0] * tone * (w * trans[0] + sky * 0.6) - cr) * cloud;
          cg += (clouds.color[1] * tone * (w * trans[1] + sky * 0.6) - cg) * cloud;
          cb += (clouds.color[2] * tone * (w * trans[2] + sky * 0.6) - cb) * cloud;
        }
        if (air) {
          // More air toward the rim, where the line of sight is longer.
          const depth = air.density / (z + 0.06 + air.height * 4);
          const veil = 1 - Math.exp(-depth);
          const lit = smooth(-0.18, 0.55, up) * (0.35 + 0.65 * Math.max(0, up));
          cr += (air.color[0] * lit * trans[0] - cr) * veil;
          cg += (air.color[1] * lit * trans[1] - cg) * veil;
          cb += (air.color[2] * lit * trans[2] - cb) * veil;
          const edge =
            Math.exp(-(1 - Math.sqrt(q)) / (air.height * 1.3)) * smooth(-0.32, 0.45, up) * air.rim;
          cr += air.color[0] * edge;
          cg += air.color[1] * edge;
          cb += air.color[2] * edge;
        }
        r += cr * sun.color[0];
        g += cg * sun.color[1];
        b += cb * sun.color[2];
      }
      const k = SUB * SUB;
      const o = (py * WIDTH + px) * 3;
      const keep = 1 - covered / k;
      picture[o] = picture[o] * keep + r / k;
      picture[o + 1] = picture[o + 1] * keep + g / k;
      picture[o + 2] = picture[o + 2] * keep + b / k;
    }
  }
}

/** An empty sky for a planet at `view`: one dark color, so nothing can show steps, with pinpoint stars. */
export function paintSky(
  seed,
  view,
  { base = '#030408', stars = 1500, bright = 6, warm = 0.12, cool = 0.25 } = {},
) {
  const picture = new Float32Array(WIDTH * HEIGHT * 3);
  const sky = light(base);
  for (let i = 0; i < picture.length; i++) picture[i] = sky[i % 3];
  const random = makeRandom(`stars-${seed}`);
  const crowd = makeNoise(`crowd-${seed}`);
  const total = (stars * WIDTH * HEIGHT) / 1e6;
  const dab = (x, y, sigma, peak, color, reach) => {
    for (let j = Math.max(0, Math.floor(y - reach)); j <= Math.min(HEIGHT - 1, y + reach); j++) {
      for (let k = Math.max(0, Math.floor(x - reach)); k <= Math.min(WIDTH - 1, x + reach); k++) {
        const d2 = (k + 0.5 - x) ** 2 + (j + 0.5 - y) ** 2;
        const v = peak * Math.exp(-d2 / (2 * sigma * sigma));
        const o = (j * WIDTH + k) * 3;
        for (let c = 0; c < 3; c++) picture[o + c] += v * color[c];
      }
    }
  };
  const tone = () => {
    const t = random();
    if (t < warm) return [1, 0.8 + random() * 0.12, 0.58 + random() * 0.2];
    if (t < warm + cool) return [0.7 + random() * 0.15, 0.83 + random() * 0.08, 1];
    return [1, 0.98, 0.95 + random() * 0.05];
  };
  for (let s = 0; s < total; ) {
    const x = random() * WIDTH;
    const y = random() * HEIGHT;
    // A little crowded here, a little empty there.
    if (random() > 0.62 + 0.5 * crowd(x / 520, y / 520, 1.5) + 0.25 * crowd(x / 170, y / 170, 7.5))
      continue;
    s++;
    const level = 0.16 + 0.84 * random() ** 1.5;
    dab(x, y, 0.42 + 0.14 * random() * level, toLinear(level) * 1.5, tone(), 3);
  }
  for (let s = 0; s < bright; s++) {
    const x = random() * WIDTH;
    const y = random() * HEIGHT;
    const size = 0.5 + random() ** 2;
    const color = tone();
    // Not at the planet's edge, which would cut its glow in half.
    const away = Math.hypot(x - view.cx, y - view.cy) - view.radius;
    if (away < 24) continue;
    dab(x, y, 0.75 + 0.45 * size, 1.6, color, 8);
    dab(x, y, 2.5 + 2 * size, 0.012 + 0.02 * size, color, 20);
  }
  return picture;
}

/** Linear light to screen values, with a soft shoulder for the brightest parts. */
export function develop(picture, { exposure = 1 } = {}) {
  const out = Buffer.alloc(picture.length);
  for (let i = 0; i < picture.length; i++) {
    const v = picture[i] * exposure;
    const s = v < 0.6 ? v : 0.6 + 0.4 * (1 - Math.exp(-(v - 0.6) / 0.4));
    out[i] = Math.max(0, Math.min(255, Math.round(toScreen(s) * 255)));
  }
  return out;
}
