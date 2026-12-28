// UI-local selection store.
//
// Per docs/galaxy-commands.md: selection is **UI-local** and is **never
// serialized to the wire**. Commands carry explicit payloads
// (`fleetIds[]`, `planetId`, …); the lockstep buffer never sees a
// "selected entity" reference. Keeping selection in a Zustand slice
// colocated with the existing galaxy store (`createGalaxyStore`) rather
// than nested under `GalaxyState` is what enforces that boundary — there
// is no `set(...)` path on this store that could leak into a
// `Command.payload` by accident.
//
// Mutual exclusion: a planet-selection and a fleet-selection are mutually
// exclusive. The discriminated union shape is what enforces it: `select({
// kind: 'planet', ... })` overwrites any prior fleet selection in one
// assignment, no merge / no "select-additionally" path. v1 panel layout is
// a single right-side overlay that reads from one selection at a time.
//
// What this module does NOT own:
//   - Marquee gesture itself — input/marquee.ts.
//   - Panel components reading the selection — src/ui.
//   - Reconciliation across committed ticks — `reconcileSelection.ts` in
//     this directory.
//
// Determinism: this module reads no wall-clock time, calls no Math.random,
// and writes nothing into `GalaxyState`. Selection is excluded from the
// per-tick replay hash by design.

import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';

import type { FleetId, PlanetId } from '@core/types';

// galaxy-commands.md — exact shape from the doc. `fleetIds` is length 1
// for a click and >1 for a marquee selection; the store does not
// enforce length here because both shapes are valid and the marquee
// gesture is the only producer of multi-id selections.
//
// Ordering invariant: the marquee handler sorts `fleetIds` ascending
// before calling `select(...)`. The reconciler preserves order on
// filter; consumers can rely on `fleetIds` being ascending without
// re-sorting.
export type Selection =
  | { readonly kind: 'none' }
  | { readonly kind: 'planet'; readonly planetId: PlanetId }
  | { readonly kind: 'fleet'; readonly fleetIds: readonly FleetId[] };

export type SelectionStoreState = {
  readonly selection: Selection;
};

export type SelectionStoreActions = {
  // Replace the current selection. Planet ↔ fleet ↔ none transitions
  // are the only intended use; per galaxy-commands.md there is no
  // additive selection in v1.
  readonly select: (next: Selection) => void;
  // Additive / subtractive single-fleet toggle (SHIFT-click). If the
  // current selection is a fleet selection containing `fleetId`, remove
  // it (collapsing to NONE_SELECTION when it was the last id); otherwise
  // add it. A planet/none selection becomes a one-fleet selection. The
  // resulting `fleetIds` stay sorted ascending so downstream command
  // payloads keep the ordering invariant. Used by both the 3D
  // SHIFT-click path (marquee handler) and the left-HUD fleet rows.
  readonly toggleFleet: (fleetId: FleetId) => void;
  // Merge `fleetIds` into the current fleet selection (SHIFT-marquee).
  // A planet/none selection is treated as an empty base, so the merge
  // result is just the new ids. Union is deduped + sorted ascending. A
  // merge that yields nothing leaves the selection untouched.
  readonly addFleets: (fleetIds: readonly FleetId[]) => void;
  // Equivalent to `select({ kind: 'none' })`. Kept as a separate action
  // because the call site intent (e.g. ESC priority chain in
  // galaxy-commands.md) reads more clearly with `clear()`.
  readonly clear: () => void;
  // Drop a single fleet id from a fleet-kind selection. No-op when the
  // current selection is not `kind: 'fleet'` or when `fleetId` isn't
  // present. Collapses to NONE_SELECTION if the resulting list is
  // empty. Used by the FleetPanel multi-select UI so the player can
  // prune a marquee selection without clearing the whole thing.
  readonly deselectFleet: (fleetId: FleetId) => void;
};

export type SelectionStore = SelectionStoreState & SelectionStoreActions;

