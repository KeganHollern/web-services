// @vitest-environment node
//
// Per-tick reducer ordering. Pins the rule of docs/galaxy-commands.md (Order)
// with worked examples for the unified command-dispatch walk in
// `galaxy/reducerOrder.ts`. The Scheduler's flatten + sort half is covered by
// `session/__tests__/scheduler.test.ts` (see "flatten order: (peerId asc,
// cmd-idx asc)"); these tests take pre-flattened command lists and assert the
// *galaxy* side of the rule:
//
//   - Race A: route + split on the same fleet → A's route lands first;
//     B's split no-ops on the now-in-transit fleet.
//   - Race B: dueling routes on the same fleet → A launches the docked fleet;
//     B re-routes the now-in-transit fleet from the system it is approaching
//     (both apply — the in-flight leg is never cancelled).
//   - Race C: build + cancel on the same planet → A appends order O17;
//     B's cancel finds O17 at queue head (queue was empty before A) →
//     no-op because the head is non-cancellable.
//   - Race D: concurrent rally writes → last-applied wins (R2).
//   - Time-control composition: two same-tick TC commands → last-applied
//     wins; the multiplier never interleaves with other-command order.
//
// Tests assert the **observable consequences** (final state + trace)
// rather than the dispatch implementation. The dispatch is the
// `applyCommandsInOrder` seam; tests pass arbitrary `commands` arrays
// in the order the Scheduler would have produced.

import { describe, expect, test } from 'vitest';

import type {
  BuildOrder,
  Faction,
  Fleet,
  FleetId,
  GalaxyState,
  Hyperlane,
  Planet,
  PlanetId,
  ShipInstance,
  ShipInstanceId,
} from '@core/types';

import type { IssuedGalaxyCommand } from '../commands';
import { applyCommandsInOrder } from '../reducerOrder';

// -----------------------------------------------------------------------------
// Builders — minimal, hand-built galaxy fixtures.
// -----------------------------------------------------------------------------

function ship(id: string): ShipInstance {
  return {
    id,
    shipClass: 'frigate',
    hp: { current: 80, max: 80 },
    xp: 0,
  };
}

