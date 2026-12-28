// @vitest-environment node
//
// `route-fleet` reducer coverage, extended for multi-hop + in-transit re-route.
// Each rule has its own test below:
//   - validates owner: a route issued by a non-owning faction no-ops.
//   - in-transit re-route (departed, `transitProgress > 0`): the fleet IS
//     routable; the new path is computed from the system it is approaching
//     (`toSystemId`) and the current leg is preserved.
//   - in-transit re-route (not yet moved, `transitProgress === 0`): the fleet
//     is physically still at `fromSystemId` (e.g. launched while paused), so it
//     is re-planned from there — the first leg is reconsidered, exactly like a
//     docked fleet.
//   - validates reachability: routing to a destination with no path over the
//     lane graph no-ops with `'no-hyperlane'`.
//   - successful docked route flips location to `transit { transitProgress: 0
//     }` toward the first hop, with the remaining hops on `route`.
//   - multi-fleet fan-out: each fleet validates independently — one
//     no-op does not poison the rest of the batch.
//   - race: two same-tick routes against the same fleet — the first launches
//     the docked fleet, the second re-routes the now-in-transit fleet from the
//     system it is approaching (both apply).
//
// Fixtures are hand-built minimal galaxies: two systems with one
// lane, one fleet per system. A full `seedArmistice` would
// drag unrelated invariants (capture progress, build queue, economy)
// into every test.

import { describe, expect, test } from 'vitest';

import type {
  Encounter,
  Faction,
  Fleet,
  FleetId,
  GalaxyState,
  Hyperlane,
  Planet,
  PlanetId,
  ShipInstance,
} from '@core/types';

import type { IssuedGalaxyCommand } from '../../commands';
import { applyRouteCommands } from '../route';

// -----------------------------------------------------------------------------
// Builders
// -----------------------------------------------------------------------------

function ship(id: string): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: 80, max: 80 },
    xp: 0,
  };
}

