// @vitest-environment jsdom
//
// Cross-environment determinism check for the RNG (determinism.md). The
// Node-environment test (`rng.test.ts`) asserts the same fingerprint against
// the same seed; if seedrandom output ever diverges between Node and a
// DOM-equipped runtime — e.g. a future build inadvertently picks up
// `crypto`-backed entropy when `window` is present — these two assertions
// disagree and CI fails on the diverging value.

import { describe, expect, test } from 'vitest';
import { RngStream } from '../rng';
import { KNOWN_SEQUENCE, KNOWN_SEQUENCE_SEED } from './rng.test';

describe('RngStream (jsdom env)', () => {
  test('jsdom is actually the active environment', () => {
    // Sanity guard: if this file accidentally runs under Node, the rest of
    // the cross-env claim is vacuous.
    expect(typeof window).toBe('object');
    expect(typeof document).toBe('object');
  });

  test('seeded sequence matches the Node-env reference', () => {
    const r = new RngStream(KNOWN_SEQUENCE_SEED);
    const out: number[] = [];
    for (let i = 0; i < KNOWN_SEQUENCE.length; i++) {
      out.push(Number(r.next().toFixed(12)));
    }
    expect(out).toEqual(KNOWN_SEQUENCE);
  });

  test('two streams seeded identically emit identical sequences under jsdom', () => {
    const a = new RngStream('seed-x');
    const b = new RngStream('seed-x');
    for (let i = 0; i < 100; i++) {
      expect(a.next()).toBe(b.next());
    }
  });

  test('fork(label) is deterministic under jsdom', () => {
    const fA = new RngStream('parent').fork('child');
    const fB = new RngStream('parent').fork('child');
    for (let i = 0; i < 50; i++) {
      expect(fA.next()).toBe(fB.next());
    }
  });
});
