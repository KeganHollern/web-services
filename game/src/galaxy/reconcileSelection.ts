// `reconcileSelection` — pure function that fixes up the UI-local
// selection across a committed galaxy tick.
//
// Selection is UI-local, but it has to follow the state of the sim
// (docs/galaxy-commands.md, Selecting). A `reconcileSelection(prev,
// prevState, nextState)` runs once per committed tick (subscribed to the
// `Scheduler.onTickCommitted` callback per sessions.md) and produces the
// fixed-up next selection.
//
// Rules implemented here:
//   - Selected fleet split → source keeps its id; selection stays on
//     source (the new fleet does not auto-select; intent was the source).
//   - Selected fleet merged into a survivor → selection moves to
//     `min(fleetIds)` per fleets.md (the player's intent was "this group
//     of ships"; they're all in the survivor now). Detected by
//     ShipInstance.id stability across the merge (fleets.md — id is
//     stable across split / merge / transfer / battle round-trip).
//   - Selected fleet died in battle → selection clears to
//     `{ kind: 'none' }` (`applyBattleResult` removes empty fleets,
//     fleets.md).
//   - Selected fleet entered/exited transit → no selection change. The
//     fleet still exists; only its `location` changed.
//   - Selected planet captured by another faction → selection persists
//     ("watch what happens to the planet I lost"; panel renders
//     read-only).
//   - Selected planet decaptured to Unowned → same as above.
//   - Marquee selection (multi-fleet) where one or more selected fleets
//     disappear → filter the dead ids out. If the resulting list is
//     empty, selection clears.
//
// NOT a selection change:
//   - Owner-faction change without fleet death (battle-survival flip is
//     handled by applyBattleResult keeping the original ownerFactionId,
//     so this is currently a non-event for v1; reserved for completeness
//     if a future "capture fleet" command lands).
//
// Determinism note: this module reads no wall-clock time and writes
// nothing into `GalaxyState`. The reconciler is not part of the per-tick
// state hash — selection is excluded from saves and replays
// (galaxy-commands.md).

import type { Fleet, FleetId, GalaxyState } from '@core/types';
import type { StoreApi } from 'zustand/vanilla';

import type { GalaxyStore } from './store';
import { NONE_SELECTION, type Selection, type SelectionStore } from './selectionStore';

/**
 * Compute the next selection given the prior selection and the prev /
 * next galaxy states. Pure: same inputs ⇒ same output.
 *
 * Reference equality is preserved when nothing changed (the same
 * `prev` object is returned), so a Zustand `set({ selection: next })`
 * call from the subscriber path can be guarded by an `Object.is` check
 * to skip a no-op store write on every committed tick.
 */
export function reconcileSelection(
  prev: Selection,
  prevState: GalaxyState,
  nextState: GalaxyState,
): Selection {
  switch (prev.kind) {
    case 'none':
      return prev;

    case 'planet': {
      // Capture / decapture preserves selection (panel renders
      // read-only when ownership changes). The only case where a planet
      // selection clears is if the planet itself disappears, which v1
      // does not support (planet count is fixed at scenario factory
      // time per fleets.md); the defensive existence check below
      // catches a future scenario-removal path without a code change.
      const stillExists = nextState.planets.some((p) => p.id === prev.planetId);
      return stillExists ? prev : NONE_SELECTION;
    }

    case 'fleet': {
      const nextById = new Map<FleetId, Fleet>();
      for (const f of nextState.fleets) nextById.set(f.id, f);

      // Single-fleet click selection — split / merge / death / transit
      // converge through this branch.
      if (prev.fleetIds.length === 1) {
        const sourceId = prev.fleetIds[0]!;
        if (nextById.has(sourceId)) {
          // Source persists. Covers:
          //   - split (source keeps its id; the new fleet has a fresh id
          //     and is not selected).
          //   - transit enter/exit (the fleet's `location.kind` flipped
          //     but the fleet itself is unchanged).
          //   - any other no-op tick.
          return prev;
        }
        // Source isn't in nextState. Distinguish two cases by checking
        // prevState: if the fleet was alive last tick it died/merged
        // out (apply the merge-or-clear rule); if it wasn't in
        // prevState either, this is an *optimistic pre-commit*
        // selection on a client-allocated fleet id whose creation
        // command is still buffered for a future gate-open (e.g.
        // PlanetPanel's Deploy button mints the id and sets selection
        // at submit time so the player can immediately RMB-route the
        // new fleet). Preserve the selection — a subsequent commit
        // will either materialize the fleet (covered by the
        // `nextById.has` branch above) or, if the command never lands,
        // a later reconciliation pass will fall through to NONE.
        const wasInPrev = prevState.fleets.some((f) => f.id === sourceId);
        if (!wasInPrev) return prev;
        // Source died or merged.
        const survivorId = findMergeSurvivor(prevState, nextState, sourceId);
        if (survivorId !== null) {
          return { kind: 'fleet', fleetIds: [survivorId] };
        }
        return NONE_SELECTION;
      }

      // Marquee selection (>1 fleet). Filter dead ids; preserve the
      // ascending order the producer (marquee handler) already
      // established. If the survivor list collapses to empty, clear.
      //
      // Note: a marquee that loses *some* members to a merge does NOT
      // currently re-pick up the merge survivor. The single-fleet
      // branch's "moves to survivor" rule is intentionally scoped to a
      // length-1 selection. For a marquee, the simpler "filter dead"
      // rule preserves the player's drag-box intent without forcing
      // them to re-marquee a survivor they may not have wanted in the
      // box.
      const live: FleetId[] = [];
      for (const id of prev.fleetIds) {
        if (nextById.has(id)) live.push(id);
      }
      if (live.length === 0) return NONE_SELECTION;
      if (live.length === prev.fleetIds.length) return prev;
      return { kind: 'fleet', fleetIds: live };
    }
  }
}

