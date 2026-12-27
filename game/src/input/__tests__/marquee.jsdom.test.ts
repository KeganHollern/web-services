// @vitest-environment jsdom
//
// Marquee gesture coverage (galaxy-commands.md, Mouse).
//
// Pinned behaviors:
//   - LMB-drag past 4 px on empty space → marquee selects fleets whose
//     icon CENTER falls inside the rectangle. Edges do NOT count.
//   - Cross-faction filter: only fleets owned by `localFactionId` are
//     selectable (galaxy-commands.md cross-faction filtering bullet).
//   - Planets are ignored even when overlapped (the marquee is fleets-only).
//   - Below-threshold LMB-down → mouseup on empty resolves as "deselect".
//   - Below-threshold LMB-down → mouseup on a planet/fleet resolves as
//     a single-pick selection (galaxy-commands.md, Mouse).
//   - Output `fleetIds` are sorted ascending — determinism for any UI
//     consumer that depends on iteration order.
//
// Pure helpers (`rectFromPoints`, `pointInRect`, `selectFleetsInsideRect`)
// are exercised in node-mode-friendly fashion; the live handler is exercised
// through real DOM MouseEvents on a stub element (jsdom).

import { describe, expect, test } from 'vitest';

import type {
  Faction,
  Fleet,
  FleetId,
  GalaxyState,
  Hyperlane,
  Planet,
  ShipInstance,
} from '@core/types';
import type { Selection } from '@galaxy/selectionStore';

import {
  MARQUEE_DRAG_THRESHOLD_PX,
  createMarqueeHandlers,
  pointInRect,
  rectFromPoints,
  selectFleetsInsideRect,
  type ScreenPoint,
  type ScreenRect,
} from '../marquee';

// -----------------------------------------------------------------------------
// Builders
// -----------------------------------------------------------------------------

function ship(id: string): ShipInstance {
  return { id, shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 };
}