function faction(id: string): Faction {
  return {
    id,
    name: id,
    color: '#000000',
    credits: 1000,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(id: PlanetId, systemId: string, ownerId: string | null): Planet {
  return {
    id,
    systemId,
    ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function dockedFleet(id: FleetId, ownerFactionId: string, systemId: string): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships: [ship(`${id}-s0`)],
  };
}

function transitFleet(
  id: FleetId,
  ownerFactionId: string,
  fromSystemId: string,
  toSystemId: string,
  progress: number,
): Fleet {
  return {
    id,
    ownerFactionId,
    location: {
      kind: 'transit',
      fromSystemId,
      toSystemId,
      transitProgress: progress,
    },
    ships: [ship(`${id}-s0`)],
  };
}

function hyperlane(a: string, b: string): Hyperlane {
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  return {
    id: `lane-${lo}-${hi}`,
    endpointASystemId: lo,
    endpointBSystemId: hi,
  };
}

function makeGalaxy(opts: {
  factions?: readonly Faction[];
  planets: readonly Planet[];
  fleets: readonly Fleet[];
  hyperlanes: readonly Hyperlane[];
  encounters?: readonly Encounter[];
}): GalaxyState {
  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions: opts.factions ?? [faction('charter'), faction('marshalate')],
    planets: [...opts.planets].sort(compareById),
    fleets: [...opts.fleets].sort(compareById),
    hyperlanes: [...opts.hyperlanes].sort(compareById),
    encounters: opts.encounters ?? [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

function encounter(systemId: string, participants: readonly string[]): Encounter {
  return {
    id: `encounter::${systemId}::tick-0000000001`,
    systemId,
    participants,
    startedAtTick: 1,
    battleSeed: 0,
  };
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function routeCommand(
  factionId: string,
  fleetIds: readonly FleetId[],
  destinationPlanetId: PlanetId,
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: {
      type: 'route-fleet',
      payload: {
        fleetIds: [...fleetIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        destinationPlanetId,
      },
    },
  };
}

// -----------------------------------------------------------------------------
// Validation
// -----------------------------------------------------------------------------

describe('route-fleet — validation', () => {
  test('routes a docked, owned fleet across a hyperlane', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace.length).toBe(1);
    expect(result.trace[0]!.outcome).toBe('applied');
    const fleet = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind !== 'transit') return;
    expect(fleet.location.fromSystemId).toBe('system-A');
    expect(fleet.location.toSystemId).toBe('system-B');
    expect(fleet.location.transitProgress).toBe(0);
  });

  test('routes a docked fleet multi-hop: launches the first leg and carries the rest on route', () => {
    // A linear chain A–B–C–D. Routing the fleet at A to planet-D launches it
    // toward the first hop (B) and stores the remaining hops [C, D] on
    // `route`. (All planets share position (0,0) so every edge weighs 1 —
    // shortest-time degenerates to the unique chain path.)
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
        planet('planet-D', 'system-D', null),
      ],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [
        hyperlane('system-A', 'system-B'),
        hyperlane('system-B', 'system-C'),
        hyperlane('system-C', 'system-D'),
      ],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-D');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('applied');
    const fleet = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind !== 'transit') return;
    expect(fleet.location.fromSystemId).toBe('system-A');
    expect(fleet.location.toSystemId).toBe('system-B');
    expect(fleet.location.transitProgress).toBe(0);
    expect(fleet.route).toEqual(['system-C', 'system-D']);
  });

  test('non-owner route silently no-ops with reason "not-owner"', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
    // Marshalate tries to route Charter's fleet.
    const cmd = routeCommand('marshalate', ['fleet-1'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('not-owner');
    // Fleet location unchanged.
    const fleet = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(fleet.location.kind).toBe('docked');
    // No mutation: the input array passes through by reference.
    expect(result.fleets).toBe(galaxy.fleets);
  });

  test('re-routing an in-transit fleet computes the path from the approached system and preserves the current leg', () => {
    // fleet-1 is mid-leg A→B (progress 5). Re-routing it to planet-C must NOT
    // cancel the in-flight leg — the new path is computed from system-B (the
    // system it is approaching), so the remaining route is [system-C] and the
    // leg (A→B, progress 5) is untouched. When the fleet docks at B the tick
    // reducer's auto-advance pass continues it toward C.
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
      ],
      fleets: [transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 5)],
      hyperlanes: [hyperlane('system-A', 'system-B'), hyperlane('system-B', 'system-C')],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-C');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('applied');
    const fleet = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind !== 'transit') return;
    // Current leg untouched.
    expect(fleet.location.fromSystemId).toBe('system-A');
    expect(fleet.location.toSystemId).toBe('system-B');
    expect(fleet.location.transitProgress).toBe(5);
    // Remaining path begins from the approached system.
    expect(fleet.route).toEqual(['system-C']);
  });

  test('re-routing an in-transit fleet to the system it is approaching clears the route (halt)', () => {
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
      ],
      // Already mid-journey A→B with a pending hop to C.
      fleets: [
        {
          ...transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 5),
          route: ['system-C'],
        },
      ],
      hyperlanes: [hyperlane('system-A', 'system-B'), hyperlane('system-B', 'system-C')],
    });
    // Re-route to planet-B — the system it is approaching. The pending hop to
    // C is dropped; the fleet finishes its leg and stops at B.
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('applied');
    const fleet = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind !== 'transit') return;
    expect(fleet.location.toSystemId).toBe('system-B');
    expect(fleet.location.transitProgress).toBe(5);
    expect(fleet.route).toBeUndefined();
  });

  test('re-routing a not-yet-moved in-transit fleet (transitProgress 0) re-plans the first leg from its origin', () => {
    // fleet-1 was launched toward system-B but hasn't moved (progress 0) — e.g.
    // the order was issued while paused, so no tick advanced it. It is
    // physically still at system-A. Re-routing it to planet-C must reconsider
    // the FIRST leg: with a star graph A–B / A–C, the optimal path to C is the
    // direct A→C hop, so the fleet's heading flips from B to C. (Pre-fix it was
    // wrongly locked into the A→B leg and forced to detour through B.)
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
      ],
      fleets: [transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 0)],
      hyperlanes: [hyperlane('system-A', 'system-B'), hyperlane('system-A', 'system-C')],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-C');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('applied');
    const fleet = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind !== 'transit') return;
    // Origin unchanged, but the first hop is re-planned from B to C.
    expect(fleet.location.fromSystemId).toBe('system-A');
    expect(fleet.location.toSystemId).toBe('system-C');
    expect(fleet.location.transitProgress).toBe(0);
    expect(fleet.route).toBeUndefined();
  });

  test('re-routing a not-yet-moved in-transit fleet to its current heading is a no-op by reference', () => {
    // Re-planning a progress-0 fleet to the same destination it is already
    // headed for yields the identical leg + route, so the fleets array passes
    // through by reference (the per-tick hash must not move for a no-effect
    // re-route).
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
      ],
      fleets: [transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 0)],
      hyperlanes: [hyperlane('system-A', 'system-B'), hyperlane('system-A', 'system-C')],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('no-hyperlane');
    expect(result.fleets).toBe(galaxy.fleets);
  });

  test('routing across a missing lane silently no-ops with reason "no-hyperlane"', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-C', 'system-C', null)],
      // No lane between system-A and system-C.
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-C');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('no-hyperlane');
    expect(result.fleets).toBe(galaxy.fleets);
  });

  test('routing to the source own system silently no-ops with reason "no-hyperlane"', () => {
    // A system is not adjacent to itself; routing to your own dock is
    // a guaranteed reducer no-op (the same class of no-op as a missing
    // edge).
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-A');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('no-hyperlane');
  });

  test('routing an unknown fleet silently no-ops with reason "fleet-not-found"', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
    const cmd = routeCommand('charter', ['ghost-fleet'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('fleet-not-found');
  });

  test('routing to an unknown planet silently no-ops with reason "no-hyperlane"', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-ghost');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('no-hyperlane');
  });

  test('empty fleetIds payload silently no-ops once with reason "invalid-payload"', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
    const cmd = routeCommand('charter', [], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace.length).toBe(1);
    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('invalid-payload');
  });
});

