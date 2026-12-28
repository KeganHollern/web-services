// Procedural equirectangular biome textures for the galaxy-view planet
// spheres. Each named system (`content/map`) carries a biome;
// this module paints a deterministic albedo map for that biome onto a 2:1
// texture which is wrapped around the planet's `SphereGeometry` as `material.map`.
//
// Why procedural (not image-gen art): a sphere map must tile seamlessly across
// the longitude seam (u = 0 ≡ u = 1). An image-generation model can't reliably
// produce a wrap-safe equirectangular image; deterministic noise can.
// The noise here is periodic in the longitude (x) axis by construction, so the
// seam is invisible. Latitude (y) does not wrap — the poles pinch, an inherent
// equirectangular limitation that reads fine on a small galaxy-view sphere.
//
// Determinism: every draw is seeded from the system id via `RngStream`, so the
// same system paints the same texture on every reload / peer. This is render
// state only — it never feeds the sim, so it contributes nothing to the
// determinism canary (mirrors `render/battleBackground.ts`).
//
// Typed-array maps require no canvas, so surface generation is also testable
// headlessly. Albedo/emission use sRGB; relief and roughness remain linear.

import {
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  RepeatWrapping,
  SRGBColorSpace,
} from 'three';

import { RngStream } from '@core/rng';

export type BiomeId =
  | 'desert'
  | 'ice'
  | 'ocean'
  | 'forest'
  | 'gas-giant'
  | 'city'
  | 'lava'
  | 'barren'
  | 'swamp';

// 2:1 equirectangular maps. 256px keeps the whole galaxy's multi-map texture
// memory modest while retaining detail at the closest supported map zoom.
const TEX_WIDTH = 256;
const TEX_HEIGHT = 128;

// Solid albedo per biome — the material's base color when the canvas texture is
// unavailable (headless), and the `color` the texture multiplies against
// (white) when present. Picked to read as the biome even with no detail.
export const BIOME_BASE_COLOR: Record<BiomeId, number> = {
  desert: 0xc9a464,
  ice: 0xcfe2f2,
  ocean: 0x1d6a8a,
  forest: 0x3f7a3a,
  'gas-giant': 0xc89a5e,
  city: 0x2e3a4e,
  lava: 0x2a1410,
  barren: 0x6f6f74,
  swamp: 0x4a5230,
};

type RGB = readonly [number, number, number];

function hexRgb(hex: number): RGB {
  return [(hex >> 16) & 0xff, (hex >> 8) & 0xff, hex & 0xff];
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smooth(t: number): number {
  return t * t * (3 - 2 * t);
}

// ----- Seamless value-noise -------------------------------------------------
// A value-noise sampler that is periodic in x (longitude) so the equirect seam
// is invisible: the lattice has `cols` columns spanning 0..2π and wraps with a
// modulo, while `rows` rows span pole→pole and clamp at the edges.
type NoiseFn = (u: number, v: number) => number;

function makeNoise(rng: RngStream, cols: number, rows: number): NoiseFn {
  const grid: number[][] = [];
  for (let r = 0; r <= rows; r++) {
    const row: number[] = [];
    for (let c = 0; c < cols; c++) row.push(rng.next());
    grid.push(row);
  }
  return (u, v) => {
    const fx = u * cols;
    const x0 = ((Math.floor(fx) % cols) + cols) % cols;
    const x1 = (x0 + 1) % cols;
    const tx = smooth(fx - Math.floor(fx));
    const fy = v * rows;
    let y0 = Math.floor(fy);
    if (y0 < 0) y0 = 0;
    if (y0 > rows) y0 = rows;
    const y1 = Math.min(rows, y0 + 1);
    const ty = smooth(fy - y0);
    const top = lerp(grid[y0]![x0]!, grid[y0]![x1]!, tx);
    const bot = lerp(grid[y1]![x0]!, grid[y1]![x1]!, tx);
    return lerp(top, bot, ty);
  };
}

// Fractal sum of `octaves` periodic-noise layers (each double the frequency,
// half the amplitude). Output normalised to [0, 1].
function makeFbm(rng: RngStream, octaves: number, baseCols: number, baseRows: number): NoiseFn {
  const layers: { readonly n: NoiseFn; readonly amp: number }[] = [];
  let cols = baseCols;
  let rows = baseRows;
  let amp = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    layers.push({ n: makeNoise(rng, cols, rows), amp });
    norm += amp;
    cols *= 2;
    rows *= 2;
    amp *= 0.5;
  }
  return (u, v) => {
    let s = 0;
    for (const l of layers) s += l.n(u, v) * l.amp;
    return s / norm;
  };
}

