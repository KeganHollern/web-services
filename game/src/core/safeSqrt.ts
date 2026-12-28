// safeSqrt — lookup-table wrapper for the capture mechanic's sqrt curve
// (galaxy.md, Speed).
//
// The per-tick capture rule reads `safeSqrt(capturePower)` where
// `capturePower` is a non-negative integer (the sum of per-class capture
// weights over the ships present) that is clamped at `capturePowerClamp`
// before the curve applies — so only `capturePowerClamp + 1` distinct outputs
// are ever needed. Integer-only weights keep this exact.
//
// `Math.sqrt` is in fact IEEE-754-specified (correctly rounded), and the
// cross-browser harness (`tests/determinism/`) already verifies it byte-equal
// on Chromium / Firefox over the inputs the sim feeds it. Even so, a
// precomputed table is used: it removes any future ambiguity from the capture
// hot path, makes the input domain explicit in code, and keeps the per-tick
// step a pure array index.
//
// The `Math.sqrt` calls below run exactly once at module load — never on the
// per-tick path — and produce values bit-identical to a runtime `Math.sqrt`
// call against the same input. Determinism is preserved.
//
// Domain:
//   - safeSqrt(n)         for integer n in [1, capturePowerClamp]
//                         → precomputed Math.sqrt(n)
//   - safeSqrt(0)         → 0 (no ships present)
//   - safeSqrt(n > clamp) → safeSqrt(capturePowerClamp) (clamped)
//   - safeSqrt(n < 0)     → 0 (defensive — capture power is an unsigned sum)
//   - non-integer n       → floored before lookup

import { capturePowerClamp } from './balance';

const SQRT_TABLE: readonly number[] = (() => {
  const table = new Array<number>(capturePowerClamp + 1);
  table[0] = 0;
  for (let n = 1; n <= capturePowerClamp; n++) {
    table[n] = Math.sqrt(n);
  }
  return table;
})();

export function safeSqrt(n: number): number {
  if (n <= 0) return 0;
  if (n >= capturePowerClamp) return SQRT_TABLE[capturePowerClamp]!;
  return SQRT_TABLE[Math.floor(n)]!;
}