// A merge survivor inherits every absorbed fleet's ships under the same
// `ShipInstance.id`s (fleets.md). So if the absorbed fleet vanished
// from `nextState`, its ships are either:
//   (a) all in another fleet → that fleet is the merge survivor; or
//   (b) all dead in battle → no survivor (return null).
//
// We probe with the first ship from the prev fleet. ShipInstance.id is
// preserved by `applyBattleResult` for every survivor (only fully-empty
// fleets are removed, fleets.md), so a probe ship that survived in any
// form is recoverable in O(N+M) — N fleets in nextState, M ships per
// fleet — without threading a separate "merge map" through GalaxyState.
function findMergeSurvivor(
  prevState: GalaxyState,
  nextState: GalaxyState,
  absorbedId: FleetId,
): FleetId | null {
  const absorbed = prevState.fleets.find((f) => f.id === absorbedId);
  if (absorbed === undefined || absorbed.ships.length === 0) return null;
  // Walk the prev ship list and probe nextState; the first ship that
  // surfaces in another fleet is the survivor. Walking the ship list
  // (rather than just the first ship) is robust against the unlikely
  // case where ship[0] died in a same-tick battle but the rest were
  // merged elsewhere — extremely rare given v1's ordering (merge is
  // free and instant, battle resolves separately) but cheap to cover.
  for (const probe of absorbed.ships) {
    for (const f of nextState.fleets) {
      if (f.id === absorbedId) continue;
      for (const s of f.ships) {
        if (s.id === probe.id) return f.id;
      }
    }
  }
  return null;
}

export type SelectionReconcilerOptions = {
  readonly galaxyStore: StoreApi<GalaxyStore>;
  readonly selectionStore: StoreApi<SelectionStore>;
};

export type SelectionReconciler = {
  // Idempotent. Detaches the galaxy-store subscription. After dispose,
  // selection is no longer reconciled across ticks; the host is expected
  // to call this when tearing down the GalaxyScene (e.g. on
  // SceneManager swap to a non-galaxy scene).
  dispose(): void;
};

/**
 * Subscribe `reconcileSelection` to the galaxy store's commit signal.
 *
 * Per sessions.md, the Scheduler emits `onTickCommitted` once per
 * gate-open. In the current single-player wiring (`main.ts`), the host's
 * `clock.setSimCallback` consumes the Scheduler's routed commands,
 * computes `next = galaxyTick(prev)`, and calls `setGalaxy(next)`. The
 * galaxy store's `subscribe(listener)` fires exactly once per
 * `setGalaxy(...)`, so subscribing here is effectively the same hook as
 * "post-commit" — there is no other writer to the galaxy store in v1.
 *
 * The subscriber compares prev vs next galaxy state by reference: if
 * `next === prev` the listener is not called by Zustand at all (the
 * galaxy reducer is pass-through-on-no-change for fleets / planets, but
 * `setGalaxy(next)` always passes a fresh top-level object so the
 * subscription does fire each tick). To avoid a redundant
 * `selectionStore.set(...)` write when reconciliation produces the
 * same selection, we bail with `Object.is` on the result.
 */
export function createSelectionReconciler(
  options: SelectionReconcilerOptions,
): SelectionReconciler {
  const { galaxyStore, selectionStore } = options;

  const unsubscribe = galaxyStore.subscribe((nextStoreState, prevStoreState) => {
    const prevGalaxy = prevStoreState.galaxy;
    const nextGalaxy = nextStoreState.galaxy;
    if (prevGalaxy === nextGalaxy) return;
    const prevSelection = selectionStore.getState().selection;
    const nextSelection = reconcileSelection(prevSelection, prevGalaxy, nextGalaxy);
    if (Object.is(nextSelection, prevSelection)) return;
    selectionStore.getState().select(nextSelection);
  });

  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribe();
    },
  };
}