function faction(id: string, credits = 1000): Faction {
  return {
    id,
    name: id,
    color: '#000000',
    credits,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(
  id: PlanetId,
  systemId: string,
  ownerId: string | null,
  opts: { queue?: readonly BuildOrder[]; garrison?: readonly ShipInstance[] } = {},
): Planet {
  return {
    id,
    systemId,
    ownerId,
    production: { queue: opts.queue ?? [] },
    garrison: opts.garrison ?? [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function dockedFleet(
  id: FleetId,
  ownerFactionId: string,
  systemId: string,
  shipIds: readonly string[] = [`${id}-s0`],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships: shipIds.map(ship),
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

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function makeGalaxy(opts: {
  factions: readonly Faction[];
  planets: readonly Planet[];
  fleets: readonly Fleet[];
  hyperlanes: readonly Hyperlane[];
}): GalaxyState {
  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions: [...opts.factions].sort(compareById),
    planets: [...opts.planets].sort(compareById),
    fleets: [...opts.fleets].sort(compareById),
    hyperlanes: [...opts.hyperlanes].sort(compareById),
    encounters: [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

// -----------------------------------------------------------------------------
// Command builders — the test passes (peerId, cmd-idx)-ordered lists,
// which is what the Scheduler would deliver after flattening.
// -----------------------------------------------------------------------------

function routeCmd(
  peerId: string,
  factionId: string,
  fleetIds: readonly FleetId[],
  destinationPlanetId: PlanetId,
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId,
    command: {
      type: 'route-fleet',
      payload: {
        fleetIds: [...fleetIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        destinationPlanetId,
      },
    },
  };
}

function splitCmd(
  peerId: string,
  factionId: string,
  fleetId: FleetId,
  takeShipIds: readonly ShipInstanceId[],
  newFleetId: FleetId,
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId,
    command: {
      type: 'split-fleet',
      payload: { fleetId, takeShipIds, newFleetId },
    },
  };
}

function queueBuildCmd(
  peerId: string,
  factionId: string,
  planetId: PlanetId,
  newOrderIds: readonly string[],
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId,
    command: {
      type: 'queue-build',
      payload: {
        planetId,
        shipTemplateId: 'frigate',
        quantity: newOrderIds.length,
        newOrderIds,
      },
    },
  };
}

function cancelBuildCmd(
  peerId: string,
  factionId: string,
  planetId: PlanetId,
  orderId: string,
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId,
    command: {
      type: 'cancel-build',
      payload: { planetId, orderId },
    },
  };
}

function deployGarrisonCmd(
  peerId: string,
  factionId: string,
  planetId: PlanetId,
  newFleetId: FleetId,
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId,
    command: {
      type: 'deploy-garrison',
      payload: { planetId, newFleetId },
    },
  };
}

function scuttleGarrisonCmd(
  peerId: string,
  factionId: string,
  planetId: PlanetId,
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId,
    command: {
      type: 'scuttle-garrison',
      payload: { planetId },
    },
  };
}

function timeControlCmd(
  peerId: string,
  factionId: string,
  mode: 'pause' | '1x' | '2x' | '4x',
): IssuedGalaxyCommand {
  return {
    factionId,
    peerId,
    command: { type: 'time-control', payload: { mode } },
  };
}

function callWalk(
  galaxy: GalaxyState,
  commands: readonly IssuedGalaxyCommand[],
  hostPeerId: string | null = null,
) {
  return applyCommandsInOrder(
    {
      factions: galaxy.factions,
      planets: galaxy.planets,
      fleets: galaxy.fleets,
      hyperlanes: galaxy.hyperlanes,
      encounters: galaxy.encounters,
    },
    commands,
    galaxy.tick + 1,
    hostPeerId,
  );
}

// -----------------------------------------------------------------------------
// Race A — route + split on the same fleet.
// -----------------------------------------------------------------------------
//
// The sort yields A's route first, so F.location becomes transit. Then B's
// split runs: F is no longer docked, so the split silently no-ops.
//
// This is the canonical observable for the unified walk: cross-type
// races are resolved by the (peerId, cmd-idx) order the Scheduler
// produced, NOT by command-type batch order. The previous per-type
// implementation processed all routes before all splits, so even with
// the (peerId='B', cmd-idx=0) split happening "first" in flatten order
// the route would still execute first, which is wrong.

describe('Race A — route + split on the same fleet', () => {
  function fixture() {
    return makeGalaxy({
      factions: [faction('charter'), faction('marshalate')],
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      // Three ships so a 1-ship split is well-formed (taking everything
      // is forbidden by fleets.md and would mask the race outcome).
      fleets: [dockedFleet('fleet-F', 'charter', 'system-A', ['s1', 's2', 's3'])],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
  }

  test('A=route, B=split: A wins; B no-ops on the now-in-transit fleet', () => {
    const galaxy = fixture();
    const commands: IssuedGalaxyCommand[] = [
      // Peer A at idx 0 — route comes first under (peerId asc, cmd-idx asc).
      routeCmd('A', 'charter', ['fleet-F'], 'planet-B'),
      // Peer B at idx 0 — runs second; precondition fails.
      splitCmd('B', 'charter', 'fleet-F', ['s1'], 'fleet-G'),
    ];
    const result = callWalk(galaxy, commands);

    // Outcome: route applied, fleet F in transit toward planet-B.
    const fleet = result.fleets.find((f) => f.id === 'fleet-F')!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind === 'transit') {
      expect(fleet.location.toSystemId).toBe('system-B');
    }
    // The split must NOT have created fleet-G — its precondition
    // (fleet-F docked) failed because A's route already moved F to
    // transit by the time B's split ran.
    expect(result.fleets.find((f) => f.id === 'fleet-G')).toBeUndefined();
    // Trace order matches walk order: route entry first, split entry
    // second with reason 'fleet-not-docked'.
    expect(result.trace.map((t) => `${t.type}:${t.outcome}:${t.reason ?? ''}`)).toEqual([
      'route-fleet:applied:',
      'split-fleet:no-op:fleet-not-docked',
    ]);
  });

  test('B=split, A=route (reverse order): B splits first, then A routes the smaller source', () => {
    // Same two commands but reversed in the flattened list. The unified
    // walk respects the order it was given — the split runs first,
    // splits the fleet, then the route runs against the (still-docked)
    // source fleet which has fewer ships. Both apply.
    const galaxy = fixture();
    const commands: IssuedGalaxyCommand[] = [
      splitCmd('A', 'charter', 'fleet-F', ['s1'], 'fleet-G'),
      routeCmd('B', 'charter', ['fleet-F'], 'planet-B'),
    ];
    const result = callWalk(galaxy, commands);

    const source = result.fleets.find((f) => f.id === 'fleet-F')!;
    const split = result.fleets.find((f) => f.id === 'fleet-G')!;
    // Source routed; split fleet still docked at the source system.
    expect(source.location.kind).toBe('transit');
    expect(source.ships.map((s) => s.id)).toEqual(['s2', 's3']);
    expect(split.location).toEqual({ kind: 'docked', systemId: 'system-A' });
    expect(split.ships.map((s) => s.id)).toEqual(['s1']);
    // Both commands applied.
    expect(result.trace.map((t) => `${t.type}:${t.outcome}`)).toEqual([
      'split-fleet:applied',
      'route-fleet:applied',
    ]);
  });
});

// -----------------------------------------------------------------------------
// Race B — dueling routes against the same fleet.
// -----------------------------------------------------------------------------
//
// With multi-hop + in-transit re-route, both routes apply: A launches the
// docked fleet toward P1; B re-routes the now-in-transit fleet toward P2.
// Because the route reducer runs entirely before the transit-advance pass, the
// fleet is still at `transitProgress === 0` when B runs — it hasn't physically
// left its origin — so B re-plans the FIRST leg from the origin rather than
// detouring out of the not-yet-travelled P1 leg.

describe('Race B — dueling routes on the same fleet', () => {
  test('A=route(P1), B=route(P2): A launches the fleet; B re-plans the not-yet-moved fleet from its origin', () => {
    const galaxy = makeGalaxy({
      factions: [faction('charter')],
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
      ],
      // A↔B and A↔C (no B↔C lane). Because B re-plans from the origin (A), it
      // takes the direct A→C hop instead of detouring back through A from the
      // not-yet-travelled A→B leg.
      fleets: [dockedFleet('fleet-F', 'charter', 'system-A')],
      hyperlanes: [hyperlane('system-A', 'system-B'), hyperlane('system-A', 'system-C')],
    });
    const commands: IssuedGalaxyCommand[] = [
      routeCmd('A', 'charter', ['fleet-F'], 'planet-B'),
      routeCmd('B', 'charter', ['fleet-F'], 'planet-C'),
    ];
    const result = callWalk(galaxy, commands);

    const fleet = result.fleets.find((f) => f.id === 'fleet-F')!;
    expect(fleet.location.kind).toBe('transit');
    if (fleet.location.kind === 'transit') {
      // Origin unchanged; first leg re-planned straight to system-C.
      expect(fleet.location.fromSystemId).toBe('system-A');
      expect(fleet.location.toSystemId).toBe('system-C');
      expect(fleet.location.transitProgress).toBe(0);
    }
    // Direct hop, no pending waypoints.
    expect(fleet.route).toBeUndefined();
    expect(result.trace.map((t) => `${t.type}:${t.outcome}:${t.reason ?? ''}`)).toEqual([
      'route-fleet:applied:',
      'route-fleet:applied:',
    ]);
  });
});

// -----------------------------------------------------------------------------
// Race C — build + cancel on the same planet (queue starts empty).
// -----------------------------------------------------------------------------
//
// The sort yields A first, so A appends order O17. B's cancel runs and finds
// O17 at queue index ≥ 1, or at 0 if the queue was empty before A. In that case
// O17 is the head, and the cancel no-ops because the head is non-cancellable
// (economy.md).
//
// Tested here with the empty-queue case: A's append makes O17 the
// head (index 0), so B's cancel hits the head-not-cancellable rule.

describe('Race C — build + cancel on the same planet (queue empty)', () => {
  test('A=queue-build(O17), B=cancel-build(O17): A appends O17 at head; B no-ops', () => {
    const galaxy = makeGalaxy({
      factions: [faction('charter', 1000)],
      planets: [planet('planet-A', 'system-A', 'charter', { queue: [] })],
      fleets: [],
      hyperlanes: [],
    });
    const commands: IssuedGalaxyCommand[] = [
      queueBuildCmd('A', 'charter', 'planet-A', ['O17']),
      cancelBuildCmd('B', 'charter', 'planet-A', 'O17'),
    ];
    const result = callWalk(galaxy, commands);

    const p = result.planets.find((pl) => pl.id === 'planet-A')!;
    // O17 is at head, still queued — the cancel ran but was rejected
    // by the head-not-cancellable rule.
    expect(p.production.queue.length).toBe(1);
    expect(p.production.queue[0]!.id).toBe('O17');
    expect(result.trace.map((t) => `${t.type}:${t.outcome}:${t.reason ?? ''}`)).toEqual([
      'queue-build:applied:',
      'cancel-build:no-op:head-not-cancellable',
    ]);
  });

  test('A=queue-build(O17,O18), B=cancel-build(O18): O17 is head, O18 cancels (refunded)', () => {
    // Variant of the doc note: when the batch makes O18 a non-head
    // order, the cancel succeeds and refunds. Pinned here so future
    // changes to the head-only-non-cancellable rule are caught.
    const galaxy = makeGalaxy({
      factions: [faction('charter', 1000)],
      planets: [planet('planet-A', 'system-A', 'charter', { queue: [] })],
      fleets: [],
      hyperlanes: [],
    });
    const startingCredits = 1000;
    const commands: IssuedGalaxyCommand[] = [
      queueBuildCmd('A', 'charter', 'planet-A', ['O17', 'O18']),
      cancelBuildCmd('B', 'charter', 'planet-A', 'O18'),
    ];
    const result = callWalk(galaxy, commands);

    const p = result.planets.find((pl) => pl.id === 'planet-A')!;
    // Only O17 (head) survives; O18 was cancelled and refunded.
    expect(p.production.queue.map((o) => o.id)).toEqual(['O17']);
    // Faction credits: starting - 2 builds + 1 refund = starting - 1 build cost.
    const charter = result.factions.find((f) => f.id === 'charter')!;
    const orderCost = p.production.queue[0]!.creditsPaid;
    expect(charter.credits).toBe(startingCredits - orderCost);
    expect(result.trace.map((t) => `${t.type}:${t.outcome}`)).toEqual([
      'queue-build:applied',
      'cancel-build:applied',
    ]);
  });
});

// -----------------------------------------------------------------------------
// Race D — concurrent deploy-garrison writes on the same planet.
// -----------------------------------------------------------------------------
//
// Unlike the old rally write (last-applied wins on the pointer), deploy-
// garrison consumes the garrison. The first peer's deploy fires; the
// second sees an empty garrison and no-ops with `'garrison-empty'`.

describe('Race D — concurrent deploy-garrison writes', () => {
  test('A=deploy, B=deploy: A succeeds, B no-ops on empty garrison', () => {
    const garrisonShip: ShipInstance = {
      id: 'ship-1',
      shipClass: 'frigate',
      hp: { current: 100, max: 100 },
      xp: 0,
    };
    const galaxy = makeGalaxy({
      factions: [faction('charter')],
      planets: [
        planet('planet-A', 'system-A', 'charter', {
          garrison: [garrisonShip],
        }),
      ],
      fleets: [],
      hyperlanes: [],
    });
    const commands: IssuedGalaxyCommand[] = [
      deployGarrisonCmd('A', 'charter', 'planet-A', 'fleet-A-deploy'),
      deployGarrisonCmd('B', 'charter', 'planet-A', 'fleet-B-deploy'),
    ];
    const result = callWalk(galaxy, commands);

    const p = result.planets.find((pl) => pl.id === 'planet-A')!;
    expect(p.garrison.length).toBe(0);
    // Exactly one fleet should have been spawned — A's.
    const fleetIds = result.fleets.map((f) => f.id);
    expect(fleetIds).toContain('fleet-A-deploy');
    expect(fleetIds).not.toContain('fleet-B-deploy');
    expect(result.trace.map((t) => `${t.type}:${t.outcome}`)).toEqual([
      'deploy-garrison:applied',
      'deploy-garrison:no-op',
    ]);
  });

  test('A=deploy then B=scuttle-garrison: A spawns fleet, B sees empty garrison', () => {
    const garrisonShip: ShipInstance = {
      id: 'ship-1',
      shipClass: 'frigate',
      hp: { current: 100, max: 100 },
      xp: 0,
    };
    const galaxy = makeGalaxy({
      factions: [faction('charter')],
      planets: [
        planet('planet-A', 'system-A', 'charter', {
          garrison: [garrisonShip],
        }),
      ],
      fleets: [],
      hyperlanes: [],
    });
    const commands: IssuedGalaxyCommand[] = [
      deployGarrisonCmd('A', 'charter', 'planet-A', 'fleet-A-deploy'),
      scuttleGarrisonCmd('B', 'charter', 'planet-A'),
    ];
    const result = callWalk(galaxy, commands);

    expect(result.fleets.map((f) => f.id)).toContain('fleet-A-deploy');
    expect(result.trace.map((t) => `${t.type}:${t.outcome}`)).toEqual([
      'deploy-garrison:applied',
      'scuttle-garrison:no-op',
    ]);
  });
});

// -----------------------------------------------------------------------------
// Time-control composition — galaxy-commands.md.
// -----------------------------------------------------------------------------
//
// "TimeControlCommand affects the clock multiplier, not GalaxyState.
// It is applied at end-of-tick, after every other command in the
// flattened list, so no command ordering ever interleaves a clock
// change. Two time-control commands in the same packet … resolve
// last-applied-wins under the same sort."

describe('Time-control composition', () => {
  const HOST_PEER_ID = 'host';

  test('two same-tick time-controls: last-applied wins', () => {
    const galaxy = makeGalaxy({
      factions: [faction('charter')],
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [],
      hyperlanes: [],
    });
    // Both submitted by the host (the only authorized issuer per
    // galaxy-commands.md). The Scheduler delivers them in (cmd-idx asc)
    // order within the host's packet.
    const commands: IssuedGalaxyCommand[] = [
      timeControlCmd(HOST_PEER_ID, 'charter', '2x'),
      timeControlCmd(HOST_PEER_ID, 'charter', '4x'),
    ];
    const result = callWalk(galaxy, commands, HOST_PEER_ID);

    expect(result.appliedTimeMultiplier).toBe(4);
    // Both trace entries are 'applied' (defensive walk applies all
    // host-authored time-controls); the *effective* multiplier is the
    // last one.
    const tcTraces = result.trace.filter((t) => t.type === 'time-control');
    expect(tcTraces.map((t) => t.outcome)).toEqual(['applied', 'applied']);
  });

  test('time-control trace lands AFTER every other command trace', () => {
    // The doc's "applied at end-of-tick, after every other command in
    // the flattened list" guarantee. Even when a time-control command
    // sits at flatten index 0, its trace entry comes last because the
    // time-control reducer runs at the end of the unified walk.
    const galaxy = makeGalaxy({
      factions: [faction('charter', 1000)],
      planets: [planet('planet-A', 'system-A', 'charter', { queue: [] })],
      fleets: [],
      hyperlanes: [],
    });
    const commands: IssuedGalaxyCommand[] = [
      // time-control comes FIRST in the flattened list — but its trace
      // must land LAST (composition rule).
      timeControlCmd(HOST_PEER_ID, 'charter', '2x'),
      queueBuildCmd(HOST_PEER_ID, 'charter', 'planet-A', ['O1']),
    ];
    const result = callWalk(galaxy, commands, HOST_PEER_ID);

    // Order in the trace: queue-build first (it was the first non-TC
    // command), then time-control (deferred to end of walk).
    expect(result.trace.map((t) => t.type)).toEqual(['queue-build', 'time-control']);
    expect(result.appliedTimeMultiplier).toBe(2);
  });

  test('time-control never interleaves: build + TC + build resolves to build, build, then TC', () => {
    // Doc guarantee: "no command ordering ever interleaves a clock
    // change." The two builds run consecutively in their flattened
    // order; the time-control's trace lands at the tail.
    const galaxy = makeGalaxy({
      factions: [faction('charter', 10000)],
      planets: [planet('planet-A', 'system-A', 'charter', { queue: [] })],
      fleets: [],
      hyperlanes: [],
    });
    const commands: IssuedGalaxyCommand[] = [
      queueBuildCmd(HOST_PEER_ID, 'charter', 'planet-A', ['O1']),
      timeControlCmd(HOST_PEER_ID, 'charter', 'pause'),
      queueBuildCmd(HOST_PEER_ID, 'charter', 'planet-A', ['O2']),
    ];
    const result = callWalk(galaxy, commands, HOST_PEER_ID);

    expect(result.trace.map((t) => t.type)).toEqual(['queue-build', 'queue-build', 'time-control']);
    // Both builds applied, in order; queue is [O1, O2].
    const p = result.planets.find((pl) => pl.id === 'planet-A')!;
    expect(p.production.queue.map((o) => o.id)).toEqual(['O1', 'O2']);
    expect(result.appliedTimeMultiplier).toBe(0); // 'pause' → 0
  });

  test('non-host time-control is dropped (defensive walk assertion)', () => {
    // Cross-check with `timeControl.test.ts`: the unified walk
    // forwards `hostPeerId` to the time-control sub-reducer, which
    // drops any peerId that doesn't match.
    const galaxy = makeGalaxy({
      factions: [faction('charter')],
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [],
      hyperlanes: [],
    });
    const commands: IssuedGalaxyCommand[] = [timeControlCmd('non-host', 'charter', '4x')];
    const result = callWalk(galaxy, commands, HOST_PEER_ID);

    expect(result.appliedTimeMultiplier).toBeNull();
    const tcTrace = result.trace.find((t) => t.type === 'time-control')!;
    expect(tcTrace.outcome).toBe('no-op');
    expect(tcTrace.reason).toBe('not-host');
  });
});

// -----------------------------------------------------------------------------
// Walk-level invariants — purity / determinism / pass-through.
// -----------------------------------------------------------------------------

describe('applyCommandsInOrder — purity / determinism', () => {
  test('empty command list passes through state by reference', () => {
    const galaxy = makeGalaxy({
      factions: [faction('charter')],
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [],
      hyperlanes: [],
    });
    const result = callWalk(galaxy, []);
    expect(result.factions).toBe(galaxy.factions);
    expect(result.planets).toBe(galaxy.planets);
    expect(result.fleets).toBe(galaxy.fleets);
    expect(result.trace).toEqual([]);
    expect(result.appliedTimeMultiplier).toBeNull();
  });

  test('does not mutate input galaxy state', () => {
    const galaxy = makeGalaxy({
      factions: [faction('charter', 1000)],
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [dockedFleet('fleet-F', 'charter', 'system-A', ['s1', 's2'])],
      hyperlanes: [],
    });
    const before = JSON.stringify(galaxy);
    callWalk(galaxy, [
      queueBuildCmd('A', 'charter', 'planet-A', ['O1']),
      splitCmd('B', 'charter', 'fleet-F', ['s1'], 'fleet-G'),
    ]);
    expect(JSON.stringify(galaxy)).toBe(before);
  });

  test('same input produces identical output across runs', () => {
    const galaxy = makeGalaxy({
      factions: [faction('charter', 1000)],
      planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
      fleets: [dockedFleet('fleet-F', 'charter', 'system-A', ['s1', 's2'])],
      hyperlanes: [hyperlane('system-A', 'system-B')],
    });
    const commands: IssuedGalaxyCommand[] = [
      routeCmd('A', 'charter', ['fleet-F'], 'planet-B'),
      queueBuildCmd('B', 'charter', 'planet-A', ['O1']),
    ];
    const r1 = callWalk(galaxy, commands);
    const r2 = callWalk(galaxy, commands);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));
  });
});
