// @vitest-environment node
//
// Battle-end → galaxy-state fold-back handler tests.
//
// Pins:
//   1. Handler invokes applyBattleResult, writes the result back to the
//      store, and calls sceneManager.endBattle exactly once — in that
//      order, so any endBattle observer (music crossfade, view snap,
//      Solid signal subscriber on the store) sees the post-fold-back
//      galaxy state.
//   2. Scripted scenario: two opposing fleets at the same docked system,
//      an Encounter row, and the handler fires with a synthetic
//      BattleResult that wipes one side. After fold-back:
//        - losing fleet is gone (fleets.md empty-fleet invariant);
//        - surviving fleet retains its ships (id-match, fleets.md);
//        - encounter row removed;
//        - Planet.ownerId UNCHANGED (regression test for the galaxy.md
//          decoupling — ownership is the capture rule's job, not the
//          battle reducer's).
//   3. After fold-back, running galaxyTick advances captureProgress for
//      the surviving faction; running it long enough flips
//      Planet.ownerId per the capture rule. Demonstrates the "win the
//      fight, then the capture timer does the rest" handoff in full.
//   4. The unknown-encounter path: applyBattleResult is a no-op
//      (returns the same galaxy reference) and endBattle is called
//      with the unknown id (returns null without throwing per the
//      SceneManager contract). The handler does not throw.

import { afterEach, describe, expect, test, vi } from 'vitest';

import { SIDES } from '@content/text/sides';
import { captureBaseRate, capturePowerClamp } from '@core/balance';
import { safeSqrt } from '@core/safeSqrt';
import type {
  BattleResult,
  EncounterId,
  Faction,
  Fleet,
  GalaxyState,
  Planet,
  ShipInstance,
} from '@core/types';

import {
  createBattleResultHandler,
  type BattleResultHandlerSceneManager,
} from '../battleResultHandler';
import { galaxyTick } from '../tick';

const charter = 'charter';
const marshalate = 'marshalate';

const charterFaction: Faction = {
  id: charter,
  name: SIDES.charter.name,
  color: SIDES.charter.color,
  credits: 500,
  bankruptcy: { status: 'solvent', counter: 0 },
};
const marshalateFaction: Faction = {
  id: marshalate,
  name: SIDES.marshalate.name,
  color: SIDES.marshalate.color,
  credits: 500,
  bankruptcy: { status: 'solvent', counter: 0 },
};

function ship(id: string, hpCurrent = 80, xp = 0): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: hpCurrent, max: 80 },
    xp,
  };
}

function dockedFleet(
  id: string,
  ownerFactionId: string,
  systemId: string,
  ships: ShipInstance[],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships,
  };
}