function faction(id: string): Faction {
  return {
    id,
    name: id,
    color: '#000',
    credits: 1000,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(id: string, systemId: string, ownerId: string | null): Planet {
  return {
    id,
    systemId,
    ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function dockedFleet(id: FleetId, ownerFactionId: string, systemId: string): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships: [ship(`${id}-s0`)],
  };
}

function makeGalaxy(opts: {
  planets: readonly Planet[];
  fleets: readonly Fleet[];
  hyperlanes?: readonly Hyperlane[];
}): GalaxyState {
  const cmp = (a: { id: string }, b: { id: string }): number =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions: [faction('charter'), faction('marshalate')],
    planets: [...opts.planets].sort(cmp),
    fleets: [...opts.fleets].sort(cmp),
    hyperlanes: [...(opts.hyperlanes ?? [])].sort(cmp),
    encounters: [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

// -----------------------------------------------------------------------------
// Pure helpers
// -----------------------------------------------------------------------------

describe('rectFromPoints', () => {
  test('orders corners regardless of drag direction (top-left to bottom-right)', () => {
    expect(rectFromPoints({ x: 10, y: 20 }, { x: 30, y: 40 })).toEqual({
      min: { x: 10, y: 20 },
      max: { x: 30, y: 40 },
    });
  });
  test('orders corners regardless of drag direction (bottom-right to top-left)', () => {
    expect(rectFromPoints({ x: 30, y: 40 }, { x: 10, y: 20 })).toEqual({
      min: { x: 10, y: 20 },
      max: { x: 30, y: 40 },
    });
  });
  test('orders corners regardless of drag direction (mixed quadrants)', () => {
    expect(rectFromPoints({ x: 30, y: 20 }, { x: 10, y: 40 })).toEqual({
      min: { x: 10, y: 20 },
      max: { x: 30, y: 40 },
    });
  });
});

describe('pointInRect', () => {
  const rect: ScreenRect = { min: { x: 0, y: 0 }, max: { x: 10, y: 10 } };

  test('strictly interior point is inside', () => {
    expect(pointInRect({ x: 5, y: 5 }, rect)).toBe(true);
  });

  test('point exactly on the min edge is OUTSIDE (centers-only rule)', () => {
    // Touching the edge of an icon does not count. Points exactly on
    // the boundary are outside, by design.
    expect(pointInRect({ x: 0, y: 5 }, rect)).toBe(false);
    expect(pointInRect({ x: 5, y: 0 }, rect)).toBe(false);
  });

  test('point exactly on the max edge is OUTSIDE', () => {
    expect(pointInRect({ x: 10, y: 5 }, rect)).toBe(false);
    expect(pointInRect({ x: 5, y: 10 }, rect)).toBe(false);
  });

  test('corner points are outside', () => {
    expect(pointInRect({ x: 0, y: 0 }, rect)).toBe(false);
    expect(pointInRect({ x: 10, y: 10 }, rect)).toBe(false);
  });

  test('point clearly outside is outside', () => {
    expect(pointInRect({ x: -1, y: 5 }, rect)).toBe(false);
    expect(pointInRect({ x: 5, y: 11 }, rect)).toBe(false);
  });
});

describe('selectFleetsInsideRect', () => {
  const rect: ScreenRect = { min: { x: 0, y: 0 }, max: { x: 100, y: 100 } };

  test('selects only own-faction fleets whose centers fall inside the rect', () => {
    // galaxy-commands.md: cross-faction filtering — enemy fleet centers
    // in the box are NOT added. Centers-only — fleet at (50, 50) is
    // inside, fleet at (150, 50) is outside.
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-A'),
      dockedFleet('fleet-B', 'charter', 'system-B'),
      dockedFleet('fleet-Enemy', 'marshalate', 'system-A'),
      dockedFleet('fleet-FarOwn', 'charter', 'system-C'),
    ];
    const centers = new Map<string, ScreenPoint>([
      ['fleet-A', { x: 50, y: 50 }],
      ['fleet-B', { x: 25, y: 75 }],
      ['fleet-Enemy', { x: 60, y: 60 }],
      ['fleet-FarOwn', { x: 200, y: 200 }],
    ]);
    const result = selectFleetsInsideRect({
      fleets,
      rect,
      localFactionId: 'charter',
      getCenterFor: (f) => centers.get(f.id) ?? null,
    });
    expect(result).toEqual(['fleet-A', 'fleet-B']);
  });

  test('result is sorted ascending regardless of input fleet order', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-Z', 'charter', 'system-A'),
      dockedFleet('fleet-A', 'charter', 'system-A'),
      dockedFleet('fleet-M', 'charter', 'system-A'),
    ];
    const centers = new Map<string, ScreenPoint>([
      ['fleet-Z', { x: 10, y: 10 }],
      ['fleet-A', { x: 20, y: 20 }],
      ['fleet-M', { x: 30, y: 30 }],
    ]);
    const result = selectFleetsInsideRect({
      fleets,
      rect,
      localFactionId: 'charter',
      getCenterFor: (f) => centers.get(f.id) ?? null,
    });
    expect(result).toEqual(['fleet-A', 'fleet-M', 'fleet-Z']);
  });

  test('fleet whose center is null (off-screen) is skipped', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-A', 'charter', 'system-A'),
      dockedFleet('fleet-B', 'charter', 'system-B'),
    ];
    const result = selectFleetsInsideRect({
      fleets,
      rect,
      localFactionId: 'charter',
      getCenterFor: (f) => (f.id === 'fleet-A' ? { x: 50, y: 50 } : null),
    });
    expect(result).toEqual(['fleet-A']);
  });

  test('returns empty when no own-faction fleets land inside the rect', () => {
    const fleets: readonly Fleet[] = [
      dockedFleet('fleet-Enemy', 'marshalate', 'system-A'),
      dockedFleet('fleet-FarOwn', 'charter', 'system-A'),
    ];
    const centers = new Map<string, ScreenPoint>([
      ['fleet-Enemy', { x: 50, y: 50 }],
      ['fleet-FarOwn', { x: 999, y: 999 }],
    ]);
    const result = selectFleetsInsideRect({
      fleets,
      rect,
      localFactionId: 'charter',
      getCenterFor: (f) => centers.get(f.id) ?? null,
    });
    expect(result).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// Live gesture (jsdom)
// -----------------------------------------------------------------------------

type Harness = {
  readonly target: HTMLElement;
  readonly selections: Selection[];
  setHitPlanet(p: string | null): void;
  setHitFleet(f: string | null): void;
  setCenter(fleetId: string, point: ScreenPoint | null): void;
  dispatch(
    type: 'mousedown' | 'mousemove' | 'mouseup',
    opts?: {
      clientX?: number;
      clientY?: number;
      button?: number;
      shiftKey?: boolean;
    },
  ): MouseEvent;
  dispose(): void;
};

function makeHarness(
  galaxy: GalaxyState,
  localFactionId = 'charter',
  opts: { readonly withGetSelection?: boolean; readonly initial?: Selection } = {},
): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const selections: Selection[] = [];
  let hitPlanet: string | null = null;
  let hitFleet: string | null = null;
  const centers = new Map<string, ScreenPoint>();
  // Live selection used by SHIFT additive gestures. Seeds from
  // `opts.initial` and tracks every `setSelection` so a later additive
  // gesture merges against the most recent selection — mirroring the
  // production store wiring (`selectionStore.getState().selection`).
  let current: Selection = opts.initial ?? { kind: 'none' };

  const handlers = createMarqueeHandlers({
    hitTestPlanet: () => hitPlanet,
    hitTestFleet: () => hitFleet,
    getFleetIconCenter: (id) => centers.get(id) ?? null,
    getGalaxy: () => galaxy,
    localFactionId,
    setSelection: (next) => {
      current = next;
      selections.push(next);
    },
    target,
    // Opt-in so the legacy single-mode tests (no getSelection) keep
    // exercising the non-additive fallback path.
    ...(opts.withGetSelection === true ? { getSelection: (): Selection => current } : {}),
  });

  return {
    target,
    selections,
    setHitPlanet(p) {
      hitPlanet = p;
    },
    setHitFleet(f) {
      hitFleet = f;
    },
    setCenter(fleetId, point) {
      if (point === null) centers.delete(fleetId);
      else centers.set(fleetId, point);
    },
    dispatch(type, { clientX = 0, clientY = 0, button = 0, shiftKey = false } = {}) {
      const e = new MouseEvent(type, {
        button,
        shiftKey,
        clientX,
        clientY,
        cancelable: true,
        bubbles: true,
      });
      target.dispatchEvent(e);
      return e;
    },
    dispose() {
      handlers.dispose();
      target.remove();
    },
  };
}

describe('createMarqueeHandlers — single-click selection (no drag)', () => {
  function baseGalaxy(): GalaxyState {
    return makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', 'marshalate'),
      ],
      fleets: [
        dockedFleet('fleet-1', 'charter', 'system-A'),
        dockedFleet('fleet-2', 'marshalate', 'system-B'),
      ],
    });
  }

  test('LMB on planet (no drag) → select planet', () => {
    const h = makeHarness(baseGalaxy());
    h.setHitPlanet('planet-A');
    h.dispatch('mousedown', { clientX: 10, clientY: 10 });
    h.dispatch('mouseup', { clientX: 10, clientY: 10 });
    expect(h.selections).toEqual([{ kind: 'planet', planetId: 'planet-A' }]);
    h.dispose();
  });

  test('LMB on fleet icon (no drag) → select that single fleet', () => {
    const h = makeHarness(baseGalaxy());
    h.setHitFleet('fleet-1');
    h.dispatch('mousedown', { clientX: 50, clientY: 50 });
    h.dispatch('mouseup', { clientX: 50, clientY: 50 });
    expect(h.selections).toEqual([{ kind: 'fleet', fleetIds: ['fleet-1'] }]);
    h.dispose();
  });

  test('LMB on empty space (no drag) → deselect', () => {
    // LMB on empty space without a drag deselects (galaxy-commands.md,
    // Mouse). Below the 4 px threshold, the gesture resolves as a
    // click.
    const h = makeHarness(baseGalaxy());
    h.setHitPlanet(null);
    h.setHitFleet(null);
    h.dispatch('mousedown', { clientX: 50, clientY: 50 });
    h.dispatch('mouseup', { clientX: 50, clientY: 50 });
    expect(h.selections).toEqual([{ kind: 'none' }]);
    h.dispose();
  });

  test('motion below the 4 px threshold still resolves as a click (deselect on empty)', () => {
    const h = makeHarness(baseGalaxy());
    h.setHitPlanet(null);
    h.setHitFleet(null);
    h.dispatch('mousedown', { clientX: 50, clientY: 50 });
    // Move 3 px in each axis — Manhattan max(3, 3) = 3, still under 4.
    h.dispatch('mousemove', { clientX: 53, clientY: 53 });
    h.dispatch('mouseup', { clientX: 53, clientY: 53 });
    expect(h.selections).toEqual([{ kind: 'none' }]);
    h.dispose();
  });

  test('shift-LMB falls back to non-additive when no getSelection is wired', () => {
    // Minimal wirings omit `getSelection`; a shifted gesture then behaves
    // like a plain one. Shift-click on a planet still selects the planet.
    const h = makeHarness(baseGalaxy());
    h.setHitPlanet('planet-A');
    h.dispatch('mousedown', { clientX: 10, clientY: 10, shiftKey: true });
    h.dispatch('mouseup', { clientX: 10, clientY: 10, shiftKey: true });
    expect(h.selections).toEqual([{ kind: 'planet', planetId: 'planet-A' }]);
    h.dispose();
  });

  test('non-LMB button is ignored', () => {
    const h = makeHarness(baseGalaxy());
    h.setHitPlanet('planet-A');
    h.dispatch('mousedown', { clientX: 10, clientY: 10, button: 2 });
    h.dispatch('mouseup', { clientX: 10, clientY: 10, button: 2 });
    expect(h.selections).toEqual([]);
    h.dispose();
  });
});

