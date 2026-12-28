// @vitest-environment jsdom
//
// Galaxy input handler coverage.
//
// `createGalaxyHandlers` listens for `contextmenu` (RMB) on a target
// element. When the click hits a planet AND the current selection is
// a non-empty fleet selection, it filters the selection by multi-hop
// reachability (`findPath`) and submits a single `route-fleet` command.
//
// Tests exercise:
//   - RMB miss (no planet) → no submit.
//   - Empty / planet selection → no submit.
//   - Mixed selection (some reachable, some not) → submits with
//     filtered fleetIds, sorted ascending.
//   - Unreachable source (isolated system) → filtered out.
//   - In-transit fleet routed to the system it is already approaching with no
//     pending hops → filtered out (guaranteed no-op).
//   - All-unreachable selection → no submit at all (handler skips
//     wire entirely so the reducer never sees a guaranteed no-op).

import { describe, expect, test, beforeEach } from 'vitest';

import type {
  Faction,
  Fleet,
  FleetId,
  GalaxyState,
  Hyperlane,
  Planet,
  ShipInstance,
} from '@core/types';
import type { Selection } from '@galaxy/selectionStore';

import {
  createBuildOrderIdGenerator,
  createFleetIdGenerator,
  createGalaxyHandlers,
  isCancelBuildButtonDisabled,
  isCancelRouteDisabled,
  isFleetReorgDisabled,
  isGarrisonActionDisabled,
  isQueueBuildButtonDisabled,
  splitHalfTakeShipIds,
  submitCancelBuild,
  submitCancelRoute,
  submitDeployGarrison,
  submitMergeFleets,
  submitQueueBuild,
  submitRouteForReachableFleets,
  submitScuttleGarrison,
  submitSplitFleet,
  submitTransferShips,
  type GalaxyLocalCommand,
} from '../galaxyHandlers';

// -----------------------------------------------------------------------------
// Builders (mirror the reducer test fixtures so the two suites share a
// mental model of the topology — two systems, one lane, one fleet).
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
    color: '#000',
    credits: 1000,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(id: string, systemId: string, ownerId: string | null): Planet {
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
): Fleet {
  return {
    id,
    ownerFactionId,
    location: {
      kind: 'transit',
      fromSystemId,
      toSystemId,
      transitProgress: 0,
    },
    ships: [ship(`${id}-s0`)],
  };
}

function hyperlane(a: string, b: string): Hyperlane {
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  return { id: `lane-${lo}-${hi}`, endpointASystemId: lo, endpointBSystemId: hi };
}