// -----------------------------------------------------------------------------
// Multi-fleet fan-out — independence
// -----------------------------------------------------------------------------

describe('route-fleet — multi-fleet fan-out', () => {
  test('processes each fleet independently; one no-op does not affect the rest', () => {
    // Setup: two routable Charter fleets at system-A, plus a third fleet
    // marooned at an isolated system-D with no lane to the destination.
    // Routing all three lands the two reachable fleets in transit and emits
    // one no-op (no-hyperlane) for the unreachable fleet, without affecting
    // the others.
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-D', 'system-D', 'charter'),
      ],
      fleets: [
        dockedFleet('fleet-A', 'charter', 'system-A'),
        dockedFleet('fleet-B', 'charter', 'system-A'),
        // fleet-D sits at a disconnected system — no path to planet-B, so it
        // must no-op while leaving fleet-A / fleet-B unaffected.
        dockedFleet('fleet-D', 'charter', 'system-D'),
      ],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
    const cmd = routeCommand('charter', ['fleet-A', 'fleet-B', 'fleet-D'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    // Three trace entries: two applied, one no-op.
    expect(result.trace.length).toBe(3);
    const outcomes = result.trace.map((t) => t.outcome);
    expect(outcomes.filter((o) => o === 'applied').length).toBe(2);
    expect(outcomes.filter((o) => o === 'no-op').length).toBe(1);
    const noopReason = result.trace.find((t) => t.outcome === 'no-op')!.reason;
    expect(noopReason).toBe('no-hyperlane');

    const a = result.fleets.find((f) => f.id === 'fleet-A')!;
    const b = result.fleets.find((f) => f.id === 'fleet-B')!;
    const d = result.fleets.find((f) => f.id === 'fleet-D')!;
    // A and B routed.
    expect(a.location.kind).toBe('transit');
    expect(b.location.kind).toBe('transit');
    if (a.location.kind === 'transit') {
      expect(a.location.fromSystemId).toBe('system-A');
      expect(a.location.toSystemId).toBe('system-B');
      expect(a.location.transitProgress).toBe(0);
    }
    if (b.location.kind === 'transit') {
      expect(b.location.fromSystemId).toBe('system-A');
      expect(b.location.toSystemId).toBe('system-B');
    }
    // D untouched — still docked at the isolated system.
    expect(d.location.kind).toBe('docked');
    if (d.location.kind === 'docked') {
      expect(d.location.systemId).toBe('system-D');
    }
  });

  test('mixed-owner fan-out filters non-owned fleets only', () => {
    // Charter issues a route for [charter-fleet, marshalate-fleet]. The
    // marshalate-fleet entry no-ops with `not-owner`; charter-fleet routes.
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [
        dockedFleet('fleet-charter', 'charter', 'system-A'),
        dockedFleet('fleet-marshalate', 'marshalate', 'system-A'),
      ],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
    const cmd = routeCommand('charter', ['fleet-charter', 'fleet-marshalate'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    const charterFleet = result.fleets.find((f) => f.id === 'fleet-charter')!;
    const marshalateFleet = result.fleets.find((f) => f.id === 'fleet-marshalate')!;
    expect(charterFleet.location.kind).toBe('transit');
    expect(marshalateFleet.location.kind).toBe('docked');
    expect(result.trace.map((t) => `${t.outcome}:${t.reason ?? ''}`)).toEqual([
      'applied:',
      'no-op:not-owner',
    ]);
  });
});

// -----------------------------------------------------------------------------
// Same-tick dueling routes against the same fleet (galaxy-commands.md). Both
// commands apply: the first launches the docked fleet toward its first
// destination; the second runs against the now-in-transit fleet. Because the
// route reducer runs entirely before the transit-advance pass, that fleet is
// still at `transitProgress === 0` when the second command sees it, so the
// re-route is re-planned from its origin (`fromSystemId`). On this linear A–B–C
// graph the only path to C still goes through B, so the heading is unchanged —
// but the first leg is genuinely reconsidered.
// -----------------------------------------------------------------------------

describe('route-fleet — same-tick dueling routes against the same fleet', () => {
  test('first launches the docked fleet; second re-routes the not-yet-moved fleet from its origin', () => {
    // The Scheduler flattens commands in (peerId asc, cmd-idx asc). The first
    // route launches fleet-1 toward system-B (progress 0). The second runs
    // against the now in-transit, not-yet-moved fleet and re-routes it to
    // system-C: the path is re-planned from system-A (origin). The shortest
    // path A→C on this linear graph is A→B→C, so the current leg (A→B) is
    // preserved and the pending route becomes [system-C].
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
      ],
      // B↔C lane so a path exists from the approached system-B to system-C.
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [hyperlane('system-A', 'system-B'), hyperlane('system-B', 'system-C')],
    });
    const cmds: IssuedGalaxyCommand[] = [
      routeCommand('charter', ['fleet-1'], 'planet-B'),
      routeCommand('charter', ['fleet-1'], 'planet-C'),
    ];
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      cmds,
    );

    const fleet = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind === 'transit') {
      // First leg (toward B) preserved by the re-route.
      expect(fleet.location.fromSystemId).toBe('system-A');
      expect(fleet.location.toSystemId).toBe('system-B');
      expect(fleet.location.transitProgress).toBe(0);
    }
    // Re-route appended the remaining hop to C, from the approached system.
    expect(fleet.route).toEqual(['system-C']);
    // Both commands applied.
    expect(result.trace.map((t) => `${t.outcome}:${t.reason ?? ''}`)).toEqual([
      'applied:',
      'applied:',
    ]);
  });
});