// Per-pixel deterministic hash (for sparse features — city lights, craters).
function pixelHash(x: number, y: number, salt: number): number {
  let h = (2166136261 ^ salt) >>> 0;
  h = Math.imul(h ^ x, 16777619) >>> 0;
  h = Math.imul(h ^ y, 16777619) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

function saltFromSeed(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Build the equirectangular albedo texture for a biome, seeded by `seed`
 * (the system id). Available in both browser and headless environments.
 */
export type BiomeMaps = {
  albedo: DataTexture;
  /** Red = surface relief, green = roughness. Both maps stay in linear space. */
  surface: DataTexture;
  emission: DataTexture | null;
  clouds: DataTexture | null;
};

function makeTexture(data: Uint8Array, color = false): DataTexture {
  const texture = new DataTexture(data, TEX_WIDTH, TEX_HEIGHT);
  if (color) texture.colorSpace = SRGBColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.magFilter = LinearFilter;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.flipY = true;
  texture.needsUpdate = true;
  return texture;
}

/** Build physically distinct surface maps in one noise pass, including headless. */
export function createBiomeMaps(biome: BiomeId, seed: string): BiomeMaps {
  const rng = new RngStream(`biome::${biome}::${seed}`);
  const salt = saltFromSeed(`${biome}:${seed}`);
  const fbm = makeFbm(rng, 4, 6, 3);
  // Independent higher-frequency field for cracks / coastlines.
  const detail = makeFbm(rng, 3, 12, 6);

  const data = new Uint8Array(TEX_WIDTH * TEX_HEIGHT * 4);
  const surface = new Uint8Array(data.length);
  const emission = biome === 'city' || biome === 'lava' ? new Uint8Array(data.length) : null;
  const clouds = ['forest', 'ocean', 'swamp'].includes(biome) ? new Uint8Array(data.length) : null;
  const paint = pickPainter(biome);

  for (let y = 0; y < TEX_HEIGHT; y++) {
    const v = y / (TEX_HEIGHT - 1);
    for (let x = 0; x < TEX_WIDTH; x++) {
      const u = x / TEX_WIDTH; // x periodicity: width (not width-1) so seam wraps
      // Fade longitude detail at the poles: all longitudes meet at one point.
      const poleBlend = smooth(clamp01(Math.sin(v * Math.PI) * 5));
      const n = lerp(fbm(0, v), fbm(u, v), poleBlend);
      const d = lerp(detail(0, v), detail(u, v), poleBlend);
      const lat = Math.abs(v - 0.5) * 2; // 0 equator → 1 poles
      const [r, g, b] = paint(n, d, lat, x, y, salt);
      const i = (y * TEX_WIDTH + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
      const water = biome === 'ocean' ? n < 0.66 : biome === 'forest' && n < 0.48;
      surface[i] = water || biome === 'gas-giant' ? 110 : clamp01(n * 0.7 + d * 0.3) * 255;
      surface[i + 1] = water ? 65 : biome === 'ice' ? 125 : 225;
      surface[i + 2] = 0;
      surface[i + 3] = 255;
      if (emission) {
        // Only lit windows and molten rock glow; the whole surface must not.
        const strength = biome === 'city' ? clamp01((r - 70) / 180) : clamp01((r - 65) / 190);
        emission[i] = r * strength;
        emission[i + 1] = g * strength;
        emission[i + 2] = b * strength;
        emission[i + 3] = 255;
      }
      if (clouds) {
        const coverage = smooth(clamp01((detail(u + 0.18 + n * 0.15, v) - 0.49) * 5));
        clouds[i] = 235;
        clouds[i + 1] = 243;
        clouds[i + 2] = 255;
        clouds[i + 3] = coverage * 145 * poleBlend;
      }
    }
  }
  return {
    albedo: makeTexture(data, true),
    surface: makeTexture(surface),
    emission: emission ? makeTexture(emission, true) : null,
    clouds: clouds ? makeTexture(clouds, true) : null,
  };
}

export function createBiomeTexture(biome: BiomeId, seed: string): DataTexture {
  const maps = createBiomeMaps(biome, seed);
  maps.surface.dispose();
  maps.emission?.dispose();
  maps.clouds?.dispose();
  return maps.albedo;
}

type Painter = (n: number, d: number, lat: number, x: number, y: number, salt: number) => RGB;

function pickPainter(biome: BiomeId): Painter {
  switch (biome) {
    case 'desert':
      return paintDesert;
    case 'ice':
      return paintIce;
    case 'ocean':
      return paintOcean;
    case 'forest':
      return paintForest;
    case 'gas-giant':
      return paintGasGiant;
    case 'city':
      return paintCity;
    case 'lava':
      return paintLava;
    case 'swamp':
      return paintSwamp;
    case 'barren':
      return paintBarren;
    default:
      return paintBarren;
  }
}

const DESERT_DARK = hexRgb(0x9c6b34);
const DESERT_LIGHT = hexRgb(0xe0c184);
function paintDesert(n: number): RGB {
  // Soft dune banding from the fbm value.
  return mix(DESERT_DARK, DESERT_LIGHT, smooth(n));
}

const ICE_BLUE = hexRgb(0x8fb4d6);
const ICE_WHITE = hexRgb(0xf2f8ff);
function paintIce(n: number, _d: number, lat: number): RGB {
  // Whiter toward the poles; cracked blue in the lowlands.
  const base = mix(ICE_BLUE, ICE_WHITE, smooth(clamp01(n * 0.7 + lat * 0.5)));
  return base;
}

const OCEAN_DEEP = hexRgb(0x0a3a5a);
const OCEAN_SHALLOW = hexRgb(0x2a8aa8);
const OCEAN_LAND = hexRgb(0x6e7a4a);
function paintOcean(n: number, d: number): RGB {
  if (n > 0.66) {
    // Sparse island specks.
    return mix(OCEAN_SHALLOW, OCEAN_LAND, clamp01((n - 0.66) * 4));
  }
  return mix(OCEAN_DEEP, OCEAN_SHALLOW, smooth(clamp01(n / 0.66 + d * 0.1)));
}

const FOREST_WATER = hexRgb(0x16435f);
const FOREST_COAST = hexRgb(0x6f8a4a);
const FOREST_LAND = hexRgb(0x356e30);
const FOREST_HIGH = hexRgb(0x8aa05a);
function paintForest(n: number, _d: number, lat: number): RGB {
  if (lat > 0.85 + n * 0.1) return mix(ICE_BLUE, ICE_WHITE, lat);
  if (n < 0.45) return mix(OCEAN_DEEP, FOREST_WATER, smooth(clamp01(n / 0.45)));
  if (n < 0.48) return mix(FOREST_WATER, FOREST_COAST, smooth((n - 0.45) / 0.03));
  if (n < 0.51) return FOREST_COAST;
  return mix(FOREST_LAND, FOREST_HIGH, smooth(clamp01((n - 0.56) / 0.44)));
}

const GAS_BANDS: readonly RGB[] = [
  hexRgb(0xe8d3a0),
  hexRgb(0xc89a5e),
  hexRgb(0x9c6e3a),
  hexRgb(0xd8b878),
  hexRgb(0x6e4a22),
];
function paintGasGiant(n: number, d: number, _lat: number, _x: number, y: number): RGB {
  // Horizontal bands by latitude, warped slightly by the noise so they wave.
  const warp = (n - 0.5) * 0.06;
  const t = clamp01(y / (TEX_HEIGHT - 1) + warp);
  const band = t * (GAS_BANDS.length - 1);
  const i = Math.min(GAS_BANDS.length - 2, Math.floor(band));
  const base = mix(GAS_BANDS[i]!, GAS_BANDS[i + 1]!, smooth(band - i));
  const fineBands = (Math.sin((t + (d - 0.5) * 0.018) * Math.PI * 36) + 1) * 0.5;
  return mix(base, GAS_BANDS[1]!, fineBands * 0.28);
}

const CITY_DARK = hexRgb(0x1c2533);
const CITY_PLATE = hexRgb(0x394a60);
const CITY_LIGHT = hexRgb(0xffd98a);
function paintCity(n: number, d: number, _lat: number, x: number, y: number, salt: number): RGB {
  const base = mix(CITY_DARK, CITY_PLATE, smooth(n));
  // City lights: sparse warm pixels, denser on the night-equator plates.
  const h = pixelHash(x, y, salt);
  // Broken, offset avenues form inhabited districts rather than drawing a
  // latitude/longitude cage around the entire planet.
  const boulevard =
    (x + Math.floor(y / 13) * 3) % 19 === 0 || (y + Math.floor(x / 17) * 2) % 17 === 0;
  if (n > 0.49 && d > 0.44 && (boulevard || h > 0.85)) {
    return mix(base, CITY_LIGHT, boulevard ? 0.6 : clamp01((h - 0.85) * 7));
  }
  return base;
}

const LAVA_CRUST = hexRgb(0x2a1410);
const LAVA_ROCK = hexRgb(0x140a08);
const LAVA_GLOW = hexRgb(0xff7a20);
const LAVA_HOT = hexRgb(0xffd24a);
function paintLava(n: number, d: number): RGB {
  const crust = mix(LAVA_ROCK, LAVA_CRUST, smooth(n));
  // Fissures where the high-frequency field crosses a thin threshold.
  const fissure = 1 - Math.min(1, Math.abs(d - 0.5) * 32);
  if (fissure <= 0) return crust;
  const glow = mix(LAVA_GLOW, LAVA_HOT, clamp01(fissure));
  return mix(crust, glow, clamp01(fissure));
}

const SWAMP_DARK = hexRgb(0x2f3a1c);
const SWAMP_MUD = hexRgb(0x5c5230);
const SWAMP_MOSS = hexRgb(0x46582e);
function paintSwamp(n: number, d: number): RGB {
  const base = mix(SWAMP_DARK, SWAMP_MUD, smooth(n));
  return mix(base, SWAMP_MOSS, clamp01(d * 0.5));
}

const BARREN_LOW = hexRgb(0x4f4f54);
const BARREN_HIGH = hexRgb(0x8c8c92);
const BARREN_CRATER = hexRgb(0x33333a);
function paintBarren(n: number, _d: number, _lat: number, x: number, y: number, salt: number): RGB {
  const base = mix(BARREN_LOW, BARREN_HIGH, smooth(n));
  // Circular depressions with raised rims; each cell has one seeded impact
  // contained within it, keeping generation cheap and the longitude seamless.
  const cell = 16;
  const cx = Math.floor(x / cell);
  const cy = Math.floor(y / cell);
  const h = pixelHash(cx, cy, salt);
  if (h < 0.25 || _lat > 0.86) return base;
  const radius = 2.5 + h * 3.5;
  const centerX = 8 + (pixelHash(cx, cy, salt + 1) - 0.5) * 2;
  const centerY = 8 + (pixelHash(cx, cy, salt + 2) - 0.5) * 2;
  const distance = Math.hypot((x % cell) - centerX, (y % cell) - centerY);
  const rim = clamp01(1 - Math.abs(distance - radius) / 1.2);
  if (distance < radius) return mix(base, BARREN_CRATER, (1 - distance / radius) * 0.8);
  return mix(base, BARREN_HIGH, rim * 0.8);
}