// Module-scoped sentinel reused by `clear()` and the reconciler so a
// "no selection" emission is reference-stable. Zustand's shallow
// equality fast-path (consumers that subscribe with a selector) skips
// re-renders when the same `NONE_SELECTION` instance is set repeatedly,
// avoiding spurious panel work on a tick that didn't change selection.
export const NONE_SELECTION: Selection = { kind: 'none' };

// Shared ascending comparator. Mirrors the marquee handler's sort so
// every producer of a multi-fleet selection — marquee, SHIFT-click,
// SHIFT-marquee, HUD — emits `fleetIds` in the same canonical order.
const byFleetIdAsc = (a: FleetId, b: FleetId): number => (a < b ? -1 : a > b ? 1 : 0);

// Current fleet ids of a selection, or [] for planet/none. Lets the
// additive helpers treat "no fleet selection yet" as an empty base.
export function fleetIdsOf(selection: Selection): readonly FleetId[] {
  return selection.kind === 'fleet' ? selection.fleetIds : [];
}

// Pure SHIFT-marquee merge: union of `base` (already ascending) and
// `add`, deduped and re-sorted ascending. Exported so the marquee
// handler can compute the additive result without reaching into the
// store, and so it can be unit-tested in isolation.
export function unionFleetIds(
  base: readonly FleetId[],
  add: readonly FleetId[],
): readonly FleetId[] {
  if (add.length === 0) return base;
  const merged = new Set<FleetId>(base);
  for (const id of add) merged.add(id);
  return [...merged].sort(byFleetIdAsc);
}

// Pure SHIFT-click toggle: drop `id` if present, else add it; result
// stays ascending. Exported for the marquee handler + tests.
export function toggleFleetId(base: readonly FleetId[], id: FleetId): readonly FleetId[] {
  if (base.includes(id)) return base.filter((x) => x !== id);
  return [...base, id].sort(byFleetIdAsc);
}

// Build the post-merge `Selection` for a fleet id list — fleet-kind
// when non-empty, the shared NONE sentinel when empty. Keeps the
// "empty → none" collapse in one place for every additive path.
function fleetSelectionFrom(fleetIds: readonly FleetId[]): Selection {
  return fleetIds.length === 0 ? NONE_SELECTION : { kind: 'fleet', fleetIds };
}

export type CreateSelectionStoreOptions = {
  readonly initial?: Selection;
};

export function createSelectionStore(
  options: CreateSelectionStoreOptions = {},
): StoreApi<SelectionStore> {
  return createStore<SelectionStore>((set, get) => ({
    selection: options.initial ?? NONE_SELECTION,
    select: (next) => set({ selection: next }),
    toggleFleet: (fleetId) => {
      const base = fleetIdsOf(get().selection);
      set({ selection: fleetSelectionFrom(toggleFleetId(base, fleetId)) });
    },
    addFleets: (fleetIds) => {
      const base = fleetIdsOf(get().selection);
      const next = unionFleetIds(base, fleetIds);
      // No-op when the merge changed nothing (e.g. a SHIFT-marquee that
      // hit only already-selected or zero fleets) — keep the selection
      // reference-stable so subscribers don't re-render needlessly.
      if (next === base || next.length === base.length) return;
      set({ selection: fleetSelectionFrom(next) });
    },
    clear: () => set({ selection: NONE_SELECTION }),
    deselectFleet: (fleetId) => {
      const sel = get().selection;
      if (sel.kind !== 'fleet') return;
      const next = sel.fleetIds.filter((id) => id !== fleetId);
      if (next.length === sel.fleetIds.length) return;
      if (next.length === 0) {
        set({ selection: NONE_SELECTION });
        return;
      }
      set({ selection: { kind: 'fleet', fleetIds: next } });
    },
  }));
}

// Selector parity with the galaxy store's selectors (`selectPlanets`,
// `selectFleets`, …). Solid call-sites wrap in a `createMemo`; tests
// call with `store.getState()`.
export const selectSelection = (s: SelectionStore): Selection => s.selection;