// -----------------------------------------------------------------------------
// Active-encounter lock-in (fleets.md)
// -----------------------------------------------------------------------------

describe('route-fleet — fleet in active battle', () => {
  test('participant-faction fleet at engaged system silently no-ops with reason "battle-in-progress"', () => {
    // An encounter is running at system-A between charter and marshalate.
    // A charter fleet sitting at system-A is structurally "in the
    // battle" (fleets.md); routing it away mid-engagement must no-op
    // rather than let the ships escape (and be lost at applyBattleResult
    // fold-back time).
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [hyperlane('system-A', 'system-B')],
      encounters: [encounter('system-A', ['charter', 'marshalate'])],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('battle-in-progress');
    expect(result.fleets).toBe(galaxy.fleets);
  });

  test('not-yet-moved in-transit fleet (transitProgress 0) at its engaged origin no-ops with reason "battle-in-progress"', () => {
    // A progress-0 transit fleet is physically still at `fromSystemId`, so the
    // same anti-extraction guard as the docked case applies (fleets.md):
    // re-routing it away from a battle at its origin must no-op. (A fleet that
    // has actually departed — progress > 0 — is never "in a battle".)
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
      ],
      fleets: [transitFleet('fleet-1', 'charter', 'system-A', 'system-B', 0)],
      hyperlanes: [hyperlane('system-A', 'system-B'), hyperlane('system-A', 'system-C')],
      encounters: [encounter('system-A', ['charter', 'marshalate'])],
    });
    const cmd = routeCommand('charter', ['fleet-1'], 'planet-C');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('no-op');
    expect(result.trace[0]!.reason).toBe('battle-in-progress');
    expect(result.fleets).toBe(galaxy.fleets);
  });

  test('non-participant fleet at engaged system can still leave', () => {
    // A third faction's fleet that happens to be docked at a system
    // where two other factions are fighting is NOT in the battle and
    // remains free to route away. (The encounter's `participants` is
    // the source of truth, not "docked at the system".)
    const galaxy = makeGalaxy({
      factions: [faction('charter'), faction('marshalate'), faction('neutrals')],
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [dockedFleet('fleet-1', 'neutrals', 'system-A')],
      hyperlanes: [hyperlane('system-A', 'system-B')],
      encounters: [encounter('system-A', ['charter', 'marshalate'])],
    });
    const cmd = routeCommand('neutrals', ['fleet-1'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('applied');
    const fleet = result.fleets.find((f) => f.id === 'fleet-1')!;
    expect(fleet.location.kind).toBe('transit');
  });

  test('participant fleet at a non-engaged system can route normally', () => {
    // Charter is fighting at system-A but also has a fleet at system-C
    // (no encounter there). The check is per-source-system, so the
    // system-C fleet is free to move.
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', 'charter'),
      ],
      fleets: [dockedFleet('fleet-elsewhere', 'charter', 'system-C')],
      hyperlanes: [hyperlane('system-B', 'system-C')],
      encounters: [encounter('system-A', ['charter', 'marshalate'])],
    });
    const cmd = routeCommand('charter', ['fleet-elsewhere'], 'planet-B');
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [cmd],
    );

    expect(result.trace[0]!.outcome).toBe('applied');
    const fleet = result.fleets.find((f) => f.id === 'fleet-elsewhere')!;
    expect(fleet.location.kind).toBe('transit');
  });
});

