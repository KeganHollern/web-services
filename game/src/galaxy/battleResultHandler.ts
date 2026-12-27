// Battle-end → galaxy-state fold-back handler. See docs/architecture.md,
// Between the map and a battle.
//
// What this module is
// -------------------
// `createBattleResultHandler` builds the `onResult` callback the host
// wires onto every spawned `BattleScene`. When a `BattleScene` reaches
// its end condition (battle.md) it fires `onResult` exactly once with the
// emitted `BattleResult`; the callback:
//
//   1. Computes `next = applyBattleResult(galaxy, result)` per `core/`.
//      Survivors fold back into their original fleet by
//      `ShipInstance.id`; fleets that lost every ship are removed
//      (fleets.md invariant); garrison ships return to `Planet.garrison`;
//      the resolved `Encounter` row is removed.
//   2. Replaces the Zustand galaxy store's state with `next`. Every
//      downstream subscriber (HUD, panels, render-side observers) reads
//      the post-fold-back state from this point forward.
//   3. Calls `sceneManager.endBattle(result.encounterId)`. The
//      SceneManager disposes the BattleScene (no leaked Three.js
//      resources), removes it from the active map, and snaps the view
//      back to galaxy if the local player was spectating the now-ended
//      battle.
//
// Ownership decoupling
// --------------------
// By `applyBattleResult`'s contract, this handler does NOT touch
// `Planet.ownerId` or `Planet.captureProgress`. Ownership transitions are
// owned by the galaxy-tick capture rule. Winning the orbit fight just
// means your ships are alone in-system; the per-tick capture rule then
// translates that into ownership over time. "Win the fight, then
// immediately get pulled out before the timer completes" is a legitimate
// strategic situation, not an edge case the reducer encodes.
//
// Determinism
// -----------
// `applyBattleResult` is pure and deterministic. The store write is
// sequenced BEFORE the SceneManager call so any observer that inspects
// galaxy state from inside `endBattle` (or any music crossfade triggered
// by it) sees the post-fold-back state. The handler itself reads no
// wall-clock time and consults no RNG.

import { applyBattleResult } from '@core/applyBattleResult';
import type { BattleResult, EncounterId, GalaxyState } from '@core/types';

// Narrow contract for the SceneManager dependency — only the surface
// this module exercises, so the unit test can inject a stub without
// satisfying the full `@render/sceneManager` `SceneManager` shape (which
// pulls Three.js into the test's import graph).
export type BattleResultHandlerSceneManager = {
  endBattle(encounterId: EncounterId): BattleResult | null;
};

export type BattleResultHandlerOptions = {
  // Snapshot accessor — read at fold-back time so the handler always
  // composes against the current `GalaxyState` (the same store the host
  // updates after every `galaxyTick`).
  readonly getGalaxy: () => GalaxyState;
  // Replacement action — the Zustand store's `setGalaxy` in production;
  // a recording stub in tests.
  readonly setGalaxy: (galaxy: GalaxyState) => void;
  readonly sceneManager: BattleResultHandlerSceneManager;
  // Optional fold-back notification. Called with the applied `BattleResult`
  // AFTER the store write + `endBattle`, so any observer sees the
  // post-fold-back galaxy. The host wires this to `galaxyBus.emit(
  // 'battle-ended', …)` — the autosave subscriber's "battle end" trigger
  // (persistence.md). Kept as an injected callback (not a bus import) so the
  // handler stays decoupled from the bus singleton and unit-testable.
  readonly onBattleEnded?: (result: BattleResult) => void;
};

/**
 * Build the `onResult` callback the host wires onto every spawned
 * BattleScene. See module-header for the contract and the ownership
 * decoupling invariant.
 */
export function createBattleResultHandler(
  opts: BattleResultHandlerOptions,
): (result: BattleResult) => void {
  return (result: BattleResult): void => {
    const next = applyBattleResult(opts.getGalaxy(), result);
    opts.setGalaxy(next);
    opts.sceneManager.endBattle(result.encounterId);
    // Notify AFTER the fold-back so the autosave snapshot (read lazily by the
    // subscriber) reflects the post-battle galaxy (persistence.md).
    opts.onBattleEnded?.(result);
  };
}
