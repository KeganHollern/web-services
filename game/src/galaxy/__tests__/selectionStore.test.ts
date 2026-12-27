// @vitest-environment node
//
// Selection store coverage. The store is a Zustand slice colocated with
// the galaxy store; this suite pins:
//   1. Default state is `{ kind: 'none' }`.
//   2. `select` replaces the selection with the given value (planet ↔
//      fleet ↔ none transitions are mutually exclusive per
//      galaxy-commands.md).
//   3. `clear()` is equivalent to `select({ kind: 'none' })`.
//   4. Subscribers fire on each `select` write.
//   5. `selectSelection` returns the current selection.

import { describe, expect, test } from 'vitest';

import {
  createSelectionStore,
  fleetIdsOf,
  NONE_SELECTION,
  selectSelection,
  toggleFleetId,
  unionFleetIds,
  type Selection,
} from '../selectionStore';

describe('selectionStore', () => {
  test('seeds with { kind: "none" } by default', () => {
    const store = createSelectionStore();
    expect(store.getState().selection).toEqual({ kind: 'none' });
    expect(store.getState().selection).toBe(NONE_SELECTION);
  });

  test('honours an explicit initial selection', () => {
    const initial: Selection = { kind: 'planet', planetId: 'p-1' };
    const store = createSelectionStore({ initial });
    expect(store.getState().selection).toBe(initial);
  });

  test('select swaps planet → fleet → none transitions exclusively', () => {
    const store = createSelectionStore();
    store.getState().select({ kind: 'planet', planetId: 'p-1' });
    expect(store.getState().selection).toEqual({
      kind: 'planet',
      planetId: 'p-1',
    });
    store.getState().select({ kind: 'fleet', fleetIds: ['f-1', 'f-2'] });
    expect(store.getState().selection).toEqual({
      kind: 'fleet',
      fleetIds: ['f-1', 'f-2'],
    });
    // Setting a planet wipes the fleet selection (mutual exclusion).
    store.getState().select({ kind: 'planet', planetId: 'p-2' });
    expect(store.getState().selection).toEqual({
      kind: 'planet',
      planetId: 'p-2',
    });
  });

  test('clear() resets to the shared NONE_SELECTION sentinel', () => {
    const store = createSelectionStore({
      initial: { kind: 'fleet', fleetIds: ['f-1'] },
    });
    store.getState().clear();
    expect(store.getState().selection).toBe(NONE_SELECTION);
  });

  test('subscribers see prev / next state on every write', () => {
    const store = createSelectionStore();
    const events: Array<{ next: Selection; prev: Selection }> = [];
    const unsubscribe = store.subscribe((s, prev) => {
      events.push({ next: s.selection, prev: prev.selection });
    });
    store.getState().select({ kind: 'planet', planetId: 'p-1' });
    store.getState().select({ kind: 'fleet', fleetIds: ['f-1'] });
    store.getState().clear();
    unsubscribe();
    expect(events).toEqual([
      { next: { kind: 'planet', planetId: 'p-1' }, prev: { kind: 'none' } },
      {
        next: { kind: 'fleet', fleetIds: ['f-1'] },
        prev: { kind: 'planet', planetId: 'p-1' },
      },
      { next: { kind: 'none' }, prev: { kind: 'fleet', fleetIds: ['f-1'] } },
    ]);
  });

  test('selectSelection returns the current selection', () => {
    const store = createSelectionStore();
    expect(selectSelection(store.getState())).toEqual({ kind: 'none' });
    store.getState().select({ kind: 'planet', planetId: 'p-1' });
    expect(selectSelection(store.getState())).toEqual({
      kind: 'planet',
      planetId: 'p-1',
    });
  });

  describe('deselectFleet', () => {
    test('drops the given fleet id from a multi-fleet selection', () => {
      const store = createSelectionStore({
        initial: { kind: 'fleet', fleetIds: ['f-1', 'f-2', 'f-3'] },
      });
      store.getState().deselectFleet('f-2');
      expect(store.getState().selection).toEqual({
        kind: 'fleet',
        fleetIds: ['f-1', 'f-3'],
      });
    });

    test('collapses to NONE_SELECTION when the last fleet is deselected', () => {
      const store = createSelectionStore({
        initial: { kind: 'fleet', fleetIds: ['f-1'] },
      });
      store.getState().deselectFleet('f-1');
      expect(store.getState().selection).toBe(NONE_SELECTION);
    });

    test('no-op when the selection is not fleet-kind', () => {
      const store = createSelectionStore({
        initial: { kind: 'planet', planetId: 'p-1' },
      });
      const before = store.getState().selection;
      store.getState().deselectFleet('f-1');
      expect(store.getState().selection).toBe(before);
    });

    test('no-op when the fleet id is not in the selection', () => {
      const store = createSelectionStore({
        initial: { kind: 'fleet', fleetIds: ['f-1', 'f-2'] },
      });
      const before = store.getState().selection;
      store.getState().deselectFleet('f-ghost');
      // Reference-stable since no write happened — subscribers should
      // not have been notified.
      expect(store.getState().selection).toBe(before);
    });
  });

  describe('toggleFleet (SHIFT-click)', () => {
    test('adds the fleet, keeping fleetIds sorted ascending', () => {
      const store = createSelectionStore({
        initial: { kind: 'fleet', fleetIds: ['f-2'] },
      });
      store.getState().toggleFleet('f-1');
      expect(store.getState().selection).toEqual({
        kind: 'fleet',
        fleetIds: ['f-1', 'f-2'],
      });
    });

    test('removes the fleet when it is already selected', () => {
      const store = createSelectionStore({
        initial: { kind: 'fleet', fleetIds: ['f-1', 'f-2'] },
      });
      store.getState().toggleFleet('f-1');
      expect(store.getState().selection).toEqual({
        kind: 'fleet',
        fleetIds: ['f-2'],
      });
    });

    test('collapses to NONE_SELECTION when the last fleet is toggled off', () => {
      const store = createSelectionStore({
        initial: { kind: 'fleet', fleetIds: ['f-1'] },
      });
      store.getState().toggleFleet('f-1');
      expect(store.getState().selection).toBe(NONE_SELECTION);
    });

    test('starts a one-fleet selection from a planet selection', () => {
      const store = createSelectionStore({
        initial: { kind: 'planet', planetId: 'p-1' },
      });
      store.getState().toggleFleet('f-9');
      expect(store.getState().selection).toEqual({
        kind: 'fleet',
        fleetIds: ['f-9'],
      });
    });
  });

  describe('addFleets (SHIFT-marquee)', () => {
    test('unions new ids into the current fleet selection, sorted + deduped', () => {
      const store = createSelectionStore({
        initial: { kind: 'fleet', fleetIds: ['f-2'] },
      });
      store.getState().addFleets(['f-3', 'f-1', 'f-2']);
      expect(store.getState().selection).toEqual({
        kind: 'fleet',
        fleetIds: ['f-1', 'f-2', 'f-3'],
      });
    });

    test('replaces a planet selection with the added fleets', () => {
      const store = createSelectionStore({
        initial: { kind: 'planet', planetId: 'p-1' },
      });
      store.getState().addFleets(['f-1', 'f-2']);
      expect(store.getState().selection).toEqual({
        kind: 'fleet',
        fleetIds: ['f-1', 'f-2'],
      });
    });

    test('no-op (reference-stable) when nothing new is added', () => {
      const store = createSelectionStore({
        initial: { kind: 'fleet', fleetIds: ['f-1', 'f-2'] },
      });
      const before = store.getState().selection;
      store.getState().addFleets(['f-1']);
      expect(store.getState().selection).toBe(before);
      store.getState().addFleets([]);
      expect(store.getState().selection).toBe(before);
    });
  });

  describe('pure helpers', () => {
    test('fleetIdsOf returns the ids for a fleet selection, [] otherwise', () => {
      expect(fleetIdsOf({ kind: 'fleet', fleetIds: ['f-1'] })).toEqual(['f-1']);
      expect(fleetIdsOf({ kind: 'planet', planetId: 'p-1' })).toEqual([]);
      expect(fleetIdsOf(NONE_SELECTION)).toEqual([]);
    });

    test('unionFleetIds dedupes + sorts; returns base unchanged for empty add', () => {
      const base = ['f-1', 'f-3'] as const;
      expect(unionFleetIds(base, ['f-2', 'f-1'])).toEqual(['f-1', 'f-2', 'f-3']);
      expect(unionFleetIds(base, [])).toBe(base);
    });

    test('toggleFleetId adds (sorted) or removes', () => {
      expect(toggleFleetId(['f-2'], 'f-1')).toEqual(['f-1', 'f-2']);
      expect(toggleFleetId(['f-1', 'f-2'], 'f-2')).toEqual(['f-1']);
    });
  });
});