// One charter-owned planet at `sys-1`, one charter fleet + one marshalate fleet
// both docked there, one pre-existing Encounter row. Garrison empty so
// the planet's "ships present" count comes purely from the docked fleets.
// `marshalateShipCount` controls how many marshalate ships are present — passing
// capturePowerClamp (25) makes the post-fold-back capture rule run at
// its maximum 5x rate, which keeps the "ownership eventually flips"
// test under ~250 ticks.
function makeContestedGalaxy(marshalateShipCount: number): {
  galaxy: GalaxyState;
  encounterId: EncounterId;
} {
  const charterShips: ShipInstance[] = [ship('ship-cha-1'), ship('ship-cha-2')];
  const marshalateShips: ShipInstance[] = Array.from({ length: marshalateShipCount }, (_, i) =>
    ship(`ship-mar-${String(i + 1).padStart(2, '0')}`),
  );
  const fleets: Fleet[] = [
    dockedFleet('fleet-charter-a', charter, 'sys-1', charterShips),
    dockedFleet('fleet-marshalate-a', marshalate, 'sys-1', marshalateShips),
  ].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const contested: Planet = {
    id: 'planet-1',
    systemId: 'sys-1',
    ownerId: charter,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
  const encounterId: EncounterId = 'enc-1';
  const galaxy: GalaxyState = {
    tick: 100,
    rngSeed: 42,
    era: 'armistice',
    factions: [charterFaction, marshalateFaction],
    planets: [contested],
    fleets,
    hyperlanes: [],
    encounters: [
      {
        id: encounterId,
        systemId: 'sys-1',
        participants: [charter, marshalate],
        startedAtTick: 100,
        battleSeed: 0x1234,
      },
    ],
    techState: { [charter]: {}, [marshalate]: {} },
    victoryRule: 'eliminate',
  };
  return { galaxy, encounterId };
}

// Synthetic BattleResult: charter wiped, marshalate survive with all `count`
// ships intact (xp +1 per battle.md). The ship ids match the input galaxy's
// marshalate fleet so applyBattleResult's id-match fold-back finds them.
function makeWipeResult(encounterId: EncounterId, marshalateShipCount: number): BattleResult {
  const marshalateSurvivors: ShipInstance[] = Array.from({ length: marshalateShipCount }, (_, i) =>
    ship(`ship-mar-${String(i + 1).padStart(2, '0')}`, 80, 1),
  );
  return {
    encounterId,
    survivors: [
      { factionId: charter, ships: [] },
      { factionId: marshalate, ships: marshalateSurvivors },
    ],
    outcome: 'side-wiped',
    durationTicks: 600,
  };
}

function fakeSceneManager(): {
  manager: BattleResultHandlerSceneManager;
  endBattle: ReturnType<typeof vi.fn>;
  endedIds: EncounterId[];
} {
  const endedIds: EncounterId[] = [];
  const endBattle = vi.fn((encounterId: EncounterId) => {
    endedIds.push(encounterId);
    return null;
  });
  return { manager: { endBattle }, endBattle, endedIds };
}

describe('createBattleResultHandler', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  test('invokes applyBattleResult, setGalaxy, and sceneManager.endBattle in order', () => {
    const { galaxy, encounterId } = makeContestedGalaxy(2);
    let currentGalaxy: GalaxyState = galaxy;
    // Record the relative call order across setGalaxy and endBattle via
    // a shared sequence so any endBattle observer sees the post-fold-back
    // state.
    const callOrder: string[] = [];
    const setGalaxy = vi.fn((next: GalaxyState): void => {
      callOrder.push('setGalaxy');
      currentGalaxy = next;
    });
    const endBattle = vi.fn((id: EncounterId): BattleResult | null => {
      callOrder.push(`endBattle:${id}`);
      return null;
    });
    const handler = createBattleResultHandler({
      getGalaxy: () => currentGalaxy,
      setGalaxy,
      sceneManager: { endBattle },
    });

    handler(makeWipeResult(encounterId, 2));

    expect(setGalaxy).toHaveBeenCalledTimes(1);
    expect(endBattle).toHaveBeenCalledTimes(1);
    expect(endBattle).toHaveBeenCalledWith(encounterId);
    // setGalaxy must land BEFORE endBattle so any endBattle observer
    // (music crossfade, view-snap, store subscriber) sees the
    // post-fold-back state.
    expect(callOrder).toEqual(['setGalaxy', `endBattle:${encounterId}`]);
  });

  test('scripted scenario: losing fleet gone, survivors back in their fleet, encounter removed, Planet.ownerId unchanged', () => {
    const { galaxy, encounterId } = makeContestedGalaxy(3);
    let currentGalaxy: GalaxyState = galaxy;
    const { manager } = fakeSceneManager();
    const handler = createBattleResultHandler({
      getGalaxy: () => currentGalaxy,
      setGalaxy: (next) => {
        currentGalaxy = next;
      },
      sceneManager: manager,
    });

    const beforeOwnerId = galaxy.planets[0]!.ownerId;
    const beforeCaptureProgress = galaxy.planets[0]!.captureProgress;

    handler(makeWipeResult(encounterId, 3));

    // Losing fleet removed (Charter — every ship destroyed).
    expect(currentGalaxy.fleets.find((f) => f.id === 'fleet-charter-a')).toBeUndefined();

    // Survivors back in the original fleet, id-matched, with xp+1.
    const marshalateFleet = currentGalaxy.fleets.find((f) => f.id === 'fleet-marshalate-a');
    expect(marshalateFleet).toBeDefined();
    expect(marshalateFleet!.ships.map((s) => s.id)).toEqual([
      'ship-mar-01',
      'ship-mar-02',
      'ship-mar-03',
    ]);
    expect(marshalateFleet!.ships.every((s) => s.xp === 1)).toBe(true);

    // Encounter row removed.
    expect(currentGalaxy.encounters).toEqual([]);

    // **Architectural regression**: Planet.ownerId and captureProgress
    // are unchanged at the moment of battle end. Ownership transitions
    // are owned by the galaxy-tick capture rule (galaxy.md), NOT by
    // applyBattleResult.
    const afterPlanet = currentGalaxy.planets[0]!;
    expect(afterPlanet.ownerId).toBe(beforeOwnerId);
    expect(afterPlanet.captureProgress).toEqual(beforeCaptureProgress);
  });

  test('after fold-back, the galaxy-tick capture rule advances progress for the surviving faction', () => {
    // Use the clamp count so the capture rate runs at its maximum
    // `captureBaseRate * sqrt(clamp)` per tick — keeps the test under
    // ~250 ticks for the full decapture-then-claim flip.
    const N = capturePowerClamp;
    const { galaxy, encounterId } = makeContestedGalaxy(N);
    let currentGalaxy: GalaxyState = galaxy;
    const { manager } = fakeSceneManager();
    const handler = createBattleResultHandler({
      getGalaxy: () => currentGalaxy,
      setGalaxy: (next) => {
        currentGalaxy = next;
      },
      sceneManager: manager,
    });

    handler(makeWipeResult(encounterId, N));

    // Pre-condition: at this moment Planet is still Owned(Charter), no
    // capture progress yet — only the capture rule can change that.
    expect(currentGalaxy.planets[0]!.ownerId).toBe(charter);
    expect(currentGalaxy.planets[0]!.captureProgress.progress).toBe(0);

    // One tick of the capture rule: marshalate now alone in-system →
    // decapture begins for marshalate at rate `captureBaseRate * sqrt(N)`.
    const result1 = galaxyTick(currentGalaxy);
    currentGalaxy = result1.next;
    const expectedAdvance = captureBaseRate * safeSqrt(N);
    expect(currentGalaxy.planets[0]!.captureProgress.factionId).toBe(marshalate);
    expect(currentGalaxy.planets[0]!.captureProgress.progress).toBeCloseTo(expectedAdvance, 12);
    expect(currentGalaxy.planets[0]!.ownerId).toBe(charter);

    // Walk forward tick-by-tick, watching for the decapture transition
    // (Owned(Charter) → Unowned). `1 / expectedAdvance` is the theoretical
    // tick count; a small upper bound + margin gives the loop a safety
    // ceiling so it can never spin forever. Once progress reaches >= 1
    // the planet transitions Owned(Charter) → Unowned in `Encoded`
    // form; the claim phase begins accruing on the NEXT tick (the
    // phase-boundary rule in galaxy.md).
    const ticksPerPhaseBound = Math.ceil(1 / expectedAdvance) + 2;
    let decaptureCompletedAtTick: number | null = null;
    for (let i = 0; i < ticksPerPhaseBound; i++) {
      currentGalaxy = galaxyTick(currentGalaxy).next;
      if (currentGalaxy.planets[0]!.ownerId === null) {
        decaptureCompletedAtTick = currentGalaxy.tick;
        break;
      }
    }
    expect(decaptureCompletedAtTick).not.toBeNull();
    expect(currentGalaxy.planets[0]!.ownerId).toBeNull();

    // Continue: marshalate still alone at the now-Unowned planet → claim
    // phase advances every tick until `progress >= 1` flips ownership
    // to marshalate. Same `ticksPerPhaseBound` ceiling for the claim phase.
    let claimCompletedAtTick: number | null = null;
    for (let i = 0; i < ticksPerPhaseBound; i++) {
      currentGalaxy = galaxyTick(currentGalaxy).next;
      if (currentGalaxy.planets[0]!.ownerId === marshalate) {
        claimCompletedAtTick = currentGalaxy.tick;
        break;
      }
    }
    expect(claimCompletedAtTick).not.toBeNull();
    expect(currentGalaxy.planets[0]!.ownerId).toBe(marshalate);
  });

  test('onBattleEnded fires once after the fold-back with the applied result (autosave trigger)', () => {
    const { galaxy, encounterId } = makeContestedGalaxy(2);
    let currentGalaxy: GalaxyState = galaxy;
    const callOrder: string[] = [];
    const setGalaxy = vi.fn((next: GalaxyState): void => {
      callOrder.push('setGalaxy');
      currentGalaxy = next;
    });
    const endBattle = vi.fn((id: EncounterId): BattleResult | null => {
      callOrder.push(`endBattle:${id}`);
      return null;
    });
    const onBattleEnded = vi.fn((): void => {
      callOrder.push('onBattleEnded');
    });
    const handler = createBattleResultHandler({
      getGalaxy: () => currentGalaxy,
      setGalaxy,
      sceneManager: { endBattle },
      onBattleEnded,
    });

    const result = makeWipeResult(encounterId, 2);
    handler(result);

    expect(onBattleEnded).toHaveBeenCalledTimes(1);
    expect(onBattleEnded).toHaveBeenCalledWith(result);
    // Notification lands LAST — after setGalaxy + endBattle — so the autosave
    // snapshot reflects the post-fold-back galaxy.
    expect(callOrder).toEqual(['setGalaxy', `endBattle:${encounterId}`, 'onBattleEnded']);
  });

  test('unknown encounter id is handled without throwing (applyBattleResult no-op, endBattle returns null)', () => {
    const { galaxy } = makeContestedGalaxy(2);
    let currentGalaxy: GalaxyState = galaxy;
    const { manager, endBattle } = fakeSceneManager();
    const setGalaxy = vi.fn((next: GalaxyState): void => {
      currentGalaxy = next;
    });
    const handler = createBattleResultHandler({
      getGalaxy: () => currentGalaxy,
      setGalaxy,
      sceneManager: manager,
    });

    const ghostResult: BattleResult = {
      encounterId: 'enc-ghost' as EncounterId,
      survivors: [],
      outcome: 'side-wiped',
      durationTicks: 0,
    };

    expect(() => handler(ghostResult)).not.toThrow();
    // applyBattleResult returned the same galaxy reference for an unknown
    // encounter; setGalaxy still fires with that reference (cheap, harmless).
    expect(setGalaxy).toHaveBeenCalledWith(galaxy);
    // SceneManager.endBattle is called regardless — the SceneManager's
    // own unknown-id contract returns null without throwing (verified
    // separately in `render/__tests__/sceneManager.test.ts`).
    expect(endBattle).toHaveBeenCalledWith('enc-ghost');
  });
});
