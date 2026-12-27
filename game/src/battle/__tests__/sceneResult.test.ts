// @vitest-environment node
//
// `BattleScene` end-condition detection + `BattleResult` emission. The
// scene emits a `BattleResult` when one side is wiped (docs/battle.md,
// Shots and damage); the Session drives the ticks.
// Companion to scene.test.ts, which exercises the session-seam without combat.
//
// Coverage targets:
//   - 'side-wiped' outcome when one faction has zero live ships
//   - 'mutual-destruction' outcome when both factions wipe simultaneously
//   - `BattleResult.survivors` carries one entry per participant faction
//     (with `ships: []` for wiped factions per battle.md)
//   - Survivor `ShipInstance.id` stable across the round-trip (fold-back
//     keys off this — fleets.md)
//   - Surviving ships gain `+1 xp` per battle
//   - `durationTicks = currentTick - startedAtTick`
//   - `onResult` callback fires exactly once
//   - Sim does not advance after end-condition fires
//   - Galaxy-side logger seam wires through cleanly
//
// Tests use direct `addShipEntity` injection (with a `factions:[{id,
// ships:[]}, ...]` BattleConfig declaring participants) so we can
// position ships close enough to engage and end the battle in tens of
// test-clock ticks rather than the hundreds that `materializeBattle`'s
// 600-unit anchor separation requires.

import { describe, expect, test, vi } from 'vitest';

import { audioBus } from '@audio/bus';
import { createClock, type Clock } from '@core/clock';
import type { BattleConfig, BattleResult, FactionId, ShipInstance } from '@core/types';
import { logBattleResult } from '@galaxy/index';

import { addShipEntity } from '../spawn';
import { createBattleScene, type BattleScene } from '../scene';

const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;

const flushMicrotasks = (): Promise<void> => Promise.resolve();

function createFakeDriver(): {
  deps: { now: () => number; schedule: (cb: () => void) => void };
  advance(ms: number): void;
  fire(): void;
} {
  let now = 0;
  let pending: (() => void) | null = null;
  return {
    deps: {
      now: () => now,
      schedule: (cb) => {
        pending = cb;
      },
    },
    advance(ms) {
      now += ms;
    },
    fire() {
      const cb = pending;
      pending = null;
      cb?.();
    },
  };
}

async function tickFrames(
  clock: Clock,
  driver: ReturnType<typeof createFakeDriver>,
  n: number,
): Promise<void> {
  if (!clock.isRunning()) {
    clock.start();
    await flushMicrotasks();
  }
  for (let i = 0; i < n; i++) {
    driver.advance(TEST_DT_MS);
    driver.fire();
    await flushMicrotasks();
  }
}

// Helper: runs the scene up to `maxTicks`, stopping early once
// `getResult()` returns non-null. Returns the last observed tick at
// which the result was first present (or `null` if it never fired).
async function runUntilResult(
  scene: BattleScene,
  clock: Clock,
  driver: ReturnType<typeof createFakeDriver>,
  maxTicks: number,
): Promise<{ result: BattleResult | null; tickWhenSeen: number }> {
  scene.start();
  await flushMicrotasks();
  for (let i = 0; i < maxTicks; i++) {
    await tickFrames(clock, driver, 1);
    if (scene.getResult() !== null) {
      return { result: scene.getResult(), tickWhenSeen: scene.getCurrentTick() };
    }
  }
  return { result: scene.getResult(), tickWhenSeen: scene.getCurrentTick() };
}

// Build a BattleConfig that declares participants but contains no ships.
// `materializeBattle` no-ops on per-faction `ships: []` so we can drop
// our own ship layout via `addShipEntity` immediately after construction.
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

// Place a frigate at `position`, heading at `heading`, optionally with
// reduced HP and a stable `ShipInstanceId` link so survivor fold-back
// can be asserted.
function addFrigate(
  scene: BattleScene,
  args: {
    factionId: FactionId;
    position: { x: number; y: number; z: number };
    heading?: { x: number; y: number; z: number };
    hp?: { current: number; max: number };
    shipInstanceId?: string;
    shipInstanceXp?: number;
    initialCooldownTicks?: number;
  },
): ReturnType<BattleScene['world']['add']> {
  return addShipEntity(scene.world, {
    factionId: args.factionId,
    shipClass: 'frigate',
    position: args.position,
    heading: args.heading ?? { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 },
    hp: args.hp ?? { current: 80, max: 80 },
    shipInstanceId: args.shipInstanceId,
    shipInstanceXp: args.shipInstanceXp,
    initialCooldownTicks: args.initialCooldownTicks ?? 0,
  });
}

