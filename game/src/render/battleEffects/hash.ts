// Scatter for effects. Not the simulation's random streams: drawing must never
// take a number from those.

/** A row of numbers from 0 to 1 that starts at `seed`. */
export function scatter(seed: number): () => number {
  let s = (Math.imul(seed | 0, 0x9e3779b1) ^ 0x5bd1e995) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), s | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}