describe('createMarqueeHandlers — marquee drag', () => {
  function makeMarqueeGalaxy(): GalaxyState {
    return makeGalaxy({
      planets: [planet('planet-A', 'system-A', null)],
      fleets: [
        dockedFleet('fleet-A', 'charter', 'system-A'),
        dockedFleet('fleet-B', 'charter', 'system-A'),
        dockedFleet('fleet-Enemy', 'marshalate', 'system-A'),
        dockedFleet('fleet-Far', 'charter', 'system-B'),
      ],
    });
  }

  test('drag past threshold over two own-faction fleets → multi-fleet selection sorted asc', () => {
    const h = makeHarness(makeMarqueeGalaxy());
    h.setHitPlanet(null);
    h.setHitFleet(null);
    // Place fleet centers inside the rect (10,10)→(100,100)
    h.setCenter('fleet-A', { x: 50, y: 50 });
    h.setCenter('fleet-B', { x: 30, y: 70 });
    h.setCenter('fleet-Enemy', { x: 60, y: 60 });
    h.setCenter('fleet-Far', { x: 1000, y: 1000 });

    h.dispatch('mousedown', { clientX: 10, clientY: 10 });
    h.dispatch('mousemove', { clientX: 100, clientY: 100 });
    h.dispatch('mouseup', { clientX: 100, clientY: 100 });

    expect(h.selections).toEqual([{ kind: 'fleet', fleetIds: ['fleet-A', 'fleet-B'] }]);
    h.dispose();
  });

  test('cross-faction filter: enemy fleet inside the rect is NOT selected', () => {
    const h = makeHarness(makeMarqueeGalaxy());
    h.setHitPlanet(null);
    h.setHitFleet(null);
    // Only the enemy fleet has its center inside.
    h.setCenter('fleet-A', { x: 999, y: 999 });
    h.setCenter('fleet-B', { x: 999, y: 999 });
    h.setCenter('fleet-Enemy', { x: 50, y: 50 });
    h.setCenter('fleet-Far', { x: 999, y: 999 });

    h.dispatch('mousedown', { clientX: 10, clientY: 10 });
    h.dispatch('mousemove', { clientX: 100, clientY: 100 });
    h.dispatch('mouseup', { clientX: 100, clientY: 100 });

    // Empty marquee → deselect (no own-faction fleets inside).
    expect(h.selections).toEqual([{ kind: 'none' }]);
    h.dispose();
  });

  test('drag exactly at the 4 px threshold enters marquee mode (>= threshold)', () => {
    const h = makeHarness(makeMarqueeGalaxy());
    h.setHitPlanet(null);
    h.setHitFleet(null);
    h.setCenter('fleet-A', { x: 2, y: 2 });
    h.setCenter('fleet-B', { x: 999, y: 999 });

    h.dispatch('mousedown', { clientX: 0, clientY: 0 });
    // 4 px move on x — exactly at threshold.
    h.dispatch('mousemove', {
      clientX: MARQUEE_DRAG_THRESHOLD_PX,
      clientY: 0,
    });
    h.dispatch('mouseup', {
      clientX: MARQUEE_DRAG_THRESHOLD_PX,
      clientY: 4,
    });

    // Even though fleet-A is at (2,2) (inside the (0,0)→(4,4) rect after
    // the second move), the rect edges don't count — but the second
    // mousemove only had clientY=0; the final rect from the up event
    // is (0,0)→(4,4) and (2,2) is strictly interior.
    expect(h.selections).toEqual([{ kind: 'fleet', fleetIds: ['fleet-A'] }]);
    h.dispose();
  });

  test('drag started on a planet does NOT enter marquee mode (selects the planet on release if no drag, else nothing)', () => {
    const h = makeHarness(makeMarqueeGalaxy());
    h.setHitPlanet('planet-A');
    h.setCenter('fleet-A', { x: 50, y: 50 });

    h.dispatch('mousedown', { clientX: 10, clientY: 10 });
    h.dispatch('mousemove', { clientX: 100, clientY: 100 });
    h.dispatch('mouseup', { clientX: 100, clientY: 100 });

    // Started on planet → no marquee. The drag took the cursor far from
    // the planet but the down was on the planet, so the gesture still
    // resolves as a planet click in the current implementation. The
    // important assertion: the selection is NOT a multi-fleet marquee
    // result.
    expect(h.selections.length).toBe(1);
    expect(h.selections[0]).toEqual({ kind: 'planet', planetId: 'planet-A' });
    h.dispose();
  });

  test('marquee with no fleets inside → deselect ({ kind: "none" })', () => {
    const h = makeHarness(makeMarqueeGalaxy());
    h.setHitPlanet(null);
    h.setHitFleet(null);
    h.setCenter('fleet-A', { x: 999, y: 999 });
    h.setCenter('fleet-B', { x: 999, y: 999 });

    h.dispatch('mousedown', { clientX: 10, clientY: 10 });
    h.dispatch('mousemove', { clientX: 50, clientY: 50 });
    h.dispatch('mouseup', { clientX: 50, clientY: 50 });

    expect(h.selections).toEqual([{ kind: 'none' }]);
    h.dispose();
  });

  test('marquee emits `onMarqueeRectChange` for live overlay rendering', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    const rects: (ScreenRect | null)[] = [];
    const galaxy = makeMarqueeGalaxy();
    const handlers = createMarqueeHandlers({
      hitTestPlanet: () => null,
      hitTestFleet: () => null,
      getFleetIconCenter: () => null,
      getGalaxy: () => galaxy,
      localFactionId: 'charter',
      setSelection: () => {},
      target,
      onMarqueeRectChange: (r) => rects.push(r),
    });

    target.dispatchEvent(
      new MouseEvent('mousedown', {
        button: 0,
        clientX: 10,
        clientY: 10,
        bubbles: true,
      }),
    );
    target.dispatchEvent(
      new MouseEvent('mousemove', {
        clientX: 50,
        clientY: 50,
        bubbles: true,
      }),
    );
    target.dispatchEvent(
      new MouseEvent('mouseup', {
        button: 0,
        clientX: 50,
        clientY: 50,
        bubbles: true,
      }),
    );

    // First emission: the rect at the move past threshold. Last
    // emission: null when the marquee finalizes.
    expect(rects.length).toBeGreaterThanOrEqual(2);
    expect(rects[0]).toEqual({
      min: { x: 10, y: 10 },
      max: { x: 50, y: 50 },
    });
    expect(rects[rects.length - 1]).toBeNull();

    handlers.dispose();
    target.remove();
  });

  test('dispose detaches the listeners', () => {
    const h = makeHarness(makeMarqueeGalaxy());
    h.dispose();
    h.setHitPlanet('planet-A');
    h.dispatch('mousedown', { clientX: 10, clientY: 10 });
    h.dispatch('mouseup', { clientX: 10, clientY: 10 });
    expect(h.selections).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// SHIFT multi-select — additive fleet picks (galaxy-commands.md, Mouse). With
// `getSelection` wired, holding SHIFT toggles a clicked fleet in/out of the
// current set and unions a marquee's hits with it. A shifted click on empty
// space preserves the selection; a shifted planet pick is non-additive.
// -----------------------------------------------------------------------------

describe('createMarqueeHandlers — SHIFT additive selection', () => {
  function makeShiftGalaxy(): GalaxyState {
    return makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [
        dockedFleet('fleet-A', 'charter', 'system-A'),
        dockedFleet('fleet-B', 'charter', 'system-A'),
        dockedFleet('fleet-C', 'charter', 'system-A'),
        dockedFleet('fleet-Enemy', 'marshalate', 'system-A'),
      ],
    });
  }

  test('SHIFT-click an unselected fleet ADDS it (sorted) to the current selection', () => {
    const h = makeHarness(makeShiftGalaxy(), 'charter', {
      withGetSelection: true,
      initial: { kind: 'fleet', fleetIds: ['fleet-B'] },
    });
    h.setHitFleet('fleet-A');
    h.dispatch('mousedown', { clientX: 5, clientY: 5, shiftKey: true });
    h.dispatch('mouseup', { clientX: 5, clientY: 5, shiftKey: true });
    expect(h.selections).toEqual([{ kind: 'fleet', fleetIds: ['fleet-A', 'fleet-B'] }]);
    h.dispose();
  });

  test('SHIFT-click an already-selected fleet REMOVES it', () => {
    const h = makeHarness(makeShiftGalaxy(), 'charter', {
      withGetSelection: true,
      initial: { kind: 'fleet', fleetIds: ['fleet-A', 'fleet-B'] },
    });
    h.setHitFleet('fleet-A');
    h.dispatch('mousedown', { clientX: 5, clientY: 5, shiftKey: true });
    h.dispatch('mouseup', { clientX: 5, clientY: 5, shiftKey: true });
    expect(h.selections).toEqual([{ kind: 'fleet', fleetIds: ['fleet-B'] }]);
    h.dispose();
  });

  test('SHIFT-clicking out the last selected fleet collapses to none', () => {
    const h = makeHarness(makeShiftGalaxy(), 'charter', {
      withGetSelection: true,
      initial: { kind: 'fleet', fleetIds: ['fleet-A'] },
    });
    h.setHitFleet('fleet-A');
    h.dispatch('mousedown', { clientX: 5, clientY: 5, shiftKey: true });
    h.dispatch('mouseup', { clientX: 5, clientY: 5, shiftKey: true });
    expect(h.selections).toEqual([{ kind: 'none' }]);
    h.dispose();
  });

  test('SHIFT-click a fleet while a planet is selected starts a one-fleet selection', () => {
    const h = makeHarness(makeShiftGalaxy(), 'charter', {
      withGetSelection: true,
      initial: { kind: 'planet', planetId: 'planet-A' },
    });
    h.setHitFleet('fleet-C');
    h.dispatch('mousedown', { clientX: 5, clientY: 5, shiftKey: true });
    h.dispatch('mouseup', { clientX: 5, clientY: 5, shiftKey: true });
    expect(h.selections).toEqual([{ kind: 'fleet', fleetIds: ['fleet-C'] }]);
    h.dispose();
  });

  test('SHIFT-marquee UNIONS the boxed fleets with the current selection', () => {
    const h = makeHarness(makeShiftGalaxy(), 'charter', {
      withGetSelection: true,
      initial: { kind: 'fleet', fleetIds: ['fleet-C'] },
    });
    h.setHitPlanet(null);
    h.setHitFleet(null);
    h.setCenter('fleet-A', { x: 50, y: 50 });
    h.setCenter('fleet-B', { x: 30, y: 70 });
    h.setCenter('fleet-C', { x: 999, y: 999 });
    h.dispatch('mousedown', { clientX: 10, clientY: 10, shiftKey: true });
    h.dispatch('mousemove', { clientX: 100, clientY: 100, shiftKey: true });
    h.dispatch('mouseup', { clientX: 100, clientY: 100, shiftKey: true });
    expect(h.selections).toEqual([{ kind: 'fleet', fleetIds: ['fleet-A', 'fleet-B', 'fleet-C'] }]);
    h.dispose();
  });

  test('SHIFT-marquee over empty space leaves the existing selection untouched', () => {
    const h = makeHarness(makeShiftGalaxy(), 'charter', {
      withGetSelection: true,
      initial: { kind: 'fleet', fleetIds: ['fleet-A'] },
    });
    h.setHitPlanet(null);
    h.setHitFleet(null);
    h.setCenter('fleet-A', { x: 999, y: 999 });
    h.setCenter('fleet-B', { x: 999, y: 999 });
    h.dispatch('mousedown', { clientX: 10, clientY: 10, shiftKey: true });
    h.dispatch('mousemove', { clientX: 50, clientY: 50, shiftKey: true });
    h.dispatch('mouseup', { clientX: 50, clientY: 50, shiftKey: true });
    // No setSelection at all — the multi-select survives the stray box.
    expect(h.selections).toEqual([]);
    h.dispose();
  });

  test('SHIFT-click on empty space preserves the current selection', () => {
    const h = makeHarness(makeShiftGalaxy(), 'charter', {
      withGetSelection: true,
      initial: { kind: 'fleet', fleetIds: ['fleet-A', 'fleet-B'] },
    });
    h.setHitPlanet(null);
    h.setHitFleet(null);
    h.dispatch('mousedown', { clientX: 50, clientY: 50, shiftKey: true });
    h.dispatch('mouseup', { clientX: 50, clientY: 50, shiftKey: true });
    expect(h.selections).toEqual([]);
    h.dispose();
  });
});

// -----------------------------------------------------------------------------
// Selection ack emits on the audio bus.
//
// The marquee handler is the canonical LMB selection seam; per audio.md the
// selection chime fires *at the click instant*, not after a committed tick.
// These tests pin the emit boundaries: a planet click → exactly one
// `selection.planet`; a fleet click → exactly one `selection.fleet`; a
// finalized marquee that picks N fleets → exactly one `selection.fleet` with
// `fleetIds.length === N` (one chime, NOT N stacked); an empty click or an
// empty marquee → no emit at all.
// -----------------------------------------------------------------------------

describe('createMarqueeHandlers — audio bus emits', () => {
  function makeAudioGalaxy(): GalaxyState {
    return makeGalaxy({
      planets: [planet('planet-A', 'system-A', null)],
      fleets: [
        dockedFleet('fleet-A', 'charter', 'system-A'),
        dockedFleet('fleet-B', 'charter', 'system-A'),
      ],
    });
  }

  type RecordedEvent =
    | { kind: 'selection.planet'; planetId: string }
    | { kind: 'selection.fleet'; fleetIds: readonly string[] };

  async function recordSelectionEvents(): Promise<{
    events: RecordedEvent[];
    dispose: () => void;
  }> {
    const { audioBus } = await import('@audio/bus');
    const events: RecordedEvent[] = [];
    const onPlanet = (e: { planetId: string }): void => {
      events.push({ kind: 'selection.planet', planetId: e.planetId });
    };
    const onFleet = (e: { fleetIds: readonly string[] }): void => {
      events.push({ kind: 'selection.fleet', fleetIds: e.fleetIds });
    };
    audioBus.on('selection.planet', onPlanet);
    audioBus.on('selection.fleet', onFleet);
    return {
      events,
      dispose: () => {
        audioBus.off('selection.planet', onPlanet);
        audioBus.off('selection.fleet', onFleet);
      },
    };
  }

  test('LMB on planet emits selection.planet exactly once', async () => {
    const rec = await recordSelectionEvents();
    try {
      const h = makeHarness(makeAudioGalaxy());
      h.setHitPlanet('planet-A');
      h.dispatch('mousedown', { clientX: 10, clientY: 10 });
      h.dispatch('mouseup', { clientX: 10, clientY: 10 });
      expect(rec.events).toEqual([{ kind: 'selection.planet', planetId: 'planet-A' }]);
      h.dispose();
    } finally {
      rec.dispose();
    }
  });

  test('LMB on fleet emits selection.fleet with one id', async () => {
    const rec = await recordSelectionEvents();
    try {
      const h = makeHarness(makeAudioGalaxy());
      h.setHitFleet('fleet-A');
      h.dispatch('mousedown', { clientX: 50, clientY: 50 });
      h.dispatch('mouseup', { clientX: 50, clientY: 50 });
      expect(rec.events).toEqual([{ kind: 'selection.fleet', fleetIds: ['fleet-A'] }]);
      h.dispose();
    } finally {
      rec.dispose();
    }
  });

  test('marquee resolving multiple fleets emits ONE selection.fleet (one chime per emit, not per id)', async () => {
    const rec = await recordSelectionEvents();
    try {
      const h = makeHarness(makeAudioGalaxy());
      h.setHitPlanet(null);
      h.setHitFleet(null);
      h.setCenter('fleet-A', { x: 50, y: 50 });
      h.setCenter('fleet-B', { x: 30, y: 70 });
      h.dispatch('mousedown', { clientX: 10, clientY: 10 });
      h.dispatch('mousemove', { clientX: 100, clientY: 100 });
      h.dispatch('mouseup', { clientX: 100, clientY: 100 });
      expect(rec.events).toHaveLength(1);
      expect(rec.events[0]!.kind).toBe('selection.fleet');
      expect((rec.events[0] as { fleetIds: readonly string[] }).fleetIds).toEqual([
        'fleet-A',
        'fleet-B',
      ]);
      h.dispose();
    } finally {
      rec.dispose();
    }
  });

  test('LMB on empty space (deselect) does NOT emit', async () => {
    const rec = await recordSelectionEvents();
    try {
      const h = makeHarness(makeAudioGalaxy());
      h.setHitPlanet(null);
      h.setHitFleet(null);
      h.dispatch('mousedown', { clientX: 50, clientY: 50 });
      h.dispatch('mouseup', { clientX: 50, clientY: 50 });
      expect(rec.events).toEqual([]);
      h.dispose();
    } finally {
      rec.dispose();
    }
  });

  test('empty marquee (drag with no fleets in rect) does NOT emit', async () => {
    const rec = await recordSelectionEvents();
    try {
      const h = makeHarness(makeAudioGalaxy());
      h.setHitPlanet(null);
      h.setHitFleet(null);
      // Both fleet centers are well outside the (10,10)→(20,20) rect.
      h.setCenter('fleet-A', { x: 500, y: 500 });
      h.setCenter('fleet-B', { x: 600, y: 600 });
      h.dispatch('mousedown', { clientX: 10, clientY: 10 });
      h.dispatch('mousemove', { clientX: 20, clientY: 20 });
      h.dispatch('mouseup', { clientX: 20, clientY: 20 });
      expect(rec.events).toEqual([]);
      h.dispose();
    } finally {
      rec.dispose();
    }
  });
});
