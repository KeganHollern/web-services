// @vitest-environment node
//
// `reconcileSelection` coverage. Each rule from docs/galaxy-commands.md
// has its own test case below:
//   - split: source kept, new fleet appears → selection stays on source.
//   - merge: selected absorbed → moves to survivor (`min(fleetIds)`).
//   - death: selected fleet removed → clears to none.
//   - transit: enter/exit → no change.
//   - capture: planet ownership flips to another faction → persists.
//   - decapture: planet ownerId → null → persists.
//   - marquee shrink: filter dead, empty list clears.
//
// The galaxy-store subscriber wiring (`createSelectionReconciler`) gets
// its own block at the bottom — it is the seam that subscribes the
// reconciler to the per-tick `setGalaxy` write (sessions.md in the
// current SP wiring).
//
// State fixtures are hand-built minimal `GalaxyState`s. A full
// `seedArmistice` fixture would force unrelated invariants
// (lanes, capture progress) into every test; a hand-built minimum
// keeps the test name and the assertion in 1:1 correspondence with the
// rule under exercise.

import { describe, expect, test } from 'vitest';

import type { Fleet, GalaxyState, Planet, ShipInstance } from '@core/types';

import { createSelectionReconciler, reconcileSelection } from '../reconcileSelection';
import { createSelectionStore, NONE_SELECTION, type Selection } from '../selectionStore';
import { createGalaxyStore } from '../store';

// -----------------------------------------------------------------------------
// Fixture builders — one fleet, one planet at a time.
// -----------------------------------------------------------------------------

function ship(id: string): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: 100, max: 100 },
    xp: 0,
  };
}

function dockedFleet(
  id: string,
  ownerFactionId: string,
  systemId: string,
  ships: readonly ShipInstance[],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships,
  };
}

function transitFleet(
  id: string,
  ownerFactionId: string,
  fromSystemId: string,
  toSystemId: string,
  transitProgress: number,
  ships: readonly ShipInstance[],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'transit', fromSystemId, toSystemId, transitProgress },
    ships,
  };
}

