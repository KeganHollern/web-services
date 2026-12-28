// Deterministic xoshiro128** PRNG & FNV-1a rolling state hash for lockstep multiplayer readiness

export type RngTuple = [number, number, number, number];

export function createSeedState(seed = 20241106): RngTuple {
  let s = seed >>> 0;
  const splitmix32 = () => {
    s = (s + 0x9e3779b9) >>> 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
  return [splitmix32() || 1, splitmix32() || 2, splitmix32() || 3, splitmix32() || 4];
}

function rotl(x: number, k: number): number {
  return ((x << k) | (x >>> (32 - k))) >>> 0;
}

/** Mutates rng tuple in place and returns deterministic float in [0, 1). */
export function nextRandom(rng: RngTuple): number {
  const result = Math.imul(rotl(Math.imul(rng[1], 5) >>> 0, 7), 9) >>> 0;
  const t = (rng[1] << 9) >>> 0;

  rng[2] = (rng[2] ^ rng[0]) >>> 0;
  rng[3] = (rng[3] ^ rng[1]) >>> 0;
  rng[1] = (rng[1] ^ rng[2]) >>> 0;
  rng[0] = (rng[0] ^ rng[3]) >>> 0;
  rng[2] = (rng[2] ^ t) >>> 0;
  rng[3] = rotl(rng[3], 11);

  return result / 4294967296;
}

export function nextRange(rng: RngTuple, min: number, max: number): number {
  return min + nextRandom(rng) * (max - min);
}

export function computeStateHash(tick: number, defcon: number, gei: number, rng: RngTuple, unitCount: number): number {
  let h = 0x811c9dc5;
  const mix = (v: number) => {
    h ^= v & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= (v >>> 8) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= (v >>> 16) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
    h ^= (v >>> 24) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  };
  mix(tick);
  mix(defcon);
  mix(Math.round(gei * 100));
  mix(rng[0]);
  mix(rng[1]);
  mix(unitCount);
  return h >>> 0;
}
