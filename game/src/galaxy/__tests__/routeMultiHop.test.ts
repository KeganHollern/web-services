// @vitest-environment node
//
// Multi-hop fleet routing through the full `galaxyTick` reducer. Covers the
// `advanceRoutedDockedFleets` continuation pass that fires once a fleet docks
// at an intermediate waypoint carrying a non-empty `Fleet.route`:
//   1. A multi-hop journey traverses each leg, docking at the final system
//      with `route` cleared.
//   2. Docking at a HOSTILE intermediate (an enemy garrison → an encounter is
//      minted) HALTS the journey: `route` is cleared and the fleet stays put
//      to fight.
//
// Positions are coincident so every leg is a 1-tick hop (`transitDurationTicks`
// floors at 1), keeping the traversal short and the assertions tick-precise.

import { describe, expect, test } from 'vitest';

import type { Faction, Fleet, GalaxyState, Hyperlane, Planet, ShipInstance } from '@core/types';

import type { GalaxyCommand, IssuedGalaxyCommand } from '../commands';
import { galaxyTick } from '../tick';

function ship(id: string): ShipInstance {
  return { id, shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 };
}

function faction(id: string): Faction {
  return {
    id,
    name: id,
    color: '#000000',
    credits: 100000, // plenty, so economy/bankruptcy never perturbs the run
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(
  id: string,
  systemId: string,
  ownerId: string | null,
  garrison: readonly ShipInstance[] = [],
): Planet {
  return {
    id,
    systemId,
    ownerId,
    production: { queue: [] },
    garrison,
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function dockedFleet(id: string, owner: string, systemId: string): Fleet {
  return {
    id,
    ownerFactionId: owner,
    location: { kind: 'docked', systemId },
    ships: [ship(`${id}-s0`)],
  };
}

function lane(a: string, b: string): Hyperlane {
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  return { id: `lane-${lo}-${hi}`, endpointASystemId: lo, endpointBSystemId: hi };
}

function cmp<T extends { readonly id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function makeGalaxy(opts: {
  factions: readonly Faction[];
  planets: readonly Planet[];
  fleets: readonly Fleet[];
  hyperlanes: readonly Hyperlane[];
}): GalaxyState {
  return {
    tick: 0,
    rngSeed: 1,
    era: 'armistice',
    factions: opts.factions,
    planets: [...opts.planets].sort(cmp),
    fleets: [...opts.fleets].sort(cmp),
    hyperlanes: [...opts.hyperlanes].sort(cmp),
    encounters: [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

function routeCmd(faction: string, fleetId: string, destPlanetId: string): IssuedGalaxyCommand {
  const command: GalaxyCommand = {
    type: 'route-fleet',
    payload: { fleetIds: [fleetId], destinationPlanetId: destPlanetId },
  };
  return { factionId: faction, peerId: `peer-${faction}`, command };
}

function fleetOf(galaxy: GalaxyState, id: string): Fleet {
  return galaxy.fleets.find((f) => f.id === id)!;
}

describe('multi-hop routing through galaxyTick', () => {
  test('traverses every leg and docks at the final system with route cleared', () => {
    // Chain S0–S1–S2–S3, all neutral/own so nothing interrupts the journey.
    let galaxy = makeGalaxy({
      factions: [faction('charter'), faction('marshalate')],
      planets: [
        planet('planet-0', 'sys-0', 'charter'),
        planet('planet-1', 'sys-1', 'charter'),
        planet('planet-2', 'sys-2', 'charter'),
        planet('planet-3', 'sys-3', 'charter'),
      ],
      fleets: [dockedFleet('fleet-1', 'charter', 'sys-0')],
      hyperlanes: [lane('sys-0', 'sys-1'), lane('sys-1', 'sys-2'), lane('sys-2', 'sys-3')],
    });

    // Tick 1: command launches leg sys-0→sys-1 (route [sys-2, sys-3]); the
    // 1-tick leg completes this same tick, docking at sys-1.
    galaxy = galaxyTick(galaxy, [routeCmd('charter', 'fleet-1', 'planet-3')]).next;
    let f = fleetOf(galaxy, 'fleet-1');
    expect(f.location).toEqual({ kind: 'docked', systemId: 'sys-1' });
    expect(f.route).toEqual(['sys-2', 'sys-3']);

    // Tick 2: auto-advance launches sys-1→sys-2; docks at sys-2, route [sys-3].
    galaxy = galaxyTick(galaxy).next;
    f = fleetOf(galaxy, 'fleet-1');
    expect(f.location).toEqual({ kind: 'docked', systemId: 'sys-2' });
    expect(f.route).toEqual(['sys-3']);

    // Tick 3: final leg sys-2→sys-3; arrives docked at sys-3, route cleared.
    galaxy = galaxyTick(galaxy).next;
    f = fleetOf(galaxy, 'fleet-1');
    expect(f.location).toEqual({ kind: 'docked', systemId: 'sys-3' });
    expect(f.route).toBeUndefined();
  });

  test('halts (clears route) when it docks at a hostile intermediate and a battle starts', () => {
    // S1 is marshalate-owned with a garrison. A charter fleet routed S0→S2 must
    // pass through S1 — docking there mints a charter/marshalate encounter, so the
    // continuation pass halts the journey at S1 rather than flying on to S2.
    let galaxy = makeGalaxy({
      factions: [faction('charter'), faction('marshalate')],
      planets: [
        planet('planet-0', 'sys-0', 'charter'),
        planet('planet-1', 'sys-1', 'marshalate', [ship('mar-garrison-0')]),
        planet('planet-2', 'sys-2', 'charter'),
      ],
      fleets: [dockedFleet('fleet-1', 'charter', 'sys-0')],
      hyperlanes: [lane('sys-0', 'sys-1'), lane('sys-1', 'sys-2')],
    });

    // Tick 1: launch sys-0→sys-1; docks at sys-1 with route [sys-2]. Encounter
    // detection this tick mints a charter/marshalate battle at sys-1.
    galaxy = galaxyTick(galaxy, [routeCmd('charter', 'fleet-1', 'planet-2')]).next;
    let f = fleetOf(galaxy, 'fleet-1');
    expect(f.location).toEqual({ kind: 'docked', systemId: 'sys-1' });
    expect(f.route).toEqual(['sys-2']);
    expect(galaxy.encounters.some((e) => e.systemId === 'sys-1')).toBe(true);

    // Tick 2: the fleet is engaged at sys-1, so the continuation pass HALTS —
    // route cleared, fleet stays docked at sys-1 (it does not fly on to sys-2).
    galaxy = galaxyTick(galaxy).next;
    f = fleetOf(galaxy, 'fleet-1');
    expect(f.location).toEqual({ kind: 'docked', systemId: 'sys-1' });
    expect(f.route).toBeUndefined();
  });
});