function makeGalaxy(opts: {
  planets: readonly Planet[];
  fleets: readonly Fleet[];
  hyperlanes: readonly Hyperlane[];
}): GalaxyState {
  const cmp = (a: { id: string }, b: { id: string }): number =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions: [faction('charter'), faction('marshalate')],
    planets: [...opts.planets].sort(cmp),
    fleets: [...opts.fleets].sort(cmp),
    hyperlanes: [...opts.hyperlanes].sort(cmp),
    encounters: [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

// -----------------------------------------------------------------------------
// Test harness
// -----------------------------------------------------------------------------

type Harness = {
  readonly target: HTMLElement;
  readonly submitted: GalaxyLocalCommand[];
  setSelection(s: Selection): void;
  setHit(planetId: string | null): void;
  dispatchRMB(clientX?: number, clientY?: number): MouseEvent;
  dispatchClick(opts?: {
    shiftKey?: boolean;
    button?: number;
    clientX?: number;
    clientY?: number;
  }): MouseEvent;
  dispose(): void;
};

function makeHarness(galaxy: GalaxyState): Harness {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const submitted: GalaxyLocalCommand[] = [];
  let selection: Selection = { kind: 'none' };
  let hit: string | null = null;

  const handlers = createGalaxyHandlers({
    hitTestPlanet: () => hit,
    getSelection: () => selection,
    getGalaxy: () => galaxy,
    submit: (cmd) => submitted.push(cmd),
    target,
  });

  return {
    target,
    submitted,
    setSelection(s) {
      selection = s;
    },
    setHit(planetId) {
      hit = planetId;
    },
    dispatchRMB(clientX = 0, clientY = 0) {
      // Use a real MouseEvent so `instanceof MouseEvent` narrowing
      // inside the handler succeeds. jsdom supports `contextmenu`.
      const e = new MouseEvent('contextmenu', {
        button: 2,
        clientX,
        clientY,
        cancelable: true,
        bubbles: true,
      });
      target.dispatchEvent(e);
      return e;
    },
    dispatchClick({ shiftKey = false, button = 0, clientX = 0, clientY = 0 } = {}) {
      const e = new MouseEvent('click', {
        button,
        shiftKey,
        clientX,
        clientY,
        cancelable: true,
        bubbles: true,
      });
      target.dispatchEvent(e);
      return e;
    },
    dispose() {
      handlers.dispose();
      target.remove();
    },
  };
}

// -----------------------------------------------------------------------------
// Tests
// -----------------------------------------------------------------------------

describe('createGalaxyHandlers — RMB on planet routes selected fleets', () => {
  let h: Harness;

  beforeEach(() => {
    h = makeHarness(
      makeGalaxy({
        planets: [
          planet('planet-A', 'system-A', 'charter'),
          planet('planet-B', 'system-B', null),
          planet('planet-C', 'system-C', null),
        ],
        fleets: [
          dockedFleet('fleet-A', 'charter', 'system-A'),
          dockedFleet('fleet-B', 'charter', 'system-A'),
          // Docked at the isolated system-C — no lane at all, so it has
          // no path to planet-B's system. Probes the unreachable-source
          // filter (multi-hop now, not just adjacency).
          dockedFleet('fleet-C', 'charter', 'system-C'),
          // Not-yet-moved in-transit fleet (transitProgress 0) toward system-B.
          // It is re-planned from its origin (system-A), but routing it to
          // planet-B reproduces its current heading with no extra hops — a
          // guaranteed reducer no-op — so the handler still drops it.
          transitFleet('fleet-T', 'charter', 'system-A', 'system-B'),
        ],
        hyperlanes: [hyperlane('system-A', 'system-B')],
      }),
    );
  });

  test('hit miss → no submit', () => {
    h.setHit(null);
    h.setSelection({ kind: 'fleet', fleetIds: ['fleet-A'] });
    h.dispatchRMB();
    expect(h.submitted).toEqual([]);
    h.dispose();
  });

  test('planet selection → no submit (RMB+planet+planet is reserved for v2)', () => {
    h.setHit('planet-B');
    h.setSelection({ kind: 'planet', planetId: 'planet-A' });
    h.dispatchRMB();
    expect(h.submitted).toEqual([]);
    h.dispose();
  });

  test('empty selection → no submit', () => {
    h.setHit('planet-B');
    h.setSelection({ kind: 'none' });
    h.dispatchRMB();
    expect(h.submitted).toEqual([]);
    h.dispose();
  });

  test('reachable fleet selection → submits route-fleet sorted ascending', () => {
    h.setHit('planet-B');
    h.setSelection({ kind: 'fleet', fleetIds: ['fleet-B', 'fleet-A'] });
    h.dispatchRMB();
    expect(h.submitted.length).toBe(1);
    const cmd = h.submitted[0]!;
    expect(cmd.scope).toEqual({ kind: 'galaxy' });
    expect(cmd.type).toBe('route-fleet');
    const payload = cmd.payload as {
      readonly fleetIds: readonly string[];
      readonly destinationPlanetId: string;
    };
    expect(payload.destinationPlanetId).toBe('planet-B');
    expect(payload.fleetIds).toEqual(['fleet-A', 'fleet-B']);
    h.dispose();
  });

  test('mixed reachable + unreachable selection: filters unreachable, submits reachable subset', () => {
    // fleet-A and fleet-B are at system-A (adjacent to system-B); fleet-C is
    // at system-C with no lane to system-B; fleet-T is in transit. All
    // four are in the selection — only A and B should make it onto the wire.
    h.setHit('planet-B');
    h.setSelection({
      kind: 'fleet',
      fleetIds: ['fleet-A', 'fleet-B', 'fleet-C', 'fleet-T'],
    });
    h.dispatchRMB();
    expect(h.submitted.length).toBe(1);
    const payload = h.submitted[0]!.payload as {
      readonly fleetIds: readonly string[];
    };
    expect(payload.fleetIds).toEqual(['fleet-A', 'fleet-B']);
    h.dispose();
  });

  test('all-unreachable selection → no submit (handler skips the wire)', () => {
    // All selected fleets fail the reachability filter. Skipping the
    // wire entirely saves a guaranteed-no-op trace at the reducer.
    h.setHit('planet-B');
    h.setSelection({ kind: 'fleet', fleetIds: ['fleet-C', 'fleet-T'] });
    h.dispatchRMB();
    expect(h.submitted).toEqual([]);
    h.dispose();
  });

  test('routing to source own planet → no submit (a system is not adjacent to itself)', () => {
    h.setHit('planet-A');
    h.setSelection({ kind: 'fleet', fleetIds: ['fleet-A'] });
    h.dispatchRMB();
    expect(h.submitted).toEqual([]);
    h.dispose();
  });

  test('contextmenu is preventDefaulted on planet hits', () => {
    h.setHit('planet-B');
    h.setSelection({ kind: 'fleet', fleetIds: ['fleet-A'] });
    const e = h.dispatchRMB();
    expect(e.defaultPrevented).toBe(true);
    h.dispose();
  });

  test('contextmenu is NOT preventDefaulted on a hit miss', () => {
    h.setHit(null);
    h.setSelection({ kind: 'fleet', fleetIds: ['fleet-A'] });
    const e = h.dispatchRMB();
    expect(e.defaultPrevented).toBe(false);
    h.dispose();
  });

  test('dispose detaches the listener: subsequent RMB does not submit', () => {
    h.setHit('planet-B');
    h.setSelection({ kind: 'fleet', fleetIds: ['fleet-A'] });
    h.dispose();
    h.dispatchRMB();
    expect(h.submitted).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// Pure helper coverage — `submitRouteForReachableFleets` is exported so
// the host can call it from a hotkey path or a future RMB handler that
// already resolved the planet id without a Three.js raycast. Tests
// exercise it without the DOM event surface.
// -----------------------------------------------------------------------------

describe('submitRouteForReachableFleets', () => {
  test('no-ops the submit when the destination planet is unknown', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
      hyperlanes: [],
    });
    const submitted: GalaxyLocalCommand[] = [];
    submitRouteForReachableFleets(['fleet-1'], 'planet-ghost', galaxy, (c) => submitted.push(c));
    expect(submitted).toEqual([]);
  });

  // `route.confirmed` is the audio-bus seam that makes the
  // route-confirm chime play *immediately* on submit (audio.md), not
  // after the gate commits. The helper fires it only on the success
  // branch so a guaranteed no-op (e.g. unreachable destination) is
  // silent.
  test('emits route.confirmed on successful submit with the target system id', async () => {
    const { audioBus } = await import('@audio/bus');
    const events: Array<{
      readonly fleetIds: readonly string[];
      readonly targetSystemId: string;
    }> = [];
    const handler = (e: {
      readonly fleetIds: readonly string[];
      readonly targetSystemId: string;
    }): void => {
      events.push(e);
    };
    audioBus.on('route.confirmed', handler);
    try {
      const galaxy = makeGalaxy({
        planets: [planet('planet-A', 'system-A', 'charter'), planet('planet-B', 'system-B', null)],
        fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
        hyperlanes: [hyperlane('system-A', 'system-B')],
      });
      submitRouteForReachableFleets(['fleet-1'], 'planet-B', galaxy, () => {});
      expect(events).toEqual([{ fleetIds: ['fleet-1'], targetSystemId: 'system-B' }]);
    } finally {
      audioBus.off('route.confirmed', handler);
    }
  });

  test('re-routes a not-yet-moved in-transit fleet from its origin: a different first hop is submitted', () => {
    // fleet-1 was launched toward system-B but hasn't moved (transitProgress
    // 0 — e.g. ordered while paused), so it is physically still at system-A.
    // Star graph A–B / A–C: re-routing it to planet-C is reachable from the
    // origin (A→C) even though it is NOT reachable from the system it was
    // approaching (B has no lane to C). The handler must use `fromSystemId`
    // and submit. (Pre-fix it used `toSystemId` (B) and dropped the order.)
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
      ],
      fleets: [transitFleet('fleet-1', 'charter', 'system-A', 'system-B')],
      hyperlanes: [hyperlane('system-A', 'system-B'), hyperlane('system-A', 'system-C')],
    });
    const submitted: GalaxyLocalCommand[] = [];
    submitRouteForReachableFleets(['fleet-1'], 'planet-C', galaxy, (c) => submitted.push(c));
    expect(submitted.length).toBe(1);
    const payload = submitted[0]!.payload as {
      readonly fleetIds: readonly string[];
      readonly destinationPlanetId: string;
    };
    expect(payload.fleetIds).toEqual(['fleet-1']);
    expect(payload.destinationPlanetId).toBe('planet-C');
  });

  test('drops a not-yet-moved in-transit fleet re-routed to its current heading (guaranteed no-op)', () => {
    // Re-routing the progress-0 fleet back to planet-B (where it is already
    // headed, no extra hops) reproduces its heading + route, which the reducer
    // no-ops by reference. The handler skips the wire so no route-confirm fires.
    const galaxy = makeGalaxy({
      planets: [
        planet('planet-A', 'system-A', 'charter'),
        planet('planet-B', 'system-B', null),
        planet('planet-C', 'system-C', null),
      ],
      fleets: [transitFleet('fleet-1', 'charter', 'system-A', 'system-B')],
      hyperlanes: [hyperlane('system-A', 'system-B'), hyperlane('system-A', 'system-C')],
    });
    const submitted: GalaxyLocalCommand[] = [];
    submitRouteForReachableFleets(['fleet-1'], 'planet-B', galaxy, (c) => submitted.push(c));
    expect(submitted).toEqual([]);
  });

  test('does NOT emit route.confirmed when the helper would no-op (unknown destination)', async () => {
    const { audioBus } = await import('@audio/bus');
    const events: unknown[] = [];
    const handler = (): void => {
      events.push({});
    };
    audioBus.on('route.confirmed', handler);
    try {
      const galaxy = makeGalaxy({
        planets: [planet('planet-A', 'system-A', 'charter')],
        fleets: [dockedFleet('fleet-1', 'charter', 'system-A')],
        hyperlanes: [],
      });
      submitRouteForReachableFleets(['fleet-1'], 'planet-ghost', galaxy, () => {});
      expect(events).toEqual([]);
    } finally {
      audioBus.off('route.confirmed', handler);
    }
  });
});

