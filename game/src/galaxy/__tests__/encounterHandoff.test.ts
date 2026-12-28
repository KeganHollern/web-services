// @vitest-environment node
//
// Encounter handoff bootstrap. Pins:
//   1. An `encounter-spawned` event fans through to a `seedBattle`
//      call and a `SceneManager.spawnBattle(config, encounter.id)`.
//   2. The `BattleConfig` passed to `spawnBattle` is the same one
//      `seedBattle(galaxy, encounter)` would produce — i.e., the
//      handoff doesn't lose or rewrite fields.
//   3. A duplicate event for an already-running encounter is a no-op
//      (defensive — the reducer's `detectEncounters` won't normally
//      re-emit, but the subscriber must not throw if it does).
//   4. `dispose()` unsubscribes; idempotent.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { seedBattle } from '@core/seedBattle';
import type { BattleConfig, Encounter, EncounterId, Fleet, GalaxyState } from '@core/types';
import { seedArmistice } from '@core/scenarios/armistice';

import { galaxyBus } from '../bus';
import { bootstrapEncounterHandoff, type EncounterHandoffSceneManager } from '../encounterHandoff';

beforeEach(() => {
  galaxyBus.all.clear();
});

afterEach(() => {
  galaxyBus.all.clear();
});

function stageOpposingFleets(seed = 0xa15ed): {
  galaxy: GalaxyState;
  encounter: Encounter;
} {
  const base = seedArmistice(seed, 'charter', 'marshalate');
  const charter = base.fleets.find((f) => f.ownerFactionId === 'charter')!;
  const marshalate = base.fleets.find((f) => f.ownerFactionId === 'marshalate')!;
  if (charter.location.kind !== 'docked' || marshalate.location.kind !== 'docked') {
    throw new Error('expected both fleets to be docked');
  }
  const sharedSystem = charter.location.systemId;
  // Hand-stage a galaxy whose encounter row matches what a galaxyTick
  // detection pass would emit: opposing fleets at `sharedSystem` and
  // an `Encounter` row for that system pre-populated.
  const encounter: Encounter = {
    id: `encounter::${sharedSystem}::tick-${String(base.tick + 1).padStart(10, '0')}`,
    systemId: sharedSystem,
    participants: ['charter', 'marshalate'],
    startedAtTick: base.tick + 1,
    // Real seed; the test runs `seedBattle` against this galaxy + encounter
    // to derive the expected BattleConfig.seed so we don't have to
    // duplicate the FNV-1a derivation in the test.
    battleSeed: 0,
  };
  const movedMarshalate: Fleet = {
    ...marshalate,
    location: { kind: 'docked', systemId: sharedSystem },
  };
  const galaxy: GalaxyState = {
    ...base,
    fleets: base.fleets
      .map((f) => (f.id === marshalate.id ? movedMarshalate : f))
      .slice()
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    encounters: [encounter],
  };
  return { galaxy, encounter };
}

function fakeSceneManager(): {
  manager: EncounterHandoffSceneManager;
  spawnBattle: ReturnType<typeof vi.fn>;
  hasBattle: ReturnType<typeof vi.fn>;
  spawned: Array<{ config: BattleConfig; encounterId: EncounterId }>;
} {
  const spawned: Array<{ config: BattleConfig; encounterId: EncounterId }> = [];
  const knownIds = new Set<EncounterId>();
  const spawnBattle = vi.fn((config: BattleConfig, encounterId?: EncounterId): EncounterId => {
    // The handoff always passes encounterId explicitly.
    if (encounterId === undefined) throw new Error('expected encounterId');
    spawned.push({ config, encounterId });
    knownIds.add(encounterId);
    return encounterId;
  });
  const hasBattle = vi.fn((encounterId: EncounterId) => knownIds.has(encounterId));
  return {
    manager: { spawnBattle, hasBattle },
    spawnBattle,
    hasBattle,
    spawned,
  };
}

