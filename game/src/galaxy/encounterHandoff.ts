// Bus subscriber that turns each `encounter-spawned` galaxy event into a
// concrete battle handoff.
//
// The steps (architecture.md, Between the map and a battle):
//   1. Galaxy reducer mints the `Encounter` (deterministic id + battleSeed)
//      as a pure function of `GalaxyState` (see `tick.ts`'s
//      `detectEncounters`).
//   2. Host fans the resulting `EncounterSpawnedEvent` onto `galaxyBus`.
//   3. This subscriber calls `core/seedBattle` to derive the `BattleConfig`
//      and `SceneManager.spawnBattle(config, encounter.id)` to instantiate
//      the concurrent `BattleScene`.
//
// Because step 1 is pure and bit-identical on every peer, the handoff
// here produces an identical `BattleConfig` and an identical
// `EncounterId` on every peer with no extra synchronization. The
// SceneManager owns the battle's lifecycle from here; `applyBattleResult`
// folds survivors back into galaxy state and removes the encounter row when
// the battle ends.
//
// Determinism: the bus event carries only the `Encounter` row from the
// reducer's output — the `getGalaxy` snapshot used by `seedBattle` is
// `GalaxyState` after the tick that minted the encounter, so every peer
// computes the same `BattleConfig`. The bootstrap reads no wall-clock
// time and consults no RNG; it is a thin glue layer.

import { seedBattle } from '@core/seedBattle';
import type { BattleConfig, EncounterId, GalaxyState } from '@core/types';

import { galaxyBus, type EncounterSpawnedEvent } from './bus';

// Narrow contract for the SceneManager dependency — only the surface
// this module exercises, so the unit test (and future post-v1 SceneManager
// alternates) can inject a stub without satisfying the full
// `@render/sceneManager` `SceneManager` shape.
export type EncounterHandoffSceneManager = {
  spawnBattle(config: BattleConfig, encounterId?: EncounterId): EncounterId;
  hasBattle(encounterId: EncounterId): boolean;
};

export type EncounterHandoffOptions = {
  readonly sceneManager: EncounterHandoffSceneManager;
  // Snapshot accessor — must return the post-tick `GalaxyState`
  // (i.e. the same snapshot whose `encounters` array contains the
  // new `Encounter`). The host's SimAdapter writes the store BEFORE
  // emitting the event, so reading from the store inside this
  // getter satisfies that contract.
  readonly getGalaxy: () => GalaxyState;
};

export type EncounterHandoff = {
  dispose(): void;
};

/**
 * Subscribe to `galaxyBus`'s `'encounter-spawned'` event and hand each
 * spawned encounter off to the supplied SceneManager. Idempotent — a
 * second bootstrap before disposal returns a handle to the existing
 * subscription, matching `bootstrapFleetsMetLogger`'s former behaviour
 * so the call site (main.ts) does not have to track whether bootstrap
 * has already run for the current scene mode.
 *
 * Defensive: if the SceneManager already has a battle running for the
 * encounter id, the bootstrap silently skips the duplicate spawn rather
 * than throwing. This can happen if the bus emits two
 * `encounter-spawned` events for the same encounter (a bug elsewhere)
 * or if a future call site replays events — we'd rather no-op than
 * abort the host.
 */
export function bootstrapEncounterHandoff(opts: EncounterHandoffOptions): EncounterHandoff {
  const handler = (event: EncounterSpawnedEvent): void => {
    const { encounter } = event;
    if (opts.sceneManager.hasBattle(encounter.id)) return;
    const config = seedBattle(opts.getGalaxy(), encounter);
    opts.sceneManager.spawnBattle(config, encounter.id);
  };
  galaxyBus.on('encounter-spawned', handler);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      galaxyBus.off('encounter-spawned', handler);
    },
  };
}