describe('battle/scene — BattleResult emission', () => {
  test('side-wiped: lone surviving faction, dead faction has empty ships entry', async () => {
    audioBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const onResult = vi.fn<(r: BattleResult) => void>();
    const scene = createBattleScene({
      config: emptyParticipantsConfig(['charter', 'marshalate']),
      clock,
      encounterId: 'enc-1',
      startedAtTick: 0,
      onResult,
    });
    // Charter frigate at full HP, marshalate frigate at 1 HP point-blank — the
    // first charter shot kills the marshalate and ends the battle.
    addFrigate(scene, {
      factionId: 'charter',
      position: { x: -10, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      shipInstanceId: 'e-1',
      shipInstanceXp: 0,
    });
    addFrigate(scene, {
      factionId: 'marshalate',
      position: { x: 10, y: 0, z: 0 },
      heading: { x: -1, y: 0, z: 0 },
      hp: { current: 1, max: 80 },
      shipInstanceId: 'r-1',
      shipInstanceXp: 7,
    });

    const { result } = await runUntilResult(scene, clock, driver, 200);
    expect(result).not.toBeNull();
    expect(result!.outcome).toBe('side-wiped');
    expect(result!.encounterId).toBe('enc-1');

    // Both participant factions appear in survivors; marshalate has [].
    const charterSurv = result!.survivors.find((s) => s.factionId === 'charter');
    const marshalateSurv = result!.survivors.find((s) => s.factionId === 'marshalate');
    expect(charterSurv).toBeDefined();
    expect(marshalateSurv).toBeDefined();
    expect(marshalateSurv!.ships).toEqual([]);
    expect(charterSurv!.ships).toHaveLength(1);
    const survivor = charterSurv!.ships[0]!;
    expect(survivor.id).toBe('e-1');
    expect(survivor.shipClass).toBe('frigate');
    // +1 xp per surviving ship per battle (battle.md).
    expect(survivor.xp).toBe(1);
    // Hp current preserved from the live entity at end-tick.
    expect(survivor.hp.max).toBe(80);
    expect(survivor.hp.current).toBeGreaterThan(0);
    expect(survivor.hp.current).toBeLessThanOrEqual(80);

    expect(onResult).toHaveBeenCalledTimes(1);
    scene.dispose();
  });

  test('mutual-destruction: both factions wipe in the same tick', async () => {
    audioBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({
      config: emptyParticipantsConfig(['charter', 'marshalate']),
      clock,
      encounterId: 'enc-mut',
    });

    // Two ships at point-blank with 1 HP each AND simultaneous projectiles
    // already in flight that resolve on the same tick. We bypass
    // WeaponSystem's stagger by injecting projectiles directly so both
    // hit on tick 0 — battle.md picks the first ship in id-asc order, but
    // each projectile picks a different target (filtered by `faction !==
    // ownerFaction`), so both die same tick.
    const charterShip = addFrigate(scene, {
      factionId: 'charter',
      position: { x: -10, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      hp: { current: 1, max: 80 },
      shipInstanceId: 'e-1',
      // No fire from these ships — make cooldown effectively never expire
      // so neither produces an *additional* projectile mid-resolution.
      initialCooldownTicks: 999,
    });
    const marshalateShip = addFrigate(scene, {
      factionId: 'marshalate',
      position: { x: 10, y: 0, z: 0 },
      heading: { x: -1, y: 0, z: 0 },
      hp: { current: 1, max: 80 },
      shipInstanceId: 'r-1',
      initialCooldownTicks: 999,
    });

    // Pre-stamped projectiles already at their target's position so they
    // hit on the first ProjectileSystem pass (battle.md hull sphere is
    // radius 8 → 0 distance is inside).
    scene.world.add({
      position: { x: 10, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      projectile: {
        ownerFaction: 'charter',
        damage: 80,
        targetEntityId: scene.world.id(marshalateShip)!,
        expiresAtTick: 1000,
        splashRadius: 0,
      },
    });
    scene.world.add({
      position: { x: -10, y: 0, z: 0 },
      velocity: { x: 0, y: 0, z: 0 },
      projectile: {
        ownerFaction: 'marshalate',
        damage: 80,
        targetEntityId: scene.world.id(charterShip)!,
        expiresAtTick: 1000,
        splashRadius: 0,
      },
    });

    const { result } = await runUntilResult(scene, clock, driver, 50);
    expect(result).not.toBeNull();
    expect(result!.outcome).toBe('mutual-destruction');
    // Every participant faction has an empty survivors list.
    expect(result!.survivors).toHaveLength(2);
    for (const side of result!.survivors) {
      expect(side.ships).toEqual([]);
    }
    scene.dispose();
  });

  test('durationTicks = currentTick - startedAtTick', async () => {
    audioBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({
      config: emptyParticipantsConfig(['charter', 'marshalate']),
      clock,
      encounterId: 'enc-dur',
      startedAtTick: 100,
      startTick: 100,
    });
    const marshalate = addFrigate(scene, {
      factionId: 'marshalate',
      position: { x: 10, y: 0, z: 0 },
      hp: { current: 1, max: 80 },
      shipInstanceId: 'r-1',
    });
    addFrigate(scene, {
      factionId: 'charter',
      position: { x: -10, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      shipInstanceId: 'e-1',
    });
    void marshalate;

    const { result, tickWhenSeen } = await runUntilResult(scene, clock, driver, 200);
    expect(result).not.toBeNull();
    expect(result!.durationTicks).toBe(tickWhenSeen - 100);
    expect(result!.durationTicks).toBeGreaterThanOrEqual(0);
    scene.dispose();
  });

  test('survivor ShipInstance shape carries id, shipClass, hp, xp', async () => {
    audioBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({
      config: emptyParticipantsConfig(['charter', 'marshalate']),
      clock,
      encounterId: 'enc-shape',
      onResult: () => {},
    });
    addFrigate(scene, {
      factionId: 'charter',
      position: { x: -10, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      shipInstanceId: 'charter-flag',
      shipInstanceXp: 42,
    });
    addFrigate(scene, {
      factionId: 'marshalate',
      position: { x: 10, y: 0, z: 0 },
      hp: { current: 1, max: 80 },
      shipInstanceId: 'r-1',
    });

    const { result } = await runUntilResult(scene, clock, driver, 200);
    expect(result).not.toBeNull();
    const charter = result!.survivors.find((s) => s.factionId === 'charter')!;
    expect(charter.ships).toHaveLength(1);
    const ship: ShipInstance = charter.ships[0]!;
    expect(ship).toMatchObject({
      id: 'charter-flag',
      shipClass: 'frigate',
      // xp incremented by 1 per surviving ship per battle (battle.md).
      xp: 43,
    });
    expect(ship.hp.max).toBe(80);
    expect(ship.hp.current).toBeGreaterThan(0);
    scene.dispose();
  });

  test('end-condition fires exactly once even after additional ticks', async () => {
    audioBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const onResult = vi.fn<(r: BattleResult) => void>();
    const scene = createBattleScene({
      config: emptyParticipantsConfig(['charter', 'marshalate']),
      clock,
      encounterId: 'enc-once',
      onResult,
    });
    addFrigate(scene, {
      factionId: 'charter',
      position: { x: -10, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      shipInstanceId: 'e-1',
    });
    addFrigate(scene, {
      factionId: 'marshalate',
      position: { x: 10, y: 0, z: 0 },
      hp: { current: 1, max: 80 },
      shipInstanceId: 'r-1',
    });

    await runUntilResult(scene, clock, driver, 200);
    expect(onResult).toHaveBeenCalledTimes(1);
    const tickAtResult = scene.getCurrentTick();
    const survivorCountAtEnd = scene.world
      .with('hp', 'faction')
      .entities.filter((e) => e.hp.current > 0).length;

    // Drive 20 more ticks — sim should be a no-op past the end tick.
    await tickFrames(clock, driver, 20);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(scene.getCurrentTick()).toBeGreaterThan(tickAtResult);
    const survivorCountLater = scene.world
      .with('hp', 'faction')
      .entities.filter((e) => e.hp.current > 0).length;
    expect(survivorCountLater).toBe(survivorCountAtEnd);
    scene.dispose();
  });

  test('debug spawn (factions:[]) never emits BattleResult — no participants', async () => {
    audioBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const onResult = vi.fn<(r: BattleResult) => void>();
    const scene = createBattleScene({
      config: emptyParticipantsConfig([]),
      clock,
      onResult,
    });
    // No ships at all. After 30 ticks we still must not have emitted —
    // the BattleScene without participants has no end condition to
    // resolve.
    scene.start();
    await flushMicrotasks();
    await tickFrames(clock, driver, 30);
    expect(onResult).not.toHaveBeenCalled();
    expect(scene.getResult()).toBeNull();
    scene.dispose();
  });

  test('survivors are sorted by ShipInstance.id ascending (deterministic)', async () => {
    audioBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const scene = createBattleScene({
      config: emptyParticipantsConfig(['charter', 'marshalate']),
      clock,
      encounterId: 'enc-sort',
    });
    // Add charter ships in id-DESCENDING insertion order. The survivor
    // emission must still sort ASC (e-1, e-2, e-3) for fold-back stability.
    addFrigate(scene, {
      factionId: 'charter',
      position: { x: -20, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      shipInstanceId: 'e-3',
    });
    addFrigate(scene, {
      factionId: 'charter',
      position: { x: -22, y: 0, z: 5 },
      heading: { x: 1, y: 0, z: 0 },
      shipInstanceId: 'e-2',
    });
    addFrigate(scene, {
      factionId: 'charter',
      position: { x: -24, y: 0, z: -5 },
      heading: { x: 1, y: 0, z: 0 },
      shipInstanceId: 'e-1',
    });
    addFrigate(scene, {
      factionId: 'marshalate',
      position: { x: 10, y: 0, z: 0 },
      hp: { current: 1, max: 80 },
      shipInstanceId: 'r-1',
    });

    const { result } = await runUntilResult(scene, clock, driver, 300);
    expect(result).not.toBeNull();
    const charter = result!.survivors.find((s) => s.factionId === 'charter')!;
    const ids = charter.ships.map((s) => s.id);
    const sorted = ids.slice().sort();
    expect(ids).toEqual(sorted);
    scene.dispose();
  });
});

describe('galaxy/battleResultLogger — Galaxy Scene listens for BattleResult', () => {
  test('logBattleResult summarises survivor counts per faction', () => {
    const summary = logBattleResult({
      encounterId: 'enc-1',
      outcome: 'side-wiped',
      durationTicks: 42,
      survivors: [
        {
          factionId: 'charter',
          ships: [
            {
              id: 'e-1',
              shipClass: 'frigate',
              hp: { current: 80, max: 80 },
              xp: 1,
            },
            {
              id: 'e-2',
              shipClass: 'cruiser',
              hp: { current: 200, max: 240 },
              xp: 1,
            },
          ],
        },
        { factionId: 'marshalate', ships: [] },
      ],
    });
    expect(summary).toEqual({
      encounterId: 'enc-1',
      outcome: 'side-wiped',
      durationTicks: 42,
      survivorCounts: { charter: 2, marshalate: 0 },
    });
  });

  test('BattleScene.onResult wires cleanly into the logger seam', async () => {
    audioBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const logged: ReturnType<typeof logBattleResult>[] = [];
    const onResult = (r: BattleResult): void => {
      logged.push(logBattleResult(r));
    };
    const scene = createBattleScene({
      config: emptyParticipantsConfig(['charter', 'marshalate']),
      clock,
      encounterId: 'enc-wire',
      onResult,
    });
    addFrigate(scene, {
      factionId: 'charter',
      position: { x: -10, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      shipInstanceId: 'e-1',
    });
    addFrigate(scene, {
      factionId: 'marshalate',
      position: { x: 10, y: 0, z: 0 },
      hp: { current: 1, max: 80 },
      shipInstanceId: 'r-1',
    });

    await runUntilResult(scene, clock, driver, 200);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.encounterId).toBe('enc-wire');
    expect(logged[0]!.outcome).toBe('side-wiped');
    expect(logged[0]!.survivorCounts).toEqual({ charter: 1, marshalate: 0 });
    scene.dispose();
  });
});
