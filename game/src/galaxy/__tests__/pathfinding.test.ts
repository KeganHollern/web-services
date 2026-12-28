// @vitest-environment node
//
// `findPath` — deterministic fewest-hop (then shortest-travel-time)
// pathfinding over the lane graph. Covers: direct hop always wins over a
// faster multi-hop shortcut (every extra hop is a dock — and a potential
// unwanted encounter), travel-time tie-break among equal-hop routes, multi-hop
// chain, unreachable / same-system / unknown-target → [], and the
// deterministic tie-break between equal-cost paths.

import { describe, expect, test } from 'vitest';

import type { Hyperlane, Vec2 } from '@core/types';

import { buildSystemAdjacency } from '../adjacency';
import { findPath } from '../pathfinding';

function lane(a: string, b: string): Hyperlane {
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  return { id: `lane-${lo}-${hi}`, endpointASystemId: lo, endpointBSystemId: hi };
}

function positions(entries: Record<string, Vec2>): ReadonlyMap<string, Vec2> {
  return new Map(Object.entries(entries));
}

describe('findPath', () => {
  test('direct adjacent hop returns the single destination', () => {
    const adj = buildSystemAdjacency([lane('A', 'B')]);
    const pos = positions({ A: { x: 0, y: 0 }, B: { x: 100, y: 0 } });
    expect(findPath('A', 'B', adj, pos)).toEqual(['B']);
  });

  test('multi-hop chain returns every hop excluding the start', () => {
    const adj = buildSystemAdjacency([lane('A', 'B'), lane('B', 'C'), lane('C', 'D')]);
    const pos = positions({
      A: { x: 0, y: 0 },
      B: { x: 100, y: 0 },
      C: { x: 200, y: 0 },
      D: { x: 300, y: 0 },
    });
    expect(findPath('A', 'D', adj, pos)).toEqual(['B', 'C', 'D']);
  });

  test('a direct lane always wins, even when a two-hop shortcut is faster', () => {
    // Direct A–B is one hop but a long lane (sqDist 90000). A–C–B is two hops
    // but each leg is short (sqDist 10000 + 40000), so it is FASTER overall —
    // and still must lose: hopping through C docks the fleet there, which can
    // force an encounter the player never chose. Fewest hops dominates.
    const adj = buildSystemAdjacency([lane('A', 'B'), lane('A', 'C'), lane('C', 'B')]);
    const pos = positions({
      A: { x: 0, y: 0 },
      B: { x: 0, y: 300 },
      C: { x: 0, y: 100 },
    });
    expect(findPath('A', 'B', adj, pos)).toEqual(['B']);
  });

  test('among equal-hop routes, the shortest travel time wins', () => {
    // Two 2-hop routes A→D: via B (long detour legs) or via C (short legs).
    // Same hop count → the travel-time tie-break picks C.
    const adj = buildSystemAdjacency([
      lane('A', 'B'),
      lane('B', 'D'),
      lane('A', 'C'),
      lane('C', 'D'),
    ]);
    const pos = positions({
      A: { x: 0, y: 0 },
      B: { x: 0, y: 500 },
      C: { x: 50, y: 100 },
      D: { x: 0, y: 200 },
    });
    expect(findPath('A', 'D', adj, pos)).toEqual(['C', 'D']);
  });

  test('unreachable destination (disconnected component) returns []', () => {
    const adj = buildSystemAdjacency([lane('A', 'B'), lane('C', 'D')]);
    const pos = positions({
      A: { x: 0, y: 0 },
      B: { x: 100, y: 0 },
      C: { x: 500, y: 0 },
      D: { x: 600, y: 0 },
    });
    expect(findPath('A', 'D', adj, pos)).toEqual([]);
  });

  test('same source and destination returns []', () => {
    const adj = buildSystemAdjacency([lane('A', 'B')]);
    const pos = positions({ A: { x: 0, y: 0 }, B: { x: 100, y: 0 } });
    expect(findPath('A', 'A', adj, pos)).toEqual([]);
  });

  test('unknown source or target returns []', () => {
    const adj = buildSystemAdjacency([lane('A', 'B')]);
    const pos = positions({ A: { x: 0, y: 0 }, B: { x: 100, y: 0 } });
    expect(findPath('A', 'ghost', adj, pos)).toEqual([]);
    expect(findPath('ghost', 'B', adj, pos)).toEqual([]);
  });

  test('ties broken deterministically by ascending systemId', () => {
    // Diamond A–{B,C}–D with all-equal edge weights (coincident positions →
    // every leg weighs 1). Both A→B→D and A→C→D cost 2; the lower-id frontier
    // (B) settles first, so D's predecessor is B. Stable across calls.
    const adj = buildSystemAdjacency([
      lane('A', 'B'),
      lane('A', 'C'),
      lane('B', 'D'),
      lane('C', 'D'),
    ]);
    const pos = positions({
      A: { x: 0, y: 0 },
      B: { x: 0, y: 0 },
      C: { x: 0, y: 0 },
      D: { x: 0, y: 0 },
    });
    const first = findPath('A', 'D', adj, pos);
    expect(first).toEqual(['B', 'D']);
    // Determinism: repeated calls produce the identical path.
    expect(findPath('A', 'D', adj, pos)).toEqual(first);
  });
});