// -----------------------------------------------------------------------------
// Build / cancel-build dispatch helpers
//
// These helpers are pure functions over inputs; the panel owns the wiring
// between Solid components and `Session.submit`. The tests assert:
//   - `createBuildOrderIdGenerator` mints unique, monotonic ids prefixed by
//     the peer namespace (so two peers' counters never collide on the wire);
//   - `submitQueueBuild` produces ONE command with the correct payload shape
//     (galaxy-commands.md quantity shorthand: quantity=5 ⇒ one command with
//     `quantity:5` + 5 newOrderIds, NOT 5 separate commands);
//   - `submitCancelBuild` references the order by id (not queue index);
//   - `isCancelBuildButtonDisabled` mirrors economy.md — head row
//     non-cancellable, non-owner cannot cancel;
//   - `isQueueBuildButtonDisabled` mirrors the reducer (economy.md, Building
//     ships) — non-owner / wrong quantity / insufficient credits all disable.
// -----------------------------------------------------------------------------

describe('createBuildOrderIdGenerator', () => {
  test('mints monotonic ids prefixed by the peer namespace', () => {
    const gen = createBuildOrderIdGenerator('peer-A');
    expect(gen()).toBe('peer-A-build-0');
    expect(gen()).toBe('peer-A-build-1');
    expect(gen()).toBe('peer-A-build-2');
  });

  test('two generators do not share counter state (per-instance counter)', () => {
    const a = createBuildOrderIdGenerator('peer-A');
    const b = createBuildOrderIdGenerator('peer-B');
    expect(a()).toBe('peer-A-build-0');
    expect(b()).toBe('peer-B-build-0');
    expect(a()).toBe('peer-A-build-1');
    expect(b()).toBe('peer-B-build-1');
  });
});

