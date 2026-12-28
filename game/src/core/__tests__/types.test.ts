// Every domain type imports cleanly under Node (no DOM, no three, no
// miniplex), and a representative GalaxyState can be built from the
// published shape.

import { describe, expect, test } from 'vitest';

import { SIDES } from '@content/text/sides';
import * as core from '../index';
import type {
  BankruptcyState,
  BattleConfig,
  BattleResult,
  BuildOrder,
  CaptureProgress,
  Encounter,
  EraId,
  Faction,
  FactionId,
  Fleet,
  FleetLocation,
  GalaxyState,
  Hp,
  Planet,
  ProductionState,
  ShipInstance,
  TechNode,
  TechProgress,
  UnitTemplate,
  VictoryRule,
} from '../types';

describe('core/types', () => {
  test('barrel exposes the public type surface (compile-time import succeeds)', () => {
    // The values exported from clock.ts are non-types; their presence proves
    // the barrel resolved at runtime under Node.
    expect(typeof core.SIM_TICK_HZ).toBe('number');
    expect(typeof core.createClock).toBe('function');
  });

  test('a representative GalaxyState satisfies the type shape', () => {
    const charter: FactionId = 'charter';
    const marshalate: FactionId = 'marshalate';

    const bankruptcy: BankruptcyState = { status: 'solvent', counter: 0 };

    const charterFaction: Faction = {
      id: charter,
      name: SIDES.charter.name,
      color: SIDES.charter.color,
      credits: 500,
      bankruptcy,
    };

    const marshalateFaction: Faction = {
      id: marshalate,
      name: SIDES.marshalate.name,
      color: SIDES.marshalate.color,
      credits: 500,
      bankruptcy: { status: 'solvent', counter: 0 },
    };

    const hp: Hp = { current: 80, max: 80 };
    const ship: ShipInstance = {
      id: 'ship-1',
      shipClass: 'frigate',
      hp,
      xp: 0,
    };

    const order: BuildOrder = {
      id: 'order-1',
      shipClass: 'cruiser',
      creditsPaid: 400,
      ticksRemaining: 35 * 30,
      enqueuedAtTick: 0,
    };

    const production: ProductionState = { queue: [order] };

    const captureProgress: CaptureProgress = { factionId: null, progress: 0 };

    const planet: Planet = {
      id: 'planet-1',
      systemId: 'system-1',
      ownerId: charter,
      production,
      garrison: [ship],
      captureProgress,
      position: { x: 0, y: 0 },
    };

    const dockedLocation: FleetLocation = { kind: 'docked', systemId: 'system-1' };
    const transitLocation: FleetLocation = {
      kind: 'transit',
      fromSystemId: 'system-1',
      toSystemId: 'system-2',
      transitProgress: 7,
    };

    const fleet: Fleet = {
      id: 'fleet-1',
      ownerFactionId: charter,
      location: dockedLocation,
      ships: [ship],
    };

    const encounter: Encounter = {
      id: 'encounter-1',
      systemId: 'system-1',
      participants: [charter, marshalate],
      startedAtTick: 100,
      battleSeed: 0xdeadbeef,
    };

    const techState: Readonly<Record<FactionId, TechProgress>> = {
      [charter]: {},
      [marshalate]: {},
    };

    const victoryRule: VictoryRule = 'eliminate';
    const era: EraId = 'armistice';

    const state: GalaxyState = {
      tick: 100,
      rngSeed: 42,
      era,
      factions: [charterFaction, marshalateFaction],
      planets: [planet],
      fleets: [fleet],
      hyperlanes: [],
      encounters: [encounter],
      techState,
      victoryRule,
    };

    expect(state.tick).toBe(100);
    expect(state.era).toBe('armistice');
    expect(state.factions).toHaveLength(2);
    expect(state.planets[0]?.production.queue[0]?.shipClass).toBe('cruiser');
    expect(state.fleets[0]?.ships[0]?.hp.current).toBe(80);
    expect(state.encounters[0]?.battleSeed).toBe(0xdeadbeef);
    // Exercise the transit branch of the discriminated union.
    expect(transitLocation.kind).toBe('transit');
  });

  test('BattleConfig and BattleResult round-trip the documented shapes', () => {
    const ship: ShipInstance = {
      id: 'ship-1',
      shipClass: 'destroyer',
      hp: { current: 800, max: 800 },
      xp: 0,
    };

    const config: BattleConfig = {
      seed: 0xc0ffee,
      factions: [
        { id: 'charter', ships: [ship] },
        { id: 'marshalate', ships: [] },
      ],
      systemContext: {
        hazards: [],
        bounds: {
          min: { x: -500, y: -500, z: -500 },
          max: { x: 500, y: 500, z: 500 },
        },
      },
    };

    const result: BattleResult = {
      encounterId: 'encounter-1',
      survivors: [
        { factionId: 'charter', ships: [ship] },
        { factionId: 'marshalate', ships: [] },
      ],
      outcome: 'side-wiped',
      durationTicks: 600,
    };

    expect(config.systemContext.hazards).toEqual([]);
    expect(config.factions[0]?.ships[0]?.shipClass).toBe('destroyer');
    expect(result.outcome).toBe('side-wiped');
    expect(result.survivors[1]?.ships).toEqual([]);
  });

  test('tech placeholder types are declared but empty', () => {
    const node: TechNode = {};
    const progress: TechProgress = {};
    const template: UnitTemplate = {};
    expect(Object.keys(node)).toHaveLength(0);
    expect(Object.keys(progress)).toHaveLength(0);
    expect(Object.keys(template)).toHaveLength(0);
  });
});