// -----------------------------------------------------------------------------
// Determinism / purity
// -----------------------------------------------------------------------------

describe('applyRouteCommands — purity / determinism', () => {
  test('empty command list returns input fleets by reference', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [],
    });
    const result = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      [],
    );
    expect(result.fleets).toBe(galaxy.fleets);
    expect(result.trace).toEqual([]);
  });

  test('does not mutate input fleets', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
    const before = JSON.stringify(galaxy.fleets);
    applyRouteCommands(galaxy.fleets, galaxy.planets, galaxy.hyperlanes, galaxy.encounters, [
      routeCommand('charter', ['fleet-1'], 'planet-B'),
    ]);
    expect(JSON.stringify(galaxy.fleets)).toBe(before);
  });

  test('same input produces identical output across runs', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [
        dockedFleet('fleet-A', 'charter', 'system-A'),
        dockedFleet('fleet-B', 'charter', 'system-A'),
      ],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
    const cmds = [routeCommand('charter', ['fleet-A', 'fleet-B'], 'planet-B')];
    const r1 = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      cmds,
    );
    const r2 = applyRouteCommands(
      galaxy.fleets,
      galaxy.planets,
      galaxy.hyperlanes,
      galaxy.encounters,
      cmds,
    );
    expect(JSON.stringify(r1.fleets)).toBe(JSON.stringify(r2.fleets));
    expect(JSON.stringify(r1.trace)).toBe(JSON.stringify(r2.trace));
  });
});
