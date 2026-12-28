// safeSqrt lookup table. The capture curve has to read sqrt through a
// wrapped helper instead of calling Math.sqrt on the per-tick path.
// These tests pin the contract:
//   - integer inputs in [1, capturePowerClamp] return Math.sqrt(n).
//   - safeSqrt(0) returns 0 (no ships present).
//   - inputs above the clamp return safeSqrt(capturePowerClamp).

import { describe, expect, test } from 'vitest';

import { capturePowerClamp } from '../balance';
import { safeSqrt } from '../safeSqrt';

describe('core/safeSqrt', () => {
  test('matches Math.sqrt for every integer in [1, capturePowerClamp]', () => {
    for (let n = 1; n <= capturePowerClamp; n++) {
      // Bit-identical: the table was built by the same Math.sqrt at module
      // load. The comparison is exact equality in practice — `toBeCloseTo(_,
      // 15)` would also pass.
      expect(safeSqrt(n)).toBe(Math.sqrt(n));
    }
  });

  test('safeSqrt(0) returns 0', () => {
    expect(safeSqrt(0)).toBe(0);
  });

  test('clamps inputs above capturePowerClamp to safeSqrt(capturePowerClamp)', () => {
    const max = safeSqrt(capturePowerClamp);
    expect(safeSqrt(capturePowerClamp + 1)).toBe(max);
    expect(safeSqrt(capturePowerClamp + 100)).toBe(max);
    expect(safeSqrt(1_000_000)).toBe(max);
  });

  test('negative inputs return 0 (defensive — capture inputs are unsigned counts)', () => {
    expect(safeSqrt(-1)).toBe(0);
    expect(safeSqrt(-capturePowerClamp)).toBe(0);
  });

  test('non-integer inputs in range are floored before lookup', () => {
    expect(safeSqrt(4.0)).toBe(safeSqrt(4));
    expect(safeSqrt(4.9)).toBe(safeSqrt(4));
    expect(safeSqrt(capturePowerClamp - 0.0001)).toBe(safeSqrt(capturePowerClamp - 1));
  });
});
