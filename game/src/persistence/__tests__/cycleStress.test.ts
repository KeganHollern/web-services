// @vitest-environment node
//
// save/load cycle stress. The existing suites each prove a SINGLE round-trip is
// faithful; this drives the REAL `db.ts` engine (saveGame / loadGame over an
// in-memory SaveStore seam) through 10 back-to-back cycles of a mid-game state
// that carries two active battles, feeding each load's output back in as the
// next save's input. It asserts two things across the whole chain:
//
//   1. No drift / corruption — every cycle's loaded `payload` + `activeBattles`
//      deep-equal the original snapshot. A codec that dropped, reordered, or
//      re-typed any field would diverge by cycle 2 at the latest.
//   2. Resume determinism survives the cycling — after the 10th load, spinning
//      fresh Sessions over the restored battles and ticking once reproduces the
//      same hash as a never-cycled baseline ticked once (persistence.md, held
//      over the repeated round-trip).

import { describe, expect, test } from 'vitest';

import { fnv1a64Hex } from '@core/replay/hash';
import { createClock, type Clock } from '@core/clock';
import { seedArmistice } from '@core/scenarios/index';
import { deriveBattleSeed } from '@core/seedBattle';
import type {
  BattleConfig,
  Encounter,
  EncounterId,
  FactionId,
  GalaxyState,
  ShipClassId,
  ShipInstance,
} from '@core/types';

import { createBattleScene, type BattleScene } from '@battle/scene';
import { galaxyTick } from '@galaxy/tick';

import { saveGame, loadGame, type SaveStore } from '../db';
import type { StoredRecord } from '../codec';
import { serializeBattleWorld } from '../battleCodec';
import { collectActiveBattles, rehydrateActiveBattles, type ActiveBattleSource } from '../resume';
import type { SavedBattle, SavedGame } from '../types';

// -----------------------------------------------------------------------------
// In-memory store seam (one Map; each method is one "transaction")
// -----------------------------------------------------------------------------

function createMemStore(): SaveStore {
  const backing = new Map<string, StoredRecord>();
  return {
    get: (slot) => Promise.resolve(backing.get(slot)),
    list: () =>
      Promise.resolve([...backing.entries()].map(([slotId, record]) => ({ slotId, record }))),
    put: (slot, record) => {
      backing.set(slot, record);
      return Promise.resolve();
    },
    delete: (slot) => {
      backing.delete(slot);
      return Promise.resolve();
    },
  };
}

// -----------------------------------------------------------------------------
// Mid-game scenario: a galaxy with two active encounters + two live battles
// -----------------------------------------------------------------------------

const HP_BY_CLASS: Record<ShipClassId, number> = { frigate: 80, cruiser: 240, destroyer: 800 };

function ship(id: string, shipClass: ShipClassId, xp = 0): ShipInstance {
  return {
    id,
    shipClass,
    hp: { current: HP_BY_CLASS[shipClass], max: HP_BY_CLASS[shipClass] },
    xp,
  };
}

function battleFaction(id: FactionId, prefix: string, n: number) {
  const ships: ShipInstance[] = [];
  for (let i = 0; i < n; i++) {
    const cls: ShipClassId = i % 3 === 0 ? 'frigate' : i % 3 === 1 ? 'cruiser' : 'destroyer';
    ships.push(ship(`${prefix}-${i.toString().padStart(2, '0')}`, cls, (i % 2) + 1));
  }
  return { id, ships };
}

function makeConfig(seed: number, n: number): BattleConfig {
  return {
    seed,
    factions: [battleFaction('charter', 'e', n), battleFaction('marshalate', 'r', n)],
    systemContext: {
      hazards: [],
      bounds: { min: { x: -500, y: -500, z: -500 }, max: { x: 500, y: 500, z: 500 } },
    },
  };
}

function newClock(): Clock {
  return createClock({ now: () => 0, schedule: () => {}, tickHz: 100 });
}

// Insertion-order-independent digest over the id-sorted serialized form — two
// byte-identical battle worlds hash equal regardless of miniplex bucket order.
function battleStateHash(scene: BattleScene): string {
  return fnv1a64Hex(JSON.stringify(serializeBattleWorld(scene.world)));
}

type Scenario = {
  galaxy: GalaxyState;
  encounters: [Encounter, Encounter];
  scenes: [BattleScene, BattleScene];
  sources: ActiveBattleSource[];
};