function planet(id: string, systemId: string, ownerId: string | null = null): Planet {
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

function galaxyOf(opts: { fleets?: readonly Fleet[]; planets?: readonly Planet[] }): GalaxyState {
  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions: [],
    planets: opts.planets ?? [],
    fleets: opts.fleets ?? [],
    hyperlanes: [],
    encounters: [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

// -----------------------------------------------------------------------------
// Pure reconcile rules — one test per rule.
// -----------------------------------------------------------------------------

describe('reconcileSelection — rule per galaxy-commands.md', () => {
  test('selected fleet split: source kept, selection stays on source', () => {
    // Pre: fleet F1 with two ships [s1, s2].
    // Post (split): F1 with [s1], F2 (new id) with [s2].
    const prev = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1'), ship('s-2')])],
    });
    const next = galaxyOf({
      fleets: [
        dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')]),
        dockedFleet('f-2', 'charter', 'sys-a', [ship('s-2')]),
      ],
    });
    const result = reconcileSelection({ kind: 'fleet', fleetIds: ['f-1'] }, prev, next);
    expect(result).toEqual({ kind: 'fleet', fleetIds: ['f-1'] });
  });

  test('selected fleet merged into survivor: selection moves to survivor', () => {
    // Pre: F2 selected, holds ships [s-2]; F1 holds [s-1].
    // Post (merge of F1 + F2 → F1 keeps min id with [s-1, s-2]).
    const prev = galaxyOf({
      fleets: [
        dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')]),
        dockedFleet('f-2', 'charter', 'sys-a', [ship('s-2')]),
      ],
    });
    const next = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1'), ship('s-2')])],
    });
    const result = reconcileSelection({ kind: 'fleet', fleetIds: ['f-2'] }, prev, next);
    expect(result).toEqual({ kind: 'fleet', fleetIds: ['f-1'] });
  });

  test('selected fleet survivor remains under merge: selection unchanged', () => {
    // Pre: F1 selected (will be the merge survivor).
    const prev = galaxyOf({
      fleets: [
        dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')]),
        dockedFleet('f-2', 'charter', 'sys-a', [ship('s-2')]),
      ],
    });
    const next = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1'), ship('s-2')])],
    });
    const result = reconcileSelection({ kind: 'fleet', fleetIds: ['f-1'] }, prev, next);
    expect(result).toEqual({ kind: 'fleet', fleetIds: ['f-1'] });
  });

  test('selected fleet died in battle: selection clears to { kind: "none" }', () => {
    const prev = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')])],
    });
    // Post: F1 wiped (ships dead, fleet removed per fleets.md).
    const next = galaxyOf({ fleets: [] });
    const result = reconcileSelection({ kind: 'fleet', fleetIds: ['f-1'] }, prev, next);
    expect(result).toEqual(NONE_SELECTION);
  });

  test('selected fleet entered transit: no selection change', () => {
    const prev = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')])],
    });
    const next = galaxyOf({
      fleets: [transitFleet('f-1', 'charter', 'sys-a', 'sys-b', 0, [ship('s-1')])],
    });
    const sel: Selection = { kind: 'fleet', fleetIds: ['f-1'] };
    const result = reconcileSelection(sel, prev, next);
    // Reference-equal: nothing about the selection should mutate.
    expect(result).toBe(sel);
  });

  test('selected fleet exited transit: no selection change', () => {
    const prev = galaxyOf({
      fleets: [transitFleet('f-1', 'charter', 'sys-a', 'sys-b', 4, [ship('s-1')])],
    });
    const next = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-b', [ship('s-1')])],
    });
    const sel: Selection = { kind: 'fleet', fleetIds: ['f-1'] };
    const result = reconcileSelection(sel, prev, next);
    expect(result).toBe(sel);
  });

  test('selected planet captured by another faction: selection persists', () => {
    const prev = galaxyOf({ planets: [planet('p-1', 'sys-a', 'charter')] });
    const next = galaxyOf({ planets: [planet('p-1', 'sys-a', 'marshalate')] });
    const sel: Selection = { kind: 'planet', planetId: 'p-1' };
    const result = reconcileSelection(sel, prev, next);
    expect(result).toBe(sel);
  });

  test('selected planet decaptured to Unowned: selection persists', () => {
    const prev = galaxyOf({ planets: [planet('p-1', 'sys-a', 'charter')] });
    const next = galaxyOf({ planets: [planet('p-1', 'sys-a', null)] });
    const sel: Selection = { kind: 'planet', planetId: 'p-1' };
    const result = reconcileSelection(sel, prev, next);
    expect(result).toBe(sel);
  });

  test('marquee selection: dead ids filtered, list shrinks', () => {
    const prev = galaxyOf({
      fleets: [
        dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')]),
        dockedFleet('f-2', 'charter', 'sys-a', [ship('s-2')]),
        dockedFleet('f-3', 'charter', 'sys-a', [ship('s-3')]),
      ],
    });
    // Post: f-2 wiped in battle; f-1, f-3 survive.
    const next = galaxyOf({
      fleets: [
        dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')]),
        dockedFleet('f-3', 'charter', 'sys-a', [ship('s-3')]),
      ],
    });
    const result = reconcileSelection(
      { kind: 'fleet', fleetIds: ['f-1', 'f-2', 'f-3'] },
      prev,
      next,
    );
    expect(result).toEqual({ kind: 'fleet', fleetIds: ['f-1', 'f-3'] });
  });

  test('marquee selection: merge survivor stays selected; absorbed id filtered', () => {
    // Marquee includes both the merge survivor (f-1, min id) and the
    // absorbed fleet (f-2). After merge, f-2 is gone; f-1 carries both
    // ships. Per the marquee branch's "filter dead" rule
    // (reconcileSelection.ts), the survivor stays selected and the
    // absorbed id drops out — the player's drag-box intent ("these two
    // fleets") is preserved on the surviving fleet without forcing a
    // re-marquee.
    const prev = galaxyOf({
      fleets: [
        dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')]),
        dockedFleet('f-2', 'charter', 'sys-a', [ship('s-2')]),
      ],
    });
    const next = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1'), ship('s-2')])],
    });
    const result = reconcileSelection({ kind: 'fleet', fleetIds: ['f-1', 'f-2'] }, prev, next);
    expect(result).toEqual({ kind: 'fleet', fleetIds: ['f-1'] });
  });

  test('marquee selection: all ids dead → selection clears', () => {
    const prev = galaxyOf({
      fleets: [
        dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')]),
        dockedFleet('f-2', 'charter', 'sys-a', [ship('s-2')]),
      ],
    });
    const next = galaxyOf({ fleets: [] });
    const result = reconcileSelection({ kind: 'fleet', fleetIds: ['f-1', 'f-2'] }, prev, next);
    expect(result).toEqual(NONE_SELECTION);
  });

  test('optimistic pre-commit fleet selection survives intervening ticks', () => {
    // Scenario: PlanetPanel's Deploy button mints a fresh fleet id and
    // calls `selectFleet(newFleetId)` at submit time so the player can
    // immediately RMB-route the new fleet (PlanetPanel.ts onDeployClick).
    // The deploy-garrison command is buffered for the next gate-open,
    // so intermediate galaxy commits will see the selection point at a
    // fleet that doesn't exist yet. Reconciler must preserve the
    // selection until the command lands rather than treating the
    // missing fleet as a death.
    const prev = galaxyOf({ fleets: [] });
    const next = galaxyOf({ fleets: [] });
    const sel: Selection = { kind: 'fleet', fleetIds: ['f-new'] };
    const result = reconcileSelection(sel, prev, next);
    expect(result).toBe(sel);
  });

  test('optimistic pre-commit fleet selection: materializes when command lands', () => {
    // Follow-up commit: the buffered deploy-garrison applies, the new
    // fleet appears in nextState. The single-fleet branch's
    // `nextById.has(sourceId)` path returns prev unchanged.
    const prev = galaxyOf({ fleets: [] });
    const next = galaxyOf({
      fleets: [dockedFleet('f-new', 'charter', 'sys-a', [ship('s-1')])],
    });
    const sel: Selection = { kind: 'fleet', fleetIds: ['f-new'] };
    const result = reconcileSelection(sel, prev, next);
    expect(result).toBe(sel);
  });

  test('selection { kind: "none" } is a fixed point', () => {
    const a = galaxyOf({});
    const b = galaxyOf({});
    expect(reconcileSelection(NONE_SELECTION, a, b)).toBe(NONE_SELECTION);
  });
});

