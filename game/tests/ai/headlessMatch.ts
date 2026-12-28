// Shared headless war runner: real encounters, reinforcements and battle fold-back.
import { createBattleScene, type BattleScene } from '@battle/scene';
import { applyBattleResult } from '@core/applyBattleResult';
import { costFor } from '@core/balance';
import { createClock } from '@core/clock';
import { seedBattle } from '@core/seedBattle';
import { seedArmistice } from '@core/scenarios/index';
import type { BattleResult, FactionId, GalaxyState } from '@core/types';
import { galaxyTick } from '@galaxy/tick';
import type { IssuedGalaxyCommand, GalaxyCommand } from '@galaxy/commands';
import type { AiCommand, AiDriver, AiSubmitContext } from '@session/aiPeer';

const MATCH_TICKS = 36_000; // 20 simulated minutes at 30 Hz
const BATTLE_CAP_TICKS = 20_000; // per-battle runaway guard

type DriverSlot = {
  readonly factionId: FactionId;
  readonly peerId: string;
  readonly driver: AiDriver;
  readonly pending: AiCommand[];
};

function makeSlot(factionId: FactionId, driver: AiDriver): DriverSlot {
  const pending: AiCommand[] = [];
  const ctx: AiSubmitContext = {
    submit(cmd: AiCommand): void {
      pending.push(cmd);
    },
  };
  driver.attach(ctx);
  return { factionId, peerId: `peer-${factionId}`, driver, pending };
}

export type MatchResult = {
  readonly planets: Record<string, number>;
  readonly fleetValue: Record<string, number>;
  readonly endedAtTick: number;
  readonly eliminated: FactionId | null;
  readonly battlesStarted: number;
  readonly battlesResolved: number;
};

function fleetCreditValue(galaxy: GalaxyState, factionId: FactionId): number {
  let value = 0;
  for (const fleet of galaxy.fleets) {
    if (fleet.ownerFactionId !== factionId) continue;
    for (const ship of fleet.ships) value += costFor(ship.shipClass);
  }
  for (const planet of galaxy.planets) {
    if (planet.ownerId !== factionId) continue;
    for (const ship of planet.garrison) value += costFor(ship.shipClass);
  }
  return value;
}

function countPlanets(galaxy: GalaxyState): Record<string, number> {
  const counts: Record<string, number> = { charter: 0, marshalate: 0 };
  for (const planet of galaxy.planets) {
    if (planet.ownerId !== null) counts[planet.ownerId] = (counts[planet.ownerId] ?? 0) + 1;
  }
  return counts;
}

export function runHeadlessMatch(opts: {
  readonly seed?: number;
  readonly ticks?: number;
  readonly initialGalaxy?: GalaxyState;
  readonly onSample?: (galaxy: GalaxyState) => void;
  readonly drivers: Readonly<Record<'charter' | 'marshalate', AiDriver>>;
}): MatchResult {
  const matchTicks = opts.ticks ?? MATCH_TICKS;
  let galaxy = opts.initialGalaxy ?? seedArmistice(opts.seed ?? 0xa15ed, 'charter', 'marshalate');

  // Stable peer order: charter's driver first regardless of which brain it
  // is, mirroring the Scheduler's peerId-ascending flatten.
  const slots: DriverSlot[] = [
    makeSlot('charter', opts.drivers.charter),
    makeSlot('marshalate', opts.drivers.marshalate),
  ];

  const scenes = new Map<string, BattleScene>();
  const battleTicks = new Map<string, number>();
  const results = new Map<string, BattleResult>();
  let eliminated: FactionId | null = null;
  let battlesStarted = 0;
  let battlesResolved = 0;
  let endedAtTick = matchTicks;

  for (let i = 0; i < matchTicks; i++) {
    // 1. Drivers observe the committed state and queue orders. (No
    //    Session here — orders apply on the next reducer call, a fixed
    //    1-tick latency identical for both sides.)
    for (const slot of slots) {
      slot.driver.onTickCommitted(galaxy.tick, galaxy);
    }

    // 2. Lift queued orders in peer order (charter, marshalate).
    const issued: IssuedGalaxyCommand[] = [];
    for (const slot of slots) {
      for (const cmd of slot.pending) {
        issued.push({
          factionId: slot.factionId,
          peerId: slot.peerId,
          command: { type: cmd.type, payload: cmd.payload } as GalaxyCommand,
        });
      }
      slot.pending.length = 0;
    }

    // 3. Galaxy reducer.
    const result = galaxyTick(galaxy, issued, null, 1);
    galaxy = result.next;

    // 4. Battles: spawn scenes for new encounters, tick every live scene,
    //    fold completed results back (t8 host-loop pattern).
    for (const ev of result.encounterEvents) {
      battlesStarted++;
      const config = seedBattle(galaxy, ev.encounter);
      const clock = createClock({ now: () => 0, schedule: () => {}, tickHz: 100 });
      const id = ev.encounter.id;
      scenes.set(
        id,
        createBattleScene({
          config,
          clock,
          encounterId: id,
          startedAtTick: ev.encounter.startedAtTick,
          onResult: (br) => {
            results.set(id, br);
          },
        }),
      );
    }
    for (const [id, scene] of [...scenes.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const elapsed = (battleTicks.get(id) ?? 0) + 1;
      if (elapsed > BATTLE_CAP_TICKS)
        throw new Error(`Battle ${id} exceeded ${BATTLE_CAP_TICKS} ticks`);
      battleTicks.set(id, elapsed);
      scene.tick(i + 1);
      const br = results.get(id);
      if (br !== undefined) {
        battlesResolved++;
        galaxy = applyBattleResult(galaxy, br);
        scene.dispose();
        scenes.delete(id);
        battleTicks.delete(id);
        results.delete(id);
      }
    }
    for (const ev of result.reinforcementEvents) {
      scenes.get(ev.encounterId)?.addReinforcement(ev.factionId, ev.ships, ev.arrivalTick);
    }

    // 5. Elimination check (victoryRule: eliminate).
    if ((i + 1) % 1800 === 0) opts.onSample?.(galaxy);
    const counts = countPlanets(galaxy);
    if (counts['charter'] === 0 || counts['marshalate'] === 0) {
      eliminated = counts['charter'] === 0 ? 'charter' : 'marshalate';
      endedAtTick = i + 1;
      break;
    }
  }

  for (const scene of scenes.values()) scene.dispose();
  for (const slot of slots) slot.driver.onClose('match complete');

  return {
    planets: countPlanets(galaxy),
    fleetValue: {
      charter: fleetCreditValue(galaxy, 'charter'),
      marshalate: fleetCreditValue(galaxy, 'marshalate'),
    },
    endedAtTick,
    eliminated,
    battlesStarted,
    battlesResolved,
  };
}
