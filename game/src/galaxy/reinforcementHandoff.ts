// Bus subscriber that turns each `reinforcement-arrived` galaxy event into a
// concrete `BattleScene.addReinforcement(...)` call on the running battle
// for that encounter. Sibling of `encounterHandoff.ts`.
//
// How reinforcements work (battle.md, The start):
//   1. Galaxy reducer detects a fleet that newly docked at a system with a
//      pre-existing `Encounter` whose participants include the fleet's
//      faction (see `tick.ts`'s `detectReinforcements`) and emits a
//      `ReinforcementArrivedEvent` carrying the encounter id, faction id,
//      arrival tick (used as the deterministic-spawn RNG salt), and the
//      arriving ship instances (with `hp.current` preserved from the
//      pre-transit fleet state per fleets.md).
//   2. Host fans the event onto `galaxyBus`.
//   3. This subscriber finds the matching `ManagedBattleScene` via
//      `SceneManager.getBattle(encounterId)` and calls
//      `addReinforcement(factionId, ships, arrivalTick)`. The
//      BattleScene's spawn helper places the new entities deterministically
//      on the faction's bounds-edge face with heading toward origin, full
//      cooldown, and `hp.current` carried over from `ShipInstance.hp`.
//
// Because step 1 is pure and bit-identical on every peer, the handoff
// here produces identical battle-world entity additions on every peer
// with no extra synchronization. The SceneManager owns the battle's
// lifecycle; `applyBattleResult` folds reinforcement survivors back into
// their original fleet by the same structural rule that handles
// encounter-spawn participants — the reinforcement fleet is now docked at
// the encounter's system as a participant faction.
//
// Defensive behavior:
//   - If the encounter no longer has a running battle (e.g. the battle
//     ended this same tick before the reinforcement bridge fired), the
//     subscriber silently no-ops. The reinforcement fleet remains docked
//     at the encounter's system; `applyBattleResult` ran against the
//     pre-arrival battle world and folded only the in-battle ships, but
//     the structural rule treats the reinforcement fleet as "in battle"
//     and walks its ships through `survivorById` — ships not in the
//     survivor map are dropped. This is a known v1 edge case (the
//     reinforcement arrives one tick too late to participate AND its
//     fleet is removed); future polish can extend `BattleResult` with
//     a "newly-arrived" survivor channel, but the test acceptance
//     scenarios stay well clear of this boundary.
//   - A duplicate event for the same encounter / fleet / arrivalTick
//     would double-add ships to the battle world. The event source
//     (`galaxyTick`) is itself pure and deterministic and emits each
//     arrival exactly once per tick, so duplicates can only originate
//     from a buggy upstream replay; we don't double-defend here.
//
// Determinism: the bus event carries every input `addReinforcement`
// needs (factionId, ships, arrivalTick). The bridge reads no wall-clock
// time and consults no RNG; the `addReinforcement` call inside the
// `BattleScene` is itself deterministic from `(battleSeed, arrivalTick,
// shipInstanceId)`.

import type { EncounterId, FactionId, ShipInstance } from '@core/types';

import { galaxyBus, type ReinforcementArrivedEvent } from './bus';

// Narrow contract for the SceneManager dependency — only the surface this
// module exercises, so the unit test (and future post-v1 SceneManager
// alternates) can inject a stub without satisfying the full
// `@render/sceneManager` `SceneManager` shape (which pulls Three.js).
export type ReinforcementHandoffSceneManager = {
  getBattle(encounterId: EncounterId): {
    addReinforcement(
      factionId: FactionId,
      ships: readonly ShipInstance[],
      arrivalTick: number,
    ): void;
  } | null;
};

export type ReinforcementHandoffOptions = {
  readonly sceneManager: ReinforcementHandoffSceneManager;
};

export type ReinforcementHandoff = {
  dispose(): void;
};

/**
 * Subscribe to `galaxyBus`'s `'reinforcement-arrived'` event and route
 * each event into the matching `BattleScene.addReinforcement(...)` via
 * the supplied SceneManager. Idempotent dispose; multiple bootstraps
 * before dispose stack additional subscribers (match
 * `bootstrapEncounterHandoff`'s contract — the bootstrap is a thin glue,
 * not a singleton owner).
 *
 * Defensive: if no battle is running for the event's `encounterId`
 * (typically because the battle ended this same tick or never spawned),
 * the handler silently no-ops. See module-header for the edge-case
 * discussion.
 */
export function bootstrapReinforcementHandoff(
  opts: ReinforcementHandoffOptions,
): ReinforcementHandoff {
  const handler = (event: ReinforcementArrivedEvent): void => {
    const battle = opts.sceneManager.getBattle(event.encounterId);
    if (battle === null) return;
    battle.addReinforcement(event.factionId, event.ships, event.arrivalTick);
  };
  galaxyBus.on('reinforcement-arrived', handler);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      galaxyBus.off('reinforcement-arrived', handler);
    },
  };
}