function buildScenario(ticksA: number, ticksB: number): Scenario {
  const base = seedArmistice(0x1234, 'charter', 'marshalate');
  const encA: Encounter = {
    id: 'enc-north' as EncounterId,
    systemId: 'sys-north',
    participants: ['charter', 'marshalate'],
    startedAtTick: 5,
    battleSeed: deriveBattleSeed(base.rngSeed, 'enc-north'),
  };
  const encB: Encounter = {
    id: 'enc-south' as EncounterId,
    systemId: 'sys-south',
    participants: ['charter', 'marshalate'],
    startedAtTick: 8,
    battleSeed: deriveBattleSeed(base.rngSeed, 'enc-south'),
  };
  const galaxy: GalaxyState = { ...base, encounters: [encA, encB] };

  const sceneA = createBattleScene({ config: makeConfig(encA.battleSeed, 8), clock: newClock() });
  const sceneB = createBattleScene({ config: makeConfig(encB.battleSeed, 8), clock: newClock() });
  for (let t = 0; t < ticksA; t++) sceneA.tick(t);
  for (let t = 0; t < ticksB; t++) sceneB.tick(t);

  const sources: ActiveBattleSource[] = [
    {
      encounterId: encA.id,
      battleSeed: encA.battleSeed,
      world: sceneA.world,
      getCurrentTick: () => sceneA.getCurrentTick(),
    },
    {
      encounterId: encB.id,
      battleSeed: encB.battleSeed,
      world: sceneB.world,
      getCurrentTick: () => sceneB.getCurrentTick(),
    },
  ];

  return { galaxy, encounters: [encA, encB], scenes: [sceneA, sceneB], sources };
}

// -----------------------------------------------------------------------------

const SLOT = 'stress-slot';
const HOST: FactionId = 'charter';
const FIXED_MS = 1_700_000_000_000; // pinned so each cycle's envelope is identical

describe('save/load cycle stress (10× round-trip without corruption)', () => {
  test('10 back-to-back save→load cycles never drift from the original mid-game state', async () => {
    const store = createMemStore();
    const { galaxy: original, sources, scenes } = buildScenario(30, 18);
    const originalBattles = collectActiveBattles(sources);
    expect(originalBattles).toHaveLength(2);

    // Feed each load's output back as the next save's input. A faithful codec
    // keeps every cycle byte-identical to the first snapshot.
    let galaxy: GalaxyState = original;
    let battles: readonly SavedBattle[] = originalBattles;
    let lastSave: SavedGame | undefined;

    for (let cycle = 0; cycle < 10; cycle++) {
      await saveGame(SLOT, galaxy, battles, HOST, { store, nowMs: FIXED_MS });
      const res = await loadGame(SLOT, { store });

      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(`cycle ${cycle}: load failed with ${res.error.kind}`);

      // No drift on ANY cycle — galaxy payload and every battle world match the
      // original snapshot exactly (not just the previous cycle's output).
      expect(res.save.payload).toEqual(original);
      expect(res.save.activeBattles).toEqual(originalBattles);
      expect(res.save.savedAtTick).toBe(original.tick);
      expect(res.save.hostFactionId).toBe(HOST);

      galaxy = res.save.payload;
      battles = res.save.activeBattles;
      lastSave = res.save;
    }

    // The chain's final state is still bit-identical to where it started.
    expect(galaxy).toEqual(original);
    expect(battles).toEqual(originalBattles);

    // --- Resume determinism survives the 10× cycling (persistence.md). ---
    // Baseline: tick the never-cycled galaxy + battle worlds once more.
    const galaxyBaseline = galaxyTick(original).next;
    const nextTickA = scenes[0]!.getCurrentTick() + 1;
    const nextTickB = scenes[1]!.getCurrentTick() + 1;
    scenes[0]!.tick(nextTickA);
    scenes[1]!.tick(nextTickB);
    const baselineHashA = battleStateHash(scenes[0]!);
    const baselineHashB = battleStateHash(scenes[1]!);

    // Resumed from the 10th load: fresh Sessions over the restored battles.
    const resumed = rehydrateActiveBattles(lastSave!, { clock: newClock() });
    const reA = resumed.get('enc-north' as EncounterId)!;
    const reB = resumed.get('enc-south' as EncounterId)!;
    expect(reA.getCurrentTick()).toBe(30 - 1);
    expect(reB.getCurrentTick()).toBe(18 - 1);
    reA.tick(nextTickA);
    reB.tick(nextTickB);

    expect(galaxyTick(galaxy).next).toEqual(galaxyBaseline);
    expect(battleStateHash(reA)).toBe(baselineHashA);
    expect(battleStateHash(reB)).toBe(baselineHashB);

    for (const scene of [...scenes, reA, reB]) scene.dispose();
  });

  test('the stored blob is byte-identical on every cycle (pinned savedAtMs)', async () => {
    const store = createMemStore();
    const { galaxy, sources, scenes } = buildScenario(24, 24);
    let battles: readonly SavedBattle[] = collectActiveBattles(sources);

    const blobs: string[] = [];
    let state = galaxy;
    for (let cycle = 0; cycle < 10; cycle++) {
      await saveGame(SLOT, state, battles, HOST, { store, nowMs: FIXED_MS });
      const record = await store.get(SLOT);
      expect(record).toBeDefined();
      blobs.push(record!.blob);

      const res = await loadGame(SLOT, { store });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      state = res.save.payload;
      battles = res.save.activeBattles;
    }

    // Every serialized envelope is identical — the round-trip introduces no
    // field reordering, no precision loss, no creeping metadata.
    for (const blob of blobs) expect(blob).toBe(blobs[0]);

    for (const scene of scenes) scene.dispose();
  });
});
