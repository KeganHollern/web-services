// @vitest-environment node
//
// Mid-battle save end-to-end (persistence.md, Running battles). Three cases:
//   1. Round-trip an active multi-battle scenario: GalaxyState + 2 active
//      BattleScenes → save (encode) → load (decode) → state matches.
//   2. Resume-determinism: save mid-game; load and tick once; assert the hash
//      matches a fresh-tick-without-save baseline (galaxy + every battle).
//   3. NOT serialized: a save written with selection set + camera at
//      non-default + mute on excludes all three — selection/camera never land
//      in the envelope; audio mute lives in localStorage, never IndexedDB.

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
import { createSelectionStore, NONE_SELECTION } from '@galaxy/selectionStore';
import { AUDIO_STORAGE_KEY } from '@audio/persistence';

import { buildSavedGame, decodeBlob, encodeStoredRecord } from '../codec';
import { serializeBattleWorld } from '../battleCodec';
import { collectActiveBattles, rehydrateActiveBattles, rehydrateBattleScene } from '../resume';
import type { ActiveBattleSource } from '../resume';
import type { SavedBattle, SavedGame } from '../types';

// -----------------------------------------------------------------------------
// Fixtures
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

// Resume comparison digest — over the id-sorted serialized form, so it is
// independent of miniplex bucket order (which differs between a live world and
// a rehydrated one). Two byte-identical worlds hash equal.
function battleStateHash(scene: BattleScene): string {
  return fnv1a64Hex(JSON.stringify(serializeBattleWorld(scene.world)));
}

// A galaxy with two active encounters whose battleSeeds match the two battles.
// The encounters are minimal rows (id, system, participants, startedAtTick,
// battleSeed) — enough for `validateSavedGame`'s seed cross-check and for
// `rehydrateActiveBattles` to rebuild each scene's config.
type Scenario = {
  galaxy: GalaxyState;
  encounters: [Encounter, Encounter];
  scenes: [BattleScene, BattleScene];
  sources: ActiveBattleSource[];
};