describe('bootstrapEncounterHandoff', () => {
  test('translates an encounter-spawned event into seedBattle + SceneManager.spawnBattle', () => {
    const { galaxy, encounter } = stageOpposingFleets();
    const { manager, spawnBattle, spawned } = fakeSceneManager();
    const handle = bootstrapEncounterHandoff({
      sceneManager: manager,
      getGalaxy: () => galaxy,
    });

    galaxyBus.emit('encounter-spawned', { encounter });
    expect(spawnBattle).toHaveBeenCalledTimes(1);
    expect(spawned).toHaveLength(1);
    // The config matches what `seedBattle` would produce for this
    // (galaxy, encounter) pair — same factions, same seed, same ships.
    const expected = seedBattle(galaxy, encounter);
    expect(spawned[0]!.config).toEqual(expected);
    expect(spawned[0]!.encounterId).toBe(encounter.id);
    handle.dispose();
  });

  test('skips spawnBattle when the SceneManager already has a battle for this encounter id', () => {
    const { galaxy, encounter } = stageOpposingFleets();
    const { manager, spawnBattle } = fakeSceneManager();
    bootstrapEncounterHandoff({
      sceneManager: manager,
      getGalaxy: () => galaxy,
    });

    // First emit lands a spawnBattle; second emit is a no-op (hasBattle
    // returns true because the fake recorded the id).
    galaxyBus.emit('encounter-spawned', { encounter });
    galaxyBus.emit('encounter-spawned', { encounter });
    expect(spawnBattle).toHaveBeenCalledTimes(1);
  });

  test('dispose() unsubscribes the handler', () => {
    const { galaxy, encounter } = stageOpposingFleets();
    const { manager, spawnBattle } = fakeSceneManager();
    const handle = bootstrapEncounterHandoff({
      sceneManager: manager,
      getGalaxy: () => galaxy,
    });
    handle.dispose();
    galaxyBus.emit('encounter-spawned', { encounter });
    expect(spawnBattle).not.toHaveBeenCalled();
    // Idempotent dispose.
    handle.dispose();
  });

  test('passes the encounter id through verbatim so peers spawn the same encounter', () => {
    const { galaxy, encounter } = stageOpposingFleets();
    const { manager, spawned } = fakeSceneManager();
    bootstrapEncounterHandoff({
      sceneManager: manager,
      getGalaxy: () => galaxy,
    });
    galaxyBus.emit('encounter-spawned', { encounter });
    // The encounter id format is the deterministic
    // `encounter::<systemId>::tick-<padded tick>` — every peer's
    // SceneManager sees the same id, which is what makes the
    // `applyBattleResult` lookup deterministic later.
    expect(spawned[0]!.encounterId).toBe(encounter.id);
    expect(spawned[0]!.encounterId).toMatch(/^encounter::system-\d+::tick-\d{10}$/);
  });

  test('a second bootstrap before dispose adds a second listener (call sites must dispose first)', () => {
    // The bootstrap is intentionally not idempotent across multiple
    // active subscribers — `bootstrapEncounterHandoff` is a thin glue,
    // not a singleton owner. Documenting the contract: call sites that
    // re-bootstrap (e.g. on scene swap) must dispose the previous
    // handle first, or they will get duplicate `spawnBattle` calls.
    const { galaxy, encounter } = stageOpposingFleets();
    const { manager, spawnBattle } = fakeSceneManager();
    const a = bootstrapEncounterHandoff({
      sceneManager: manager,
      getGalaxy: () => galaxy,
    });
    // Second bootstrap with a fresh fake (no shared `hasBattle` state)
    // would double-fire; reuse the same manager so the second handler
    // sees `hasBattle === true` after the first handler runs and skips.
    const b = bootstrapEncounterHandoff({
      sceneManager: manager,
      getGalaxy: () => galaxy,
    });
    galaxyBus.emit('encounter-spawned', { encounter });
    expect(spawnBattle).toHaveBeenCalledTimes(1);
    a.dispose();
    b.dispose();
  });
});