describe('submitQueueBuild', () => {
  test('quantity=1 emits one command with one newOrderId', () => {
    const submitted: GalaxyLocalCommand[] = [];
    const gen = createBuildOrderIdGenerator('peer-A');
    submitQueueBuild({
      planetId: 'planet-A',
      shipTemplateId: 'frigate',
      quantity: 1,
      mintOrderId: gen,
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    const cmd = submitted[0]!;
    expect(cmd.scope).toEqual({ kind: 'galaxy' });
    expect(cmd.type).toBe('queue-build');
    expect(cmd.payload).toEqual({
      planetId: 'planet-A',
      shipTemplateId: 'frigate',
      quantity: 1,
      newOrderIds: ['peer-A-build-0'],
    });
  });

  test('quantity=5 emits ONE command with quantity:5 + 5 newOrderIds (not 5 commands)', () => {
    // Per galaxy-commands.md quantity shorthand. Critical contract:
    // bursts come through the wire as a single command with a batched
    // payload, not as N separate appends.
    const submitted: GalaxyLocalCommand[] = [];
    const gen = createBuildOrderIdGenerator('peer-A');
    submitQueueBuild({
      planetId: 'planet-A',
      shipTemplateId: 'cruiser',
      quantity: 5,
      mintOrderId: gen,
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    const payload = submitted[0]!.payload as {
      readonly planetId: string;
      readonly shipTemplateId: string;
      readonly quantity: number;
      readonly newOrderIds: readonly string[];
    };
    expect(payload.quantity).toBe(5);
    expect(payload.newOrderIds).toEqual([
      'peer-A-build-0',
      'peer-A-build-1',
      'peer-A-build-2',
      'peer-A-build-3',
      'peer-A-build-4',
    ]);
    expect(payload.shipTemplateId).toBe('cruiser');
  });

  test('quantity=10 emits ONE command with quantity:10 + 10 newOrderIds', () => {
    const submitted: GalaxyLocalCommand[] = [];
    const gen = createBuildOrderIdGenerator('peer-A');
    submitQueueBuild({
      planetId: 'planet-A',
      shipTemplateId: 'frigate',
      quantity: 10,
      mintOrderId: gen,
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    const payload = submitted[0]!.payload as { newOrderIds: readonly string[] };
    expect(payload.newOrderIds.length).toBe(10);
  });

  test('quantity < 1 does not submit (handler skips the wire)', () => {
    const submitted: GalaxyLocalCommand[] = [];
    const gen = createBuildOrderIdGenerator('peer-A');
    submitQueueBuild({
      planetId: 'planet-A',
      shipTemplateId: 'frigate',
      quantity: 0,
      mintOrderId: gen,
      submit: (c) => submitted.push(c),
    });
    submitQueueBuild({
      planetId: 'planet-A',
      shipTemplateId: 'frigate',
      quantity: -3,
      mintOrderId: gen,
      submit: (c) => submitted.push(c),
    });
    expect(submitted).toEqual([]);
  });

  test('non-integer quantity does not submit', () => {
    const submitted: GalaxyLocalCommand[] = [];
    const gen = createBuildOrderIdGenerator('peer-A');
    submitQueueBuild({
      planetId: 'planet-A',
      shipTemplateId: 'frigate',
      quantity: 2.5,
      mintOrderId: gen,
      submit: (c) => submitted.push(c),
    });
    expect(submitted).toEqual([]);
  });
});

describe('submitCancelBuild', () => {
  test('emits one cancel-build command referencing the order by id', () => {
    const submitted: GalaxyLocalCommand[] = [];
    submitCancelBuild({
      planetId: 'planet-A',
      orderId: 'peer-A-build-7',
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    const cmd = submitted[0]!;
    expect(cmd.scope).toEqual({ kind: 'galaxy' });
    expect(cmd.type).toBe('cancel-build');
    expect(cmd.payload).toEqual({
      planetId: 'planet-A',
      orderId: 'peer-A-build-7',
    });
  });
});

describe('isCancelBuildButtonDisabled', () => {
  const ownedPlanet = planet('planet-A', 'system-A', 'charter');
  const enemyPlanet = planet('planet-A', 'system-A', 'marshalate');
  const unownedPlanet = planet('planet-A', 'system-A', null);

  test('head row (orderIndex === 0) is disabled — head is non-cancellable', () => {
    expect(isCancelBuildButtonDisabled(ownedPlanet, 0, 'charter')).toBe(true);
  });

  test('non-head row (orderIndex >= 1) on owned planet is enabled', () => {
    expect(isCancelBuildButtonDisabled(ownedPlanet, 1, 'charter')).toBe(false);
    expect(isCancelBuildButtonDisabled(ownedPlanet, 5, 'charter')).toBe(false);
  });

  test('enemy-owned planet disables every row, including non-head', () => {
    expect(isCancelBuildButtonDisabled(enemyPlanet, 0, 'charter')).toBe(true);
    expect(isCancelBuildButtonDisabled(enemyPlanet, 1, 'charter')).toBe(true);
    expect(isCancelBuildButtonDisabled(enemyPlanet, 5, 'charter')).toBe(true);
  });

  test('unowned planet disables every row', () => {
    expect(isCancelBuildButtonDisabled(unownedPlanet, 1, 'charter')).toBe(true);
  });
});

describe('isQueueBuildButtonDisabled', () => {
  const ownedPlanet = planet('planet-A', 'system-A', 'charter');
  const enemyPlanet = planet('planet-A', 'system-A', 'marshalate');

  test('owned planet with sufficient credits enables the button', () => {
    expect(
      isQueueBuildButtonDisabled({
        planet: ownedPlanet,
        localFactionId: 'charter',
        factionCredits: 1000,
        costPerShip: 100,
        quantity: 5,
      }),
    ).toBe(false);
  });

  test('enemy-owned planet disables the button', () => {
    expect(
      isQueueBuildButtonDisabled({
        planet: enemyPlanet,
        localFactionId: 'charter',
        factionCredits: 1000,
        costPerShip: 100,
        quantity: 1,
      }),
    ).toBe(true);
  });

  test('insufficient credits for the full batch disables the button (no partial enqueue)', () => {
    // Insufficient credits no-op the entire command (economy.md). The
    // optimistic check must mirror that — if the faction can't afford
    // `costPerShip * quantity`, the button is disabled. Even one credit
    // short blocks the click.
    expect(
      isQueueBuildButtonDisabled({
        planet: ownedPlanet,
        localFactionId: 'charter',
        factionCredits: 499,
        costPerShip: 100,
        quantity: 5,
      }),
    ).toBe(true);
    expect(
      isQueueBuildButtonDisabled({
        planet: ownedPlanet,
        localFactionId: 'charter',
        factionCredits: 500,
        costPerShip: 100,
        quantity: 5,
      }),
    ).toBe(false);
  });

  test('quantity < 1 disables the button', () => {
    expect(
      isQueueBuildButtonDisabled({
        planet: ownedPlanet,
        localFactionId: 'charter',
        factionCredits: 10000,
        costPerShip: 100,
        quantity: 0,
      }),
    ).toBe(true);
  });
});

// -----------------------------------------------------------------------------
// Garrison dispatch helpers (galaxy-commands.md)
//
// `deploy-garrison` promotes the entire planet garrison to a docked fleet.
// `scuttle-garrison` wipes the garrison without forming a fleet.
// Both verbs require ownership + non-empty garrison.
// -----------------------------------------------------------------------------

describe('submitDeployGarrison helper', () => {
  test('emits a deploy-garrison command with planet + new fleet id', () => {
    const submitted: GalaxyLocalCommand[] = [];
    submitDeployGarrison({
      planetId: 'planet-A',
      newFleetId: 'peer-A-fleet-0',
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    expect(submitted[0]).toEqual({
      scope: { kind: 'galaxy' },
      type: 'deploy-garrison',
      payload: { planetId: 'planet-A', newFleetId: 'peer-A-fleet-0' },
    });
  });
});

describe('submitScuttleGarrison helper', () => {
  test('emits a scuttle-garrison command with planetId only', () => {
    const submitted: GalaxyLocalCommand[] = [];
    submitScuttleGarrison({
      planetId: 'planet-A',
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    expect(submitted[0]).toEqual({
      scope: { kind: 'galaxy' },
      type: 'scuttle-garrison',
      payload: { planetId: 'planet-A' },
    });
  });
});

describe('isGarrisonActionDisabled', () => {
  function planetWithGarrison(id: string, ownerId: string | null, garrisonSize: number): Planet {
    const garrison: ShipInstance[] = [];
    for (let i = 0; i < garrisonSize; i++) {
      garrison.push({
        id: `${id}-ship-${i}`,
        shipClass: 'frigate',
        hp: { current: 100, max: 100 },
        xp: 0,
      });
    }
    return {
      id,
      systemId: `system-${id}`,
      ownerId,
      production: { queue: [] },
      garrison,
      captureProgress: { factionId: null, progress: 0 },
      position: { x: 0, y: 0 },
    };
  }

  test('owner with non-empty garrison → enabled', () => {
    expect(isGarrisonActionDisabled(planetWithGarrison('p', 'charter', 2), 'charter')).toBe(false);
  });

  test('non-owner → disabled', () => {
    expect(isGarrisonActionDisabled(planetWithGarrison('p', 'marshalate', 2), 'charter')).toBe(
      true,
    );
    expect(isGarrisonActionDisabled(planetWithGarrison('p', null, 2), 'charter')).toBe(true);
  });

  test('owner with empty garrison → disabled', () => {
    expect(isGarrisonActionDisabled(planetWithGarrison('p', 'charter', 0), 'charter')).toBe(true);
  });
});

// -----------------------------------------------------------------------------
// Fleet command dispatch helpers (cancel-route / split / merge / transfer + the
// matching button-disable predicates).
// -----------------------------------------------------------------------------

describe('createFleetIdGenerator', () => {
  test('mints monotonic fleet ids prefixed by the peer namespace', () => {
    const gen = createFleetIdGenerator('peer-A');
    expect(gen()).toBe('peer-A-fleet-0');
    expect(gen()).toBe('peer-A-fleet-1');
    expect(gen()).toBe('peer-A-fleet-2');
  });

  test('two generators do not share counter state (per-instance counter)', () => {
    const a = createFleetIdGenerator('peer-A');
    const b = createFleetIdGenerator('peer-B');
    expect(a()).toBe('peer-A-fleet-0');
    expect(b()).toBe('peer-B-fleet-0');
    expect(a()).toBe('peer-A-fleet-1');
  });
});

describe('submitCancelRoute', () => {
  test('emits cancel-route with only own-faction in-transit fleets, sorted asc', () => {
    // galaxy-commands.md — cancel-route only meaningful while
    // location.kind === 'transit'. Mixed selection: drop docked + drop
    // enemy + drop unknown id.
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [
        transitFleet('fleet-T2', 'charter', 'system-A', 'system-B'),
        transitFleet('fleet-T1', 'charter', 'system-A', 'system-B'),
        dockedFleet('fleet-D', 'charter', 'system-A'),
        transitFleet('fleet-Enemy', 'marshalate', 'system-A', 'system-B'),
      ],
      hyperlanes: [],
    });
    const submitted: GalaxyLocalCommand[] = [];
    submitCancelRoute({
      fleetIds: ['fleet-T2', 'fleet-T1', 'fleet-D', 'fleet-Enemy', 'fleet-Ghost'],
      galaxy,
      localFactionId: 'charter',
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    const cmd = submitted[0]!;
    expect(cmd.scope).toEqual({ kind: 'galaxy' });
    expect(cmd.type).toBe('cancel-route');
    expect(cmd.payload).toEqual({ fleetIds: ['fleet-T1', 'fleet-T2'] });
  });

  test('no-ops the wire when no selected fleet is in transit (handler skips)', () => {
    const galaxy = makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets: [dockedFleet('fleet-D', 'charter', 'system-A')],
      hyperlanes: [],
    });
    const submitted: GalaxyLocalCommand[] = [];
    submitCancelRoute({
      fleetIds: ['fleet-D'],
      galaxy,
      localFactionId: 'charter',
      submit: (c) => submitted.push(c),
    });
    expect(submitted).toEqual([]);
  });
});

describe('submitSplitFleet', () => {
  test('emits split-fleet with the typed payload', () => {
    const submitted: GalaxyLocalCommand[] = [];
    submitSplitFleet({
      fleetId: 'fleet-1',
      takeShipIds: ['s1', 's2'],
      newFleetId: 'peer-A-fleet-0',
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    expect(submitted[0]).toEqual({
      scope: { kind: 'galaxy' },
      type: 'split-fleet',
      payload: {
        fleetId: 'fleet-1',
        takeShipIds: ['s1', 's2'],
        newFleetId: 'peer-A-fleet-0',
      },
    });
  });
});

describe('submitMergeFleets', () => {
  test('emits merge-fleets with fleetIds sorted asc (survivor = min by reducer)', () => {
    const submitted: GalaxyLocalCommand[] = [];
    submitMergeFleets({
      fleetIds: ['fleet-Z', 'fleet-A', 'fleet-M'],
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    expect(submitted[0]!.payload).toEqual({
      fleetIds: ['fleet-A', 'fleet-M', 'fleet-Z'],
    });
  });

  test('< 2 fleet ids is a no-op (handler skips the wire)', () => {
    const submitted: GalaxyLocalCommand[] = [];
    submitMergeFleets({ fleetIds: [], submit: (c) => submitted.push(c) });
    submitMergeFleets({
      fleetIds: ['fleet-A'],
      submit: (c) => submitted.push(c),
    });
    expect(submitted).toEqual([]);
  });
});

describe('submitTransferShips', () => {
  test('emits transfer-ships with the typed payload', () => {
    const submitted: GalaxyLocalCommand[] = [];
    submitTransferShips({
      fromFleetId: 'fleet-1',
      toFleetId: 'fleet-2',
      shipIds: ['s1', 's2'],
      submit: (c) => submitted.push(c),
    });
    expect(submitted.length).toBe(1);
    expect(submitted[0]).toEqual({
      scope: { kind: 'galaxy' },
      type: 'transfer-ships',
      payload: {
        fromFleetId: 'fleet-1',
        toFleetId: 'fleet-2',
        shipIds: ['s1', 's2'],
      },
    });
  });

  test('fromFleetId === toFleetId is a no-op (handler skips the wire)', () => {
    const submitted: GalaxyLocalCommand[] = [];
    submitTransferShips({
      fromFleetId: 'fleet-1',
      toFleetId: 'fleet-1',
      shipIds: ['s1'],
      submit: (c) => submitted.push(c),
    });
    expect(submitted).toEqual([]);
  });

  test('empty shipIds is a no-op', () => {
    const submitted: GalaxyLocalCommand[] = [];
    submitTransferShips({
      fromFleetId: 'fleet-1',
      toFleetId: 'fleet-2',
      shipIds: [],
      submit: (c) => submitted.push(c),
    });
    expect(submitted).toEqual([]);
  });
});

describe('isFleetReorgDisabled', () => {
  test('docked own-faction fleet is enabled', () => {
    expect(isFleetReorgDisabled(dockedFleet('fleet-1', 'charter', 'system-A'), 'charter')).toBe(
      false,
    );
  });

  test('in-transit fleet is disabled (fleets.md forbids mid-transit reorg)', () => {
    expect(
      isFleetReorgDisabled(transitFleet('fleet-1', 'charter', 'system-A', 'system-B'), 'charter'),
    ).toBe(true);
  });

  test('non-owner fleet is disabled', () => {
    expect(isFleetReorgDisabled(dockedFleet('fleet-1', 'marshalate', 'system-A'), 'charter')).toBe(
      true,
    );
  });
});

describe('isCancelRouteDisabled', () => {
  function galaxyWith(fleets: readonly import('@core/types').Fleet[]) {
    return makeGalaxy({
      planets: [planet('planet-A', 'system-A', 'charter')],
      fleets,
      hyperlanes: [],
    });
  }

  test('enabled when at least one own-faction fleet is in transit', () => {
    const galaxy = galaxyWith([
      dockedFleet('fleet-D', 'charter', 'system-A'),
      transitFleet('fleet-T', 'charter', 'system-A', 'system-B'),
    ]);
    expect(
      isCancelRouteDisabled({
        fleetIds: ['fleet-D', 'fleet-T'],
        galaxy,
        localFactionId: 'charter',
      }),
    ).toBe(false);
  });

  test('disabled when no selected fleet is in transit', () => {
    const galaxy = galaxyWith([dockedFleet('fleet-D', 'charter', 'system-A')]);
    expect(
      isCancelRouteDisabled({
        fleetIds: ['fleet-D'],
        galaxy,
        localFactionId: 'charter',
      }),
    ).toBe(true);
  });

  test('disabled when only enemy fleets are in transit', () => {
    const galaxy = galaxyWith([transitFleet('fleet-Enemy', 'marshalate', 'system-A', 'system-B')]);
    expect(
      isCancelRouteDisabled({
        fleetIds: ['fleet-Enemy'],
        galaxy,
        localFactionId: 'charter',
      }),
    ).toBe(true);
  });

  test('disabled on empty selection', () => {
    expect(
      isCancelRouteDisabled({
        fleetIds: [],
        galaxy: galaxyWith([]),
        localFactionId: 'charter',
      }),
    ).toBe(true);
  });
});

describe('splitHalfTakeShipIds', () => {
  test('returns the lower-id half (rounded down) of a fleet ship list', () => {
    // 4 ships → lower 2 ids in the new fleet (deterministic split-half).
    const fleet = dockedFleet('fleet-1', 'charter', 'system-A');
    const fourShipFleet: import('@core/types').Fleet = {
      ...fleet,
      ships: [
        { id: 'd', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
        { id: 'a', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
        { id: 'c', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
        { id: 'b', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
      ],
    };
    expect(splitHalfTakeShipIds(fourShipFleet)).toEqual(['a', 'b']);
  });

  test('odd-count fleet rounds down (3 → 1 ship to new)', () => {
    const fleet = dockedFleet('fleet-1', 'charter', 'system-A');
    const threeShipFleet: import('@core/types').Fleet = {
      ...fleet,
      ships: [
        { id: 'b', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
        { id: 'a', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
        { id: 'c', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 },
      ],
    };
    expect(splitHalfTakeShipIds(threeShipFleet)).toEqual(['a']);
  });

  test('< 2 ships returns empty (split would empty the source — fleets.md)', () => {
    const oneShip = dockedFleet('fleet-1', 'charter', 'system-A');
    expect(splitHalfTakeShipIds(oneShip)).toEqual([]);
  });
});
