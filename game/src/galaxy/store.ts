// Zustand store for the galaxy layer (architecture.md, The state). Owns the
// canonical `GalaxyState` plus the wall-clock time multiplier that the player
// toggles via the time-control bar (pause / 1× / 2× / 4×; the 0.2× debug step
// is exposed by `clock.ts` for slow-mo replay tracing).
//
// Why vanilla Zustand (not the React import):
//   The HUD framework is Solid. `zustand/vanilla` exposes `createStore`
//   returning a `StoreApi` that Solid components subscribe to via
//   `createEffect` + `store.subscribe`. The React import would pull a
//   hooks-only API that doesn't compose with Solid. The store and selectors
//   are also Node-friendly (no DOM, no browser globals) so unit tests can
//   exercise them under Vitest's default Node environment.
//
// Scope:
//   - `createGalaxyStore(initial)` — constructs a `StoreApi` over `{ galaxy,
//     timeMultiplier }` plus two replacement actions (`setGalaxy`,
//     `setTimeMultiplier`). The reducers (tick.ts) are pure functions outside
//     the store; the host writes their result with these actions.
//   - Selector functions: `selectPlanets`, `selectFleets`, `selectFactions`,
//     `selectTick`, `selectTimeMultiplier`. Selectors are typed against
//     `GalaxyStore` so a future reorganisation of the store shape (e.g.
//     nesting GalaxyState under a `sim` key) only requires editing this file.

import { createStore } from 'zustand/vanilla';
import type { StoreApi } from 'zustand/vanilla';

import type { SpeedMultiplier } from '@core/clock';
import type { Faction, Fleet, GalaxyState, Planet } from '@core/types';

export const DEFAULT_TIME_MULTIPLIER: SpeedMultiplier = 1;

export type GalaxyStoreState = {
  readonly galaxy: GalaxyState;
  readonly timeMultiplier: SpeedMultiplier;
};

export type GalaxyStoreActions = {
  // Replace the entire `GalaxyState`. The galaxy reducer is a pure
  // function; the host wires it up by computing `next = reduce( prev,
  // command)` and calling `setGalaxy(next)` from the Scheduler-driven tick
  // handler. Replacing wholesale (rather than per-field merges) keeps the
  // store's per-tick invariant trivially aligned with the determinism
  // contract — every peer sets the same object every tick.
  readonly setGalaxy: (next: GalaxyState) => void;
  // Time multiplier is owned by the host in MP (galaxy-commands.md); a
  // `TimeControlCommand` round-trips through the Session and the host
  // calls this on commit. SP can call directly.
  readonly setTimeMultiplier: (next: SpeedMultiplier) => void;
};

export type GalaxyStore = GalaxyStoreState & GalaxyStoreActions;

export type CreateGalaxyStoreOptions = {
  readonly galaxy: GalaxyState;
  readonly timeMultiplier?: SpeedMultiplier;
};

export function createGalaxyStore(options: CreateGalaxyStoreOptions): StoreApi<GalaxyStore> {
  return createStore<GalaxyStore>((set) => ({
    galaxy: options.galaxy,
    timeMultiplier: options.timeMultiplier ?? DEFAULT_TIME_MULTIPLIER,
    setGalaxy: (next) => set({ galaxy: next }),
    setTimeMultiplier: (next) => set({ timeMultiplier: next }),
  }));
}

// ---- Selectors ---------------------------------------------------------
// Plain functions of the store snapshot. Solid call-sites wrap them in a
// `createMemo`; tests call them with `store.getState()`.

export const selectPlanets = (s: GalaxyStore): readonly Planet[] => s.galaxy.planets;
export const selectFleets = (s: GalaxyStore): readonly Fleet[] => s.galaxy.fleets;
export const selectFactions = (s: GalaxyStore): readonly Faction[] => s.galaxy.factions;
export const selectTick = (s: GalaxyStore): number => s.galaxy.tick;
export const selectTimeMultiplier = (s: GalaxyStore): SpeedMultiplier => s.timeMultiplier;
