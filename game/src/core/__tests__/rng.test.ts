import { describe, expect, test } from 'vitest';
import { RngStream } from '../rng';

// A short fingerprint of a stream — six successive draws rounded so a stale
// snapshot is human-readable in a diff. The same fingerprint is asserted by
// `rng.jsdom.test.ts` so any environment-dependent divergence in `seedrandom`
// (DOM globals leaking in, JIT differences, etc.) would be caught.
function fingerprint(rng: RngStream, n = 6): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    out.push(Number(rng.next().toFixed(12)));
  }
  return out;
}

// Shared with the jsdom-environment test. Hard-coded so a regression in
// seedrandom output across envs/versions surfaces as a value diff.
export const KNOWN_SEQUENCE_SEED = 'the-long-armistice::v1';
export const KNOWN_SEQUENCE: number[] = [
  0.036226533953, 0.924219537052, 0.529160416135, 0.103498389957, 0.212287030747, 0.059858166407,
];

describe('RngStream', () => {
  test('two streams seeded identically emit identical sequences', () => {
    const a = new RngStream('seed-x');
    const b = new RngStream('seed-x');
    for (let i = 0; i < 100; i++) {
      expect(a.next()).toBe(b.next());
    }
  });

  test('numeric and string seeds are supported', () => {
    const fromNumber = new RngStream(42);
    const fromString = new RngStream('42');
    // Seeds compare as their stringified form — same fingerprint.
    expect(fingerprint(fromNumber)).toEqual(fingerprint(fromString));
  });

  test('different seeds emit different sequences', () => {
    const a = fingerprint(new RngStream('seed-a'));
    const b = fingerprint(new RngStream('seed-b'));
    expect(a).not.toEqual(b);
  });

  test('next() values land in [0, 1)', () => {
    const r = new RngStream('range');
    for (let i = 0; i < 200; i++) {
      const v = r.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
    }
  });

  test('int(min, max) is inclusive on both ends and stays within bounds', () => {
    const r = new RngStream('int-range');
    const seen = new Set<number>();
    for (let i = 0; i < 2000; i++) {
      const v = r.int(3, 7);
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(3);
      expect(v).toBeLessThanOrEqual(7);
      seen.add(v);
    }
    // 2000 draws over a 5-value range should visit every endpoint.
    expect(seen).toEqual(new Set([3, 4, 5, 6, 7]));
  });

  test('int(n, n) is the constant n', () => {
    const r = new RngStream('int-degenerate');
    for (let i = 0; i < 50; i++) {
      expect(r.int(5, 5)).toBe(5);
    }
  });

  test('int rejects non-integer or inverted bounds', () => {
    const r = new RngStream('int-invalid');
    expect(() => r.int(1.5, 3)).toThrow(/integers/);
    expect(() => r.int(0, 2.7)).toThrow(/integers/);
    expect(() => r.int(10, 5)).toThrow(/>= min/);
  });

  test('pick returns a member of the array', () => {
    const r = new RngStream('pick');
    const arr = ['a', 'b', 'c', 'd'] as const;
    const seen = new Set<(typeof arr)[number]>();
    for (let i = 0; i < 500; i++) {
      const v = r.pick(arr);
      expect(arr).toContain(v);
      seen.add(v);
    }
    expect(seen).toEqual(new Set(arr));
  });

  test('pick on empty array throws', () => {
    const r = new RngStream('pick-empty');
    expect(() => r.pick([])).toThrow(/empty/);
  });

  test('fork is deterministic given parent state and label', () => {
    const parentA = new RngStream('parent');
    const parentB = new RngStream('parent');
    const childA = parentA.fork('encounter:1');
    const childB = parentB.fork('encounter:1');
    expect(fingerprint(childA, 20)).toEqual(fingerprint(childB, 20));
  });

  test('fork with different labels produces different streams', () => {
    const parent = new RngStream('parent');
    const childA = parent.fork('encounter:1');
    const childB = parent.fork('encounter:2');
    expect(fingerprint(childA)).not.toEqual(fingerprint(childB));
  });

  test('fork does not advance the parent stream', () => {
    // Snapshot the parent's would-be sequence, then re-create a parallel
    // parent and call fork between draws — the parent's draws must match.
    const reference = fingerprint(new RngStream('parent'), 10);

    const parent = new RngStream('parent');
    const observed: number[] = [];
    for (let i = 0; i < 10; i++) {
      // Forking between draws would corrupt the parent if `fork` consumed
      // state. The independence claim is what makes per-encounter RNG safe.
      parent.fork(`probe:${i}`);
      observed.push(Number(parent.next().toFixed(12)));
    }
    expect(observed).toEqual(reference);
  });

  test('child fork is independent of parent draws after the fork point', () => {
    // Two parents at the same state: one forks then keeps drawing from the
    // parent, the other forks but ignores the parent. The child sequences
    // must match because the parent's later draws cannot influence the child.
    const parent1 = new RngStream('parent');
    const child1 = parent1.fork('child');
    parent1.next();
    parent1.next();

    const parent2 = new RngStream('parent');
    const child2 = parent2.fork('child');

    expect(fingerprint(child1, 20)).toEqual(fingerprint(child2, 20));
  });

  test('fork can be nested arbitrarily and stays deterministic', () => {
    const a = new RngStream('root').fork('a').fork('b').fork('c');
    const b = new RngStream('root').fork('a').fork('b').fork('c');
    expect(fingerprint(a, 10)).toEqual(fingerprint(b, 10));
  });

  test('seeded sequence matches a hard-coded reference (env independence)', () => {
    // This same assertion runs in `rng.jsdom.test.ts` under jsdom — both
    // envs must produce the same numbers, satisfying the determinism
    // contract across Node and browser.
    const r = new RngStream(KNOWN_SEQUENCE_SEED);
    expect(fingerprint(r, KNOWN_SEQUENCE.length)).toEqual(KNOWN_SEQUENCE);
  });
});
