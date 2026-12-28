// @vitest-environment node
//
// Reinforcement handoff bootstrap. Pins:
//   1. A `reinforcement-arrived` event fans through to the matching
//      `BattleScene.addReinforcement(factionId, ships, arrivalTick)`
//      call on the running battle.
//   2. The event payload is passed through verbatim — the bridge does
//      not reshape, drop, or reorder ships.
//   3. An event whose `encounterId` has no running battle is silently
//      dropped (the battle ended this same tick before the bridge fired,
//      or the bridge predates the SceneManager spawning the battle).
//   4. `dispose()` unsubscribes; idempotent.

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { EncounterId, FactionId, ShipInstance } from '@core/types';

import { galaxyBus, type ReinforcementArrivedEvent } from '../bus';
import {
  bootstrapReinforcementHandoff,
  type ReinforcementHandoffSceneManager,
} from '../reinforcementHandoff';

beforeEach(() => {
  galaxyBus.all.clear();
});

afterEach(() => {
  galaxyBus.all.clear();
});

function ship(id: string, hpCurrent = 80): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: hpCurrent, max: 80 },
    xp: 0,
  };
}

function fakeSceneManager(): {
  manager: ReinforcementHandoffSceneManager;
  addReinforcement: ReturnType<typeof vi.fn>;
  runningEncounterIds: Set<EncounterId>;
  calls: Array<{
    encounterId: EncounterId;
    factionId: FactionId;
    ships: readonly ShipInstance[];
    arrivalTick: number;
  }>;
} {
  const calls: Array<{
    encounterId: EncounterId;
    factionId: FactionId;
    ships: readonly ShipInstance[];
    arrivalTick: number;
  }> = [];
  const runningEncounterIds = new Set<EncounterId>();
  const addReinforcement = vi.fn();
  const manager: ReinforcementHandoffSceneManager = {
    getBattle(encounterId): {
      addReinforcement(
        factionId: FactionId,
        ships: readonly ShipInstance[],
        arrivalTick: number,
      ): void;
    } | null {
      if (!runningEncounterIds.has(encounterId)) return null;
      return {
        addReinforcement(factionId, ships, arrivalTick): void {
          calls.push({ encounterId, factionId, ships, arrivalTick });
          addReinforcement(encounterId, factionId, ships, arrivalTick);
        },
      };
    },
  };
  return { manager, addReinforcement, runningEncounterIds, calls };
}

const ENC_A: EncounterId = 'enc-a';

function event(overrides: Partial<ReinforcementArrivedEvent> = {}): ReinforcementArrivedEvent {
  return {
    encounterId: ENC_A,
    factionId: 'charter',
    fleetId: 'fleet-reinforce',
    arrivalTick: 100,
    ships: [ship('rs-1'), ship('rs-2')],
    ...overrides,
  };
}

describe('bootstrapReinforcementHandoff', () => {
  test('routes a reinforcement-arrived event into BattleScene.addReinforcement', () => {
    const { manager, addReinforcement, runningEncounterIds, calls } = fakeSceneManager();
    runningEncounterIds.add(ENC_A);
    const handle = bootstrapReinforcementHandoff({ sceneManager: manager });

    const e = event();
    galaxyBus.emit('reinforcement-arrived', e);
    expect(addReinforcement).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      {
        encounterId: ENC_A,
        factionId: 'charter',
        ships: e.ships,
        arrivalTick: e.arrivalTick,
      },
    ]);
    handle.dispose();
  });

  test('silently drops events when the SceneManager has no battle for that encounter', () => {
    const { manager, addReinforcement } = fakeSceneManager();
    // runningEncounterIds is empty — getBattle returns null.
    bootstrapReinforcementHandoff({ sceneManager: manager });
    galaxyBus.emit('reinforcement-arrived', event());
    expect(addReinforcement).not.toHaveBeenCalled();
  });

  test('multiple events for the same encounter each route through', () => {
    const { manager, addReinforcement, runningEncounterIds } = fakeSceneManager();
    runningEncounterIds.add(ENC_A);
    bootstrapReinforcementHandoff({ sceneManager: manager });
    galaxyBus.emit('reinforcement-arrived', event({ arrivalTick: 100 }));
    galaxyBus.emit('reinforcement-arrived', event({ arrivalTick: 200 }));
    expect(addReinforcement).toHaveBeenCalledTimes(2);
  });

  test('dispose() unsubscribes the handler', () => {
    const { manager, addReinforcement, runningEncounterIds } = fakeSceneManager();
    runningEncounterIds.add(ENC_A);
    const handle = bootstrapReinforcementHandoff({ sceneManager: manager });
    handle.dispose();
    galaxyBus.emit('reinforcement-arrived', event());
    expect(addReinforcement).not.toHaveBeenCalled();
    // Idempotent.
    handle.dispose();
  });

  test('passes the ships array through by reference (no copy / no reshape)', () => {
    const { manager, calls, runningEncounterIds } = fakeSceneManager();
    runningEncounterIds.add(ENC_A);
    bootstrapReinforcementHandoff({ sceneManager: manager });
    const e = event();
    galaxyBus.emit('reinforcement-arrived', e);
    expect(calls[0]!.ships).toBe(e.ships);
  });
});