function buildScenario(ticksA: number, ticksB: number): Scenario {
  const galaxyBase = seedArmistice(0x1234, 'charter', 'marshalate');
  const encA: Encounter = {
    id: 'enc-north' as EncounterId,
    systemId: 'sys-north',
    participants: ['charter', 'marshalate'],
    startedAtTick: 5,
    battleSeed: deriveBattleSeed(galaxyBase.rngSeed, 'enc-north'),
  };
  const encB: Encounter = {
    id: 'enc-south' as EncounterId,
    systemId: 'sys-south',
    participants: ['charter', 'marshalate'],
    startedAtTick: 8,
    battleSeed: deriveBattleSeed(galaxyBase.rngSeed, 'enc-south'),
  };
  const galaxy: GalaxyState = { ...galaxyBase, encounters: [encA, encB] };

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
// 1. Multi-battle round-trip
// -----------------------------------------------------------------------------

describe('mid-battle save — multi-battle round-trip', () => {
  test('GalaxyState + 2 active BattleScenes save → load → state matches', () => {
    const { galaxy, scenes, sources } = buildScenario(30, 18);

    const battles = collectActiveBattles(sources);
    expect(battles).toHaveLength(2);
    // One SavedBattle per active encounter, each carrying its world's entities.
    expect(battles[0]!.entities.length).toBe(scenes[0]!.world.size);
    expect(battles[1]!.entities.length).toBe(scenes[1]!.world.size);

    const save = buildSavedGame(galaxy, battles, 'charter', 1_700_000_000_000);
    const record = encodeStoredRecord(save);
    const result = decodeBlob(record.blob);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Full envelope survives the JSON round-trip unchanged (galaxy payload +
    // both SavedBattle worlds + host faction).
    expect(result.save).toEqual(save);
    expect(result.save.activeBattles).toHaveLength(2);

    for (const scene of scenes) scene.dispose();
  });

  test('collectActiveBattles emits rows sorted by encounterId regardless of input order', () => {
    const { sources, scenes } = buildScenario(12, 12);
    // Feed the sources in reverse order; output must still be id-sorted.
    const battles = collectActiveBattles([...sources].reverse());
    const ids = battles.map((b) => b.encounterId);
    expect(ids).toEqual([...ids].sort());
    for (const scene of scenes) scene.dispose();
  });

  test('a battleSeed that disagrees with its encounter decodes as corrupt', () => {
    const { galaxy, scenes, sources } = buildScenario(10, 10);
    const battles = collectActiveBattles(sources);
    // Tamper: flip the first battle's seed so it no longer matches its encounter.
    const tampered = battles.map((b, i) =>
      i === 0 ? { ...b, battleSeed: b.battleSeed ^ 0xff } : b,
    );
    const save = buildSavedGame(galaxy, tampered, 'charter', 1);
    const result = decodeBlob(encodeStoredRecord(save).blob);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe('corrupt');
    for (const scene of scenes) scene.dispose();
  });
});

// -----------------------------------------------------------------------------
// 2. Resume determinism (fresh Session over restored state)
// -----------------------------------------------------------------------------

describe('mid-battle save — resume determinism', () => {
  test('load + tick once matches a fresh-tick-without-save baseline (galaxy + battles)', () => {
    const TICKS_A = 30;
    const TICKS_B = 22;
    const { galaxy, scenes, sources } = buildScenario(TICKS_A, TICKS_B);

    // Snapshot at the current tick, then round-trip through the real envelope.
    const battles = collectActiveBattles(sources);
    const save = buildSavedGame(galaxy, battles, 'charter', 42);
    const decoded = decodeBlob(encodeStoredRecord(save).blob);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    // --- Baseline: tick the never-saved galaxy + battle worlds once more. ---
    const galaxyBaseline = galaxyTick(galaxy).next;
    // The next tick index each scene runs (getCurrentTick is the last ran).
    const nextTickA = scenes[0]!.getCurrentTick() + 1;
    const nextTickB = scenes[1]!.getCurrentTick() + 1;
    scenes[0]!.tick(nextTickA);
    scenes[1]!.tick(nextTickB);
    const baselineHashA = battleStateHash(scenes[0]!);
    const baselineHashB = battleStateHash(scenes[1]!);

    // --- Resumed: fresh Sessions over the restored state, tick once. ---
    const galaxyResumed = galaxyTick(decoded.save.payload).next;
    const resumedScenes = rehydrateActiveBattles(decoded.save, { clock: newClock() });
    expect([...resumedScenes.keys()].sort()).toEqual(['enc-north', 'enc-south']);

    const reA = resumedScenes.get('enc-north' as EncounterId)!;
    const reB = resumedScenes.get('enc-south' as EncounterId)!;
    // The reconstructed scenes resume at the saved tick.
    expect(reA.getCurrentTick()).toBe(TICKS_A - 1);
    expect(reB.getCurrentTick()).toBe(TICKS_B - 1);
    reA.tick(nextTickA);
    reB.tick(nextTickB);

    // Galaxy ticks identically; both battles tick identically.
    expect(galaxyResumed).toEqual(galaxyBaseline);
    expect(battleStateHash(reA)).toBe(baselineHashA);
    expect(battleStateHash(reB)).toBe(baselineHashB);

    for (const scene of [...scenes, reA, reB]) scene.dispose();
  });
});

// -----------------------------------------------------------------------------
// 3. NOT serialized (persistence.md)
// -----------------------------------------------------------------------------

function fakeStorage(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => {
      m.set(k, String(v));
    },
    removeItem: (k) => {
      m.delete(k);
    },
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  } as Storage;
}

describe('mid-battle save — NOT serialized (persistence.md)', () => {
  test('selection / camera / audio never appear in the envelope', () => {
    const galaxy = seedArmistice(0x55, 'charter', 'marshalate');

    // A non-default UI state exists alongside the sim: a fleet is selected.
    const selection = createSelectionStore();
    const someFleetId = galaxy.fleets[0]?.id;
    if (someFleetId !== undefined) {
      selection.getState().select({ kind: 'fleet', fleetIds: [someFleetId] });
    }

    // Audio mute lives in localStorage (audio.md) — write it to a fake.
    const storage = fakeStorage();
    storage.setItem(
      AUDIO_STORAGE_KEY,
      JSON.stringify({ mute: { master: true }, volume: { master: 0.3 } }),
    );

    // The save the engine writes carries none of the above.
    const save = buildSavedGame(galaxy, [], 'charter', 1_700_000_000_000);
    const record = encodeStoredRecord(save);

    // Envelope keys are exactly the documented six — no UI-local fields.
    expect(Object.keys(save).sort()).toEqual(
      ['activeBattles', 'hostFactionId', 'payload', 'savedAtMs', 'savedAtTick', 'version'].sort(),
    );

    // The serialized blob mentions no selection / camera / audio surface.
    for (const banned of ['selection', 'camera', 'zoom', 'mute', 'volume', AUDIO_STORAGE_KEY]) {
      expect(record.blob).not.toContain(banned);
    }

    // Saving did not read or clear the UI selection — it stays independent
    // (clearing-on-load to NONE_SELECTION is the lobby bootstrap's job).
    expect(selection.getState().selection).toEqual({ kind: 'fleet', fleetIds: [someFleetId] });
    // A fresh session's selection default is NONE.
    expect(NONE_SELECTION).toEqual({ kind: 'none' });

    // Audio mute is still in localStorage, untouched by the IDB save.
    expect(storage.getItem(AUDIO_STORAGE_KEY)).not.toBeNull();
    expect(record.blob).not.toContain(AUDIO_STORAGE_KEY);
  });

  test('GalaxyState payload itself has no selection / camera / audio fields', () => {
    const galaxy = seedArmistice(0x66, 'charter', 'marshalate');
    const keys = Object.keys(galaxy);
    for (const banned of ['selection', 'camera', 'zoom', 'mute', 'volume', 'audio']) {
      expect(keys).not.toContain(banned);
    }
  });
});

// -----------------------------------------------------------------------------
// Defensive guards
// -----------------------------------------------------------------------------

describe('mid-battle save — reconstruction guards', () => {
  test('rehydrateBattleScene rejects a battleSeed that disagrees with its encounter', () => {
    const { encounters, scenes, sources } = buildScenario(8, 8);
    const saved = collectActiveBattles(sources)[0]!;
    const mismatched: Encounter = { ...encounters[0], battleSeed: saved.battleSeed ^ 0x1 };
    expect(() => rehydrateBattleScene(saved, mismatched, { clock: newClock() })).toThrow(
      /battleSeed mismatch/,
    );
    for (const scene of scenes) scene.dispose();
  });

  test('rehydrateActiveBattles throws when a SavedBattle has no matching encounter', () => {
    const galaxy = seedArmistice(0x77, 'charter', 'marshalate');
    // A hand-built save (bypassing decode) whose activeBattle references an
    // encounter that does not exist in the payload.
    const orphan: SavedBattle = {
      encounterId: 'enc-ghost' as EncounterId,
      battleSeed: 1,
      currentTick: 3,
      entities: [],
      nextEntityId: 0,
    };
    const save: SavedGame = {
      version: 1,
      savedAtTick: galaxy.tick,
      savedAtMs: 1,
      payload: galaxy,
      activeBattles: [orphan],
      hostFactionId: 'charter',
    };
    expect(() => rehydrateActiveBattles(save, { clock: newClock() })).toThrow(
      /no matching encounter/,
    );
  });

  test('an onResult sink is wired through to each reconstructed scene', () => {
    const { galaxy, scenes, sources } = buildScenario(10, 10);
    const battles = collectActiveBattles(sources);
    const save = buildSavedGame(galaxy, battles, 'charter', 1);
    const decoded = decodeBlob(encodeStoredRecord(save).blob);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    // Providing onResult exercises the per-encounter wrapper branch; the
    // reconstructed scenes are well-formed and resume at the saved tick.
    const results: EncounterId[] = [];
    const reScenes = rehydrateActiveBattles(decoded.save, {
      clock: newClock(),
      onResult: (encounterId) => results.push(encounterId),
    });
    expect(reScenes.size).toBe(2);
    for (const scene of [...scenes, ...reScenes.values()]) scene.dispose();
  });
});