// -----------------------------------------------------------------------------
// Subscriber wiring — the seam to Scheduler.onTickCommitted.
// -----------------------------------------------------------------------------

describe('createSelectionReconciler — galaxy-store subscription', () => {
  test('reconciles selection on each setGalaxy write', () => {
    const initial = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')])],
    });
    const galaxyStore = createGalaxyStore({ galaxy: initial });
    const selectionStore = createSelectionStore({
      initial: { kind: 'fleet', fleetIds: ['f-1'] },
    });
    const reconciler = createSelectionReconciler({
      galaxyStore,
      selectionStore,
    });

    // Tick 1: fleet vanishes (death). Subscriber should clear.
    galaxyStore.getState().setGalaxy(galaxyOf({ fleets: [] }));
    expect(selectionStore.getState().selection).toEqual(NONE_SELECTION);

    reconciler.dispose();
  });

  test('skips redundant store writes when reconciliation is a no-op', () => {
    const initial = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')])],
    });
    const galaxyStore = createGalaxyStore({ galaxy: initial });
    const selectionStore = createSelectionStore({
      initial: { kind: 'fleet', fleetIds: ['f-1'] },
    });
    let writeCount = 0;
    const unsubscribe = selectionStore.subscribe(() => {
      writeCount++;
    });
    const reconciler = createSelectionReconciler({
      galaxyStore,
      selectionStore,
    });

    // Tick 1: fleet still present, just at a different transit progress.
    // Reconciler should produce the same `prev` reference; no selection
    // store write.
    galaxyStore.getState().setGalaxy(
      galaxyOf({
        fleets: [transitFleet('f-1', 'charter', 'sys-a', 'sys-b', 0, [ship('s-1')])],
      }),
    );
    expect(writeCount).toBe(0);

    unsubscribe();
    reconciler.dispose();
  });

  test('dispose() unsubscribes; further setGalaxy calls do not affect selection', () => {
    const initial = galaxyOf({
      fleets: [dockedFleet('f-1', 'charter', 'sys-a', [ship('s-1')])],
    });
    const galaxyStore = createGalaxyStore({ galaxy: initial });
    const selectionStore = createSelectionStore({
      initial: { kind: 'fleet', fleetIds: ['f-1'] },
    });
    const reconciler = createSelectionReconciler({
      galaxyStore,
      selectionStore,
    });
    reconciler.dispose();
    // After dispose, a state change that would normally clear the
    // selection (fleet death) leaves it untouched.
    galaxyStore.getState().setGalaxy(galaxyOf({ fleets: [] }));
    expect(selectionStore.getState().selection).toEqual({
      kind: 'fleet',
      fleetIds: ['f-1'],
    });
    reconciler.dispose(); // idempotent
  });
});
