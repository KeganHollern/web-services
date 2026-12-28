// Resume composition (persistence.md, Running battles).
//
// Two halves of the mid-battle save story:
//   - `collectActiveBattles` — snapshot every running `BattleScene` world into
//     the `SavedBattle[]` the envelope carries (one row per active encounter).
//   - `rehydrateActiveBattles` — spin a FRESH `BattleScene` (and thus a fresh
//     `Session`, sessions.md) over each restored world, reconstructed with the
//     same `battleSeed` + `currentTick` the snapshot recorded.
//
// The galaxy half needs no help here: `GalaxyState` is plain serializable data
// that round-trips through the JSON envelope untouched (codec.ts), and a loaded
// save spins a fresh galaxy `Session` over it (lobby `bootstrapSession`). This
// module owns only the battle-world half — the part with a live miniplex world
// behind it.
//
// In-flight command buffers are intentionally NOT carried (persistence.md,
// sessions.md): each reconstructed scene's Session starts with an empty buffer,
// exactly as a fresh session would.

import { defaultBattleSystemContext } from '@core/balance';
import type { BattleConfig, BattleConfigFaction, Encounter, EncounterId } from '@core/types';

import { createBattleScene, type BattleScene, type BattleSceneOptions } from '@battle/scene';
import type { Clock } from '@core/clock';

import { rehydrateBattleWorld, serializeBattleWorld } from './battleCodec';
import type { BattleWorld } from '@battle/world';
import type { SavedBattle, SavedGame } from './types';

// -----------------------------------------------------------------------------
// Collect (live BattleScenes → SavedBattle[])
// -----------------------------------------------------------------------------

// The minimal view of an active battle this module needs to snapshot it. A
// running `BattleScene` satisfies it directly (`world` + `getCurrentTick`); the
// caller supplies the `encounterId` it spawned the scene under and the
// `battleSeed` from the matching `Encounter` row.
export type ActiveBattleSource = {
  readonly encounterId: EncounterId;
  readonly battleSeed: number;
  readonly world: BattleWorld;
  getCurrentTick(): number;
};

/**
 * Snapshot every active battle into `SavedBattle[]` (persistence.md). Rows
 * are emitted sorted by `encounterId` ascending so the saved order is
 * deterministic regardless of the source's iteration order (the determinism
 * contract forbids leaning on Map insertion order).
 */
export function collectActiveBattles(sources: readonly ActiveBattleSource[]): SavedBattle[] {
  return [...sources]
    .sort((a, b) => (a.encounterId < b.encounterId ? -1 : a.encounterId > b.encounterId ? 1 : 0))
    .map((src) => {
      const { entities, nextEntityId } = serializeBattleWorld(src.world);
      return {
        encounterId: src.encounterId,
        battleSeed: src.battleSeed,
        currentTick: src.getCurrentTick(),
        entities,
        nextEntityId,
      };
    });
}

// -----------------------------------------------------------------------------
// Rehydrate (SavedGame → fresh BattleScenes)
// -----------------------------------------------------------------------------

// Pass-through knobs the host forwards to each reconstructed `BattleScene`.
// `clock` is required (the scene's Session subscribes it); the rest mirror
// `BattleSceneOptions` so the resumed scenes behave like freshly-spawned ones.
export type RehydrateBattleDeps = Pick<
  BattleSceneOptions,
  'inputDelay' | 'attachRender' | 'factionStatus' | 'isPaused'
> & {
  readonly clock: Clock;
  // Per-encounter result sink (battle.md). Same role as
  // `BattleSceneOptions.onResult`, but keyed by encounter so one host callback
  // can route every resumed battle's result.
  readonly onResult?: (
    encounterId: EncounterId,
    result: Parameters<NonNullable<BattleSceneOptions['onResult']>>[0],
  ) => void;
};

/**
 * Reconstruct one `BattleScene` from a `SavedBattle` + its `Encounter` row
 * (persistence.md). The scene runs over a freshly-rehydrated world (same
 * entities, ids, and id counter) and is stamped with `battleSeed` (as
 * `config.seed`), `currentTick` (as `startTick`), and the encounter's
 * `startedAtTick`. `config.factions` carries the participant ids with EMPTY
 * ship lists: the world is already populated, so `materializeBattle` is
 * skipped, but the participant list still drives end-condition detection and
 * reinforcement-edge mapping.
 */
export function rehydrateBattleScene(
  saved: SavedBattle,
  encounter: Encounter,
  deps: RehydrateBattleDeps,
): BattleScene {
  if (encounter.battleSeed !== saved.battleSeed) {
    // decodeBlob already rejects this as `corrupt`; guard defensively in case a
    // caller hands us a hand-built (non-decoded) save.
    throw new Error(
      `rehydrateBattleScene: battleSeed mismatch for '${saved.encounterId}' ` +
        `(${saved.battleSeed} vs encounter ${encounter.battleSeed})`,
    );
  }

  const factions: BattleConfigFaction[] = encounter.participants.map((id) => ({
    id,
    ships: [],
  }));
  const config: BattleConfig = {
    seed: saved.battleSeed,
    factions,
    systemContext: { ...defaultBattleSystemContext, systemId: encounter.systemId },
  };

  const world = rehydrateBattleWorld({
    entities: saved.entities,
    nextEntityId: saved.nextEntityId,
  });

  const onResult = deps.onResult;
  return createBattleScene({
    config,
    clock: deps.clock,
    encounterId: saved.encounterId,
    startTick: saved.currentTick,
    startedAtTick: encounter.startedAtTick,
    initialWorld: world,
    inputDelay: deps.inputDelay,
    attachRender: deps.attachRender,
    factionStatus: deps.factionStatus,
    isPaused: deps.isPaused,
    onResult: onResult === undefined ? undefined : (result) => onResult(saved.encounterId, result),
  });
}

/**
 * Reconstruct ALL active battles in a loaded save (persistence.md). Joins each
 * `SavedBattle` to its `Encounter` row in `save.payload.encounters` and builds
 * a fresh `BattleScene` per row. Returns a map keyed by encounter id so the
 * host can register them with its SceneManager.
 */
export function rehydrateActiveBattles(
  save: SavedGame,
  deps: RehydrateBattleDeps,
): Map<EncounterId, BattleScene> {
  const encounterById = new Map<EncounterId, Encounter>();
  for (const enc of save.payload.encounters) encounterById.set(enc.id, enc);

  const scenes = new Map<EncounterId, BattleScene>();
  // Reconstruct in encounter-id order — deterministic, matches the SceneManager
  // fan-out order (render/sceneManager.ts) the host will register them under.
  const sorted = [...save.activeBattles].sort((a, b) =>
    a.encounterId < b.encounterId ? -1 : a.encounterId > b.encounterId ? 1 : 0,
  );
  for (const saved of sorted) {
    const encounter = encounterById.get(saved.encounterId);
    if (encounter === undefined) {
      throw new Error(
        `rehydrateActiveBattles: SavedBattle '${saved.encounterId}' has no matching encounter`,
      );
    }
    scenes.set(saved.encounterId, rehydrateBattleScene(saved, encounter, deps));
  }
  return scenes;
}
