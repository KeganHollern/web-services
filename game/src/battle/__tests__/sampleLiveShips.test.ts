// @vitest-environment node
//
// UX (live fleet HP in galaxy view) — `BattleScene.sampleLiveShips` is the
// presentation-only read the galaxy HUD overlays onto fleets/garrisons
// while a battle is ongoing. It must:
//   - return every linked live ship keyed by its `ShipInstanceId`
//   - be `ShipInstanceId`-ascending (stable order for the overlay)
//   - exclude `hp.current <= 0` ships (mid-removal safety)
//   - exclude ships with no `shipInstanceLink` (debug-spawned, no galaxy
//     counterpart to fold back into)
//
// No sim ticking needed: entities are injected directly via `addShipEntity`
// and the sample is read off the static world.

import { describe, expect, test } from 'vitest';

import { createClock } from '@core/clock';
import type { BattleConfig, FactionId } from '@core/types';

import { addShipEntity } from '../spawn';
import { createBattleScene, type BattleScene } from '../scene';

function emptyParticipantsConfig(participants: readonly FactionId[]): BattleConfig {
  return {
    seed: 0xfeed,
    factions: participants.map((id) => ({ id, ships: [] })),
    systemContext: {
      hazards: [],
      bounds: {
        min: { x: -500, y: -500, z: -500 },
        max: { x: 500, y: 500, z: 500 },
      },
    },
  };
}

function addFrigate(
  scene: BattleScene,
  args: {
    factionId: FactionId;
    hp: { current: number; max: number };
    shipInstanceId?: string;
  },
): void {
  addShipEntity(scene.world, {
    factionId: args.factionId,
    shipClass: 'frigate',
    position: { x: 0, y: 0, z: 0 },
    heading: { x: 1, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    hp: args.hp,
    shipInstanceId: args.shipInstanceId,
  });
}

describe('BattleScene.sampleLiveShips', () => {
  test('returns linked live ships id-ascending, excluding dead + unlinked', () => {
    const clock = createClock({ now: () => 0, schedule: () => {} });
    const scene = createBattleScene({
      config: emptyParticipantsConfig(['charter', 'marshalate']),
      clock,
      encounterId: 'enc-1',
      startedAtTick: 0,
    });

    // Inserted out of id order to prove the sort wins over insertion order.
    addFrigate(scene, {
      factionId: 'charter',
      hp: { current: 50, max: 80 },
      shipInstanceId: 's-2',
    });
    addFrigate(scene, {
      factionId: 'marshalate',
      hp: { current: 80, max: 80 },
      shipInstanceId: 's-1',
    });
    // Dead — excluded.
    addFrigate(scene, {
      factionId: 'charter',
      hp: { current: 0, max: 80 },
      shipInstanceId: 's-3',
    });
    // Unlinked (no shipInstanceId) — excluded (no galaxy counterpart).
    addFrigate(scene, { factionId: 'marshalate', hp: { current: 40, max: 80 } });

    const sample = scene.sampleLiveShips();

    expect(sample).toEqual([
      { id: 's-1', current: 80, max: 80 },
      { id: 's-2', current: 50, max: 80 },
    ]);

    scene.dispose();
  });

  test('empty world yields empty sample', () => {
    const clock = createClock({ now: () => 0, schedule: () => {} });
    const scene = createBattleScene({
      config: emptyParticipantsConfig(['charter', 'marshalate']),
      clock,
      encounterId: 'enc-2',
      startedAtTick: 0,
    });
    expect(scene.sampleLiveShips()).toEqual([]);
    scene.dispose();
  });
});
