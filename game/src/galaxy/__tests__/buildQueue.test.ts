// @vitest-environment node
//
// Build queue lifecycle coverage. Pinned behaviours per economy.md
// (build queue) and galaxy-commands.md (queue-build / cancel-build
// reference shapes):
//   1. ENQUEUE: 5-frigate enqueue debits credits exactly; insufficient
//      credits no-ops the entire command; non-owner is a silent no-op;
//      `build.queued` events fire once per appended order in payload
//      order; `BuildOrder.ticksRemaining` is `buildSecondsFor *
//      SIM_TICK_HZ`.
//   2. CANCEL: waiting-order cancel refunds `creditsPaid` in full; head
//      cancel silently no-ops; missing-order silently no-ops.
//   3. CAPTURE: ownership transition clears the entire queue with NO
//      refund (economy.md).
//   4. RACE: two same-tick `queue-build` + one same-tick `cancel-build`
//      against the second order's id resolves deterministically.
//   5. PROGRESS / COMPLETE: per-tick decrement reaches zero, head pops,
//      ship lands in garrison, `build.complete` event fires.

import { describe, expect, test } from 'vitest';

import {
  cruiserCost,
  destroyerCost,
  frigateBuildSeconds,
  frigateCost,
  hpForClass,
  startingCredits,
} from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type {
  BuildOrder,
  Faction,
  FactionId,
  Fleet,
  GalaxyState,
  Planet,
  ShipInstance,
} from '@core/types';

import {
  createBuildOrderIdGenerator,
  submitQueueBuild,
  type GalaxyLocalCommand,
} from '@input/galaxyHandlers';

import { applyBuildCommands, type ApplyBuildCommandsResult } from '../buildQueue';
import type { IssuedGalaxyCommand, QueueBuildCommand } from '../commands';
import { galaxyTick } from '../tick';

// -----------------------------------------------------------------------------
// Builders
// -----------------------------------------------------------------------------

function faction(id: FactionId, credits: number): Faction {
  return {
    id,
    name: id,
    color: '#000000',
    credits,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(id: string, ownerId: FactionId | null): Planet {
  return {
    id,
    systemId: id.replace('planet-', 'system-'),
    ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

function makeGalaxy(opts: {
  factions: readonly Faction[];
  planets: readonly Planet[];
  fleets?: readonly Fleet[];
}): GalaxyState {
  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions: [...opts.factions].sort(compareById),
    planets: [...opts.planets].sort(compareById),
    fleets: [...(opts.fleets ?? [])].sort(compareById),
    hyperlanes: [],
    encounters: [],
    techState: Object.fromEntries(opts.factions.map((f) => [f.id, {}])),
    victoryRule: 'eliminate',
  };
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function queueBuild(
  factionId: FactionId,
  planetId: string,
  shipTemplateId: 'frigate' | 'cruiser' | 'destroyer',
  quantity: number,
  orderIdPrefix: string,
): IssuedGalaxyCommand {
  const newOrderIds: string[] = [];
  for (let i = 0; i < quantity; i++) {
    newOrderIds.push(`${orderIdPrefix}-${i}`);
  }
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: {
      type: 'queue-build',
      payload: { planetId, shipTemplateId, quantity, newOrderIds },
    },
  };
}

function cancelBuild(factionId: FactionId, planetId: string, orderId: string): IssuedGalaxyCommand {
  return {
    factionId,
    peerId: `peer-${factionId}`,
    command: {
      type: 'cancel-build',
      payload: { planetId, orderId },
    },
  };
}

function findFaction(g: GalaxyState, id: FactionId): Faction {
  return g.factions.find((f) => f.id === id)!;
}

function findPlanet(g: GalaxyState, id: string): Planet {
  return g.planets.find((p) => p.id === id)!;
}

// -----------------------------------------------------------------------------
// ENQUEUE
// -----------------------------------------------------------------------------

describe('queue-build — enqueue', () => {
  test('5-frigate enqueue debits credits exactly and appends 5 orders', () => {
    // Provision enough credits for 5 frigates so this test stays
    // independent of `startingCredits` tuning.
    const seedCredits = 5 * frigateCost;
    const initial = makeGalaxy({
      factions: [faction('charter', seedCredits)],
      planets: [planet('planet-A', 'charter')],
    });
    const cmd = queueBuild('charter', 'planet-A', 'frigate', 5, 'O');
    const { next, buildQueuedEvents, commandTrace } = galaxyTick(initial, [cmd]);

    // Credits fully debited.
    const charter = findFaction(next, 'charter');
    expect(charter.credits).toBe(0);

    // Five build orders appended in newOrderIds[] order. After PROGRESS
    // runs this tick, the head's ticksRemaining is `frigateBuildSeconds
    // * SIM_TICK_HZ - 1`; the rest are at the un-decremented value.
    const headPlanet = findPlanet(next, 'planet-A');
    expect(headPlanet.production.queue.length).toBe(5);
    const expectedTicks = frigateBuildSeconds * SIM_TICK_HZ;
    expect(headPlanet.production.queue[0]!.id).toBe('O-0');
    expect(headPlanet.production.queue[0]!.ticksRemaining).toBe(expectedTicks - 1);
    for (let i = 1; i < 5; i++) {
      expect(headPlanet.production.queue[i]!.id).toBe(`O-${i}`);
      expect(headPlanet.production.queue[i]!.ticksRemaining).toBe(expectedTicks);
      expect(headPlanet.production.queue[i]!.creditsPaid).toBe(frigateCost);
      expect(headPlanet.production.queue[i]!.shipClass).toBe('frigate');
    }

    // Five build.queued events emitted, in order.
    expect(buildQueuedEvents.length).toBe(5);
    for (const event of buildQueuedEvents) {
      expect(event.planetId).toBe('planet-A');
      expect(event.shipClass).toBe('frigate');
    }

    // Trace records one applied entry.
    expect(commandTrace.length).toBe(1);
    expect(commandTrace[0]!.outcome).toBe('applied');
    expect(commandTrace[0]!.type).toBe('queue-build');
  });

  test('insufficient credits no-ops the entire command (no partial enqueue)', () => {
    const initial = makeGalaxy({
      // Enough for 1 cruiser, not 2.
      factions: [faction('charter', cruiserCost + 50)],
      planets: [planet('planet-A', 'charter')],
    });
    const cmd = queueBuild('charter', 'planet-A', 'cruiser', 2, 'O');
    const { next, buildQueuedEvents, commandTrace } = galaxyTick(initial, [cmd]);

    // Credits unchanged.
    expect(findFaction(next, 'charter').credits).toBe(cruiserCost + 50);
    // Queue empty (no partial enqueue).
    expect(findPlanet(next, 'planet-A').production.queue).toEqual([]);
    // No queued events.
    expect(buildQueuedEvents).toEqual([]);
    // Trace records the no-op.
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('insufficient-credits');
  });

  test('non-owner queue-build silently no-ops', () => {
    const initial = makeGalaxy({
      factions: [faction('charter', startingCredits), faction('marshalate', startingCredits)],
      planets: [planet('planet-A', 'charter')],
    });
    // Marshalate tries to queue on Charter's planet.
    const cmd = queueBuild('marshalate', 'planet-A', 'frigate', 1, 'O');
    const { next, commandTrace } = galaxyTick(initial, [cmd]);

    // Neither faction is debited.
    expect(findFaction(next, 'charter').credits).toBe(startingCredits);
    expect(findFaction(next, 'marshalate').credits).toBe(startingCredits);
    // Planet queue still empty.
    expect(findPlanet(next, 'planet-A').production.queue).toEqual([]);
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('not-owner');
  });

  test('queue-build against an unowned planet silently no-ops', () => {
    const initial = makeGalaxy({
      factions: [faction('charter', startingCredits)],
      planets: [planet('planet-A', null)],
    });
    const cmd = queueBuild('charter', 'planet-A', 'frigate', 1, 'O');
    const { commandTrace } = galaxyTick(initial, [cmd]);
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('not-owner');
  });

  test('quantity / newOrderIds mismatch silently no-ops', () => {
    const initial = makeGalaxy({
      factions: [faction('charter', startingCredits)],
      planets: [planet('planet-A', 'charter')],
    });
    const bad: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'queue-build',
        payload: {
          planetId: 'planet-A',
          shipTemplateId: 'frigate',
          quantity: 3,
          newOrderIds: ['O-0', 'O-1'], // length 2 ≠ quantity 3
        },
      },
    };
    const { next, commandTrace } = galaxyTick(initial, [bad]);
    expect(findFaction(next, 'charter').credits).toBe(startingCredits);
    expect(findPlanet(next, 'planet-A').production.queue).toEqual([]);
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('invalid-quantity');
  });
});

// -----------------------------------------------------------------------------
// CANCEL
// -----------------------------------------------------------------------------

describe('cancel-build', () => {
  test('cancelling a waiting order refunds creditsPaid in full', () => {
    // Seed two existing orders (non-head + head) on the planet directly
    // — bypasses the enqueue path so we can isolate cancel semantics.
    const head: BuildOrder = {
      id: 'order-head',
      shipClass: 'frigate',
      creditsPaid: frigateCost,
      ticksRemaining: 100,
      enqueuedAtTick: 0,
    };
    const waiting: BuildOrder = {
      id: 'order-waiting',
      shipClass: 'destroyer',
      creditsPaid: destroyerCost,
      ticksRemaining: destroyerCost,
      enqueuedAtTick: 0,
    };
    const seededPlanet: Planet = {
      ...planet('planet-A', 'charter'),
      production: { queue: [head, waiting] },
    };
    const initial = makeGalaxy({
      factions: [faction('charter', 0)],
      planets: [seededPlanet],
    });

    const cmd = cancelBuild('charter', 'planet-A', 'order-waiting');
    const { next, commandTrace } = galaxyTick(initial, [cmd]);

    // Refund landed in faction credits.
    expect(findFaction(next, 'charter').credits).toBe(destroyerCost);
    // Queue still has the head (which got its tick decrement); the
    // waiting order is gone.
    const queue = findPlanet(next, 'planet-A').production.queue;
    expect(queue.length).toBe(1);
    expect(queue[0]!.id).toBe('order-head');
    expect(queue[0]!.ticksRemaining).toBe(99);
    // Trace is `applied`.
    expect(commandTrace[0]!.outcome).toBe('applied');
  });

  test('cancelling the head order silently no-ops (head is non-cancellable)', () => {
    const head: BuildOrder = {
      id: 'order-head',
      shipClass: 'frigate',
      creditsPaid: frigateCost,
      ticksRemaining: 100,
      enqueuedAtTick: 0,
    };
    const seededPlanet: Planet = {
      ...planet('planet-A', 'charter'),
      production: { queue: [head] },
    };
    const initial = makeGalaxy({
      factions: [faction('charter', 0)],
      planets: [seededPlanet],
    });

    const cmd = cancelBuild('charter', 'planet-A', 'order-head');
    const { next, commandTrace } = galaxyTick(initial, [cmd]);

    // No refund.
    expect(findFaction(next, 'charter').credits).toBe(0);
    // Queue intact (head got its tick decrement, but it's still there).
    const queue = findPlanet(next, 'planet-A').production.queue;
    expect(queue.length).toBe(1);
    expect(queue[0]!.id).toBe('order-head');
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('head-not-cancellable');
  });

  test('cancelling a non-existent order silently no-ops', () => {
    const initial = makeGalaxy({
      factions: [faction('charter', startingCredits)],
      planets: [planet('planet-A', 'charter')],
    });
    const cmd = cancelBuild('charter', 'planet-A', 'O-ghost');
    const { next, commandTrace } = galaxyTick(initial, [cmd]);
    expect(findFaction(next, 'charter').credits).toBe(startingCredits);
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('order-not-found');
  });

  test('non-owner cancel silently no-ops (no refund leaked)', () => {
    const head: BuildOrder = {
      id: 'order-head',
      shipClass: 'frigate',
      creditsPaid: frigateCost,
      ticksRemaining: 100,
      enqueuedAtTick: 0,
    };
    const waiting: BuildOrder = {
      id: 'order-waiting',
      shipClass: 'frigate',
      creditsPaid: frigateCost,
      ticksRemaining: 100,
      enqueuedAtTick: 0,
    };
    const seededPlanet: Planet = {
      ...planet('planet-A', 'charter'),
      production: { queue: [head, waiting] },
    };
    const initial = makeGalaxy({
      factions: [faction('charter', 0), faction('marshalate', 0)],
      planets: [seededPlanet],
    });

    const cmd = cancelBuild('marshalate', 'planet-A', 'order-waiting');
    const { next, commandTrace } = galaxyTick(initial, [cmd]);
    // Charter's credits unchanged.
    expect(findFaction(next, 'charter').credits).toBe(0);
    expect(findFaction(next, 'marshalate').credits).toBe(0);
    // Queue intact.
    expect(findPlanet(next, 'planet-A').production.queue.length).toBe(2);
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('not-owner');
  });
});

// -----------------------------------------------------------------------------
// CAPTURE — queue clears in full with NO refund
// -----------------------------------------------------------------------------

describe('capture clears build queue', () => {
  test('Owned(charter) → Unowned: queue cleared, no credits refunded', () => {
    // Seed a charter-owned planet with a 3-deep queue and a marshalate fleet
    // present, with capture progress already at >= 1 so the next tick
    // fires the ownership transition.
    const orders: BuildOrder[] = [
      {
        id: 'O-0',
        shipClass: 'frigate',
        creditsPaid: frigateCost,
        ticksRemaining: 100,
        enqueuedAtTick: 0,
      },
      {
        id: 'O-1',
        shipClass: 'frigate',
        creditsPaid: frigateCost,
        ticksRemaining: 200,
        enqueuedAtTick: 0,
      },
      {
        id: 'O-2',
        shipClass: 'frigate',
        creditsPaid: frigateCost,
        ticksRemaining: 300,
        enqueuedAtTick: 0,
      },
    ];
    const seededPlanet: Planet = {
      ...planet('planet-A', 'charter'),
      production: { queue: orders },
      // Capture progress already >= 1 so the next tick fires the
      // Owned(charter) → Unowned transition.
      captureProgress: { factionId: 'marshalate', progress: 1 },
    };
    const charterBalance = 250;
    const marshalateFleet: Fleet = {
      id: 'fleet-marshalate',
      ownerFactionId: 'marshalate',
      location: { kind: 'docked', systemId: 'system-A' },
      ships: [
        {
          id: 'ship-r-0',
          shipClass: 'frigate',
          hp: { current: 80, max: 80 },
          xp: 0,
        },
      ],
    };
    const initial = makeGalaxy({
      factions: [faction('charter', charterBalance), faction('marshalate', 0)],
      planets: [seededPlanet],
      fleets: [marshalateFleet],
    });

    const { next } = galaxyTick(initial);
    const after = findPlanet(next, 'planet-A');
    // Ownership flipped (Owned → Unowned half-step).
    expect(after.ownerId).toBeNull();
    // Queue cleared in full.
    expect(after.production.queue).toEqual([]);
    // No refund — charter credits exactly what they were before (the
    // economy phase is a no-op on non-cadence ticks, so the only delta
    // would be a refund, which a capture never gives).
    expect(findFaction(next, 'charter').credits).toBe(charterBalance);
  });
});

// -----------------------------------------------------------------------------
// RACE — two builds + one cancel, deterministic resolution
// -----------------------------------------------------------------------------

describe('per-tick race: two queue-builds + one cancel-build', () => {
  test('A queue-build, B queue-build, C cancel-build O-second resolves deterministically', () => {
    const initial = makeGalaxy({
      factions: [faction('charter', 3 * frigateCost)],
      planets: [planet('planet-A', 'charter')],
    });
    // Two independent enqueues each producing one order, then a cancel
    // referencing the second order's id. Per galaxy-commands.md the
    // Scheduler-flattened order is the sole tiebreaker; we feed the
    // commands in (peerId asc, cmd-idx asc) order.
    const a = queueBuild('charter', 'planet-A', 'frigate', 1, 'O-A');
    const b = queueBuild('charter', 'planet-A', 'frigate', 1, 'O-B');
    const c = cancelBuild('charter', 'planet-A', 'O-A-0');
    // Wait — that would target the head; pick the 2nd order's id so the
    // cancel hits a waiting order and lands.
    const cancelSecond = cancelBuild('charter', 'planet-A', 'O-B-0');
    const { next, commandTrace } = galaxyTick(initial, [a, b, cancelSecond]);

    // After A: queue = [O-A-0]; faction credits = 3F - F = 2F
    // After B: queue = [O-A-0, O-B-0]; credits = 2F - F = F
    // After cancel of O-B-0 (index 1, waiting): queue = [O-A-0]; credits
    //   refunded: F + F = 2F
    // Then PROGRESS this tick decrements O-A-0.ticksRemaining by 1.
    const charter = findFaction(next, 'charter');
    expect(charter.credits).toBe(2 * frigateCost);
    const queue = findPlanet(next, 'planet-A').production.queue;
    expect(queue.length).toBe(1);
    expect(queue[0]!.id).toBe('O-A-0');
    expect(queue[0]!.ticksRemaining).toBe(frigateBuildSeconds * SIM_TICK_HZ - 1);

    // Trace recorded all three: applied, applied, applied.
    expect(commandTrace.map((t) => t.outcome)).toEqual(['applied', 'applied', 'applied']);

    // The unused `c` (which would have been a head-cancel) is referenced
    // here just to silence the unused-var warning while documenting why
    // the assertion uses `cancelSecond` — head-cancel is non-cancellable,
    // so the more interesting deterministic outcome is the waiting-cancel.
    void c;
  });

  test('cancel before its target enqueue silently no-ops', () => {
    // Race: cancel-build runs first (at index 0), then queue-build runs.
    // The cancel targets an order id that does not yet exist at apply
    // time — silent no-op.
    const initial = makeGalaxy({
      factions: [faction('charter', frigateCost)],
      planets: [planet('planet-A', 'charter')],
    });
    const cancelFirst = cancelBuild('charter', 'planet-A', 'O-X-0');
    const enqueueLater = queueBuild('charter', 'planet-A', 'frigate', 1, 'O-X');
    const { next, commandTrace } = galaxyTick(initial, [cancelFirst, enqueueLater]);

    // Cancel found nothing (order didn't exist yet) — silent no-op.
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('order-not-found');
    // Enqueue then ran and succeeded.
    expect(commandTrace[1]!.outcome).toBe('applied');
    // Final state: one order in queue, credits debited.
    expect(findFaction(next, 'charter').credits).toBe(0);
    expect(findPlanet(next, 'planet-A').production.queue.length).toBe(1);
  });
});

// -----------------------------------------------------------------------------
// PROGRESS / COMPLETE — emitted via galaxyTick
// -----------------------------------------------------------------------------

describe('build progress and completion', () => {
  test('completing the head pops it, spawns a ShipInstance, fires build.complete', () => {
    const head: BuildOrder = {
      id: 'O-finish',
      shipClass: 'frigate',
      creditsPaid: frigateCost,
      // ticksRemaining = 1 ⇒ this tick decrements to 0 and completes.
      ticksRemaining: 1,
      enqueuedAtTick: 0,
    };
    const seededPlanet: Planet = {
      ...planet('planet-A', 'charter'),
      production: { queue: [head] },
    };
    const initial = makeGalaxy({
      factions: [faction('charter', 0)],
      planets: [seededPlanet],
    });
    const { next, buildCompleteEvents } = galaxyTick(initial);

    // Queue popped.
    const after = findPlanet(next, 'planet-A');
    expect(after.production.queue).toEqual([]);
    // Ship landed in garrison with full hp.
    expect(after.garrison.length).toBe(1);
    const ship: ShipInstance = after.garrison[0]!;
    expect(ship.shipClass).toBe('frigate');
    expect(ship.hp.max).toBe(hpForClass('frigate'));
    expect(ship.hp.current).toBe(hpForClass('frigate'));
    // build.complete event emitted exactly once.
    expect(buildCompleteEvents.length).toBe(1);
    expect(buildCompleteEvents[0]!.planetId).toBe('planet-A');
    expect(buildCompleteEvents[0]!.shipClass).toBe('frigate');
  });

  test('queue with empty list emits no build events', () => {
    const initial = makeGalaxy({
      factions: [faction('charter', startingCredits)],
      planets: [planet('planet-A', 'charter')],
    });
    const { buildCompleteEvents, buildQueuedEvents } = galaxyTick(initial);
    expect(buildCompleteEvents).toEqual([]);
    expect(buildQueuedEvents).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// applyBuildCommands — pure-reducer determinism (independent of galaxyTick)
// -----------------------------------------------------------------------------

describe('applyBuildCommands — determinism + purity', () => {
  test('empty command list returns input arrays by reference', () => {
    const factions = [faction('charter', startingCredits)];
    const planets = [planet('planet-A', 'charter')];
    const result: ApplyBuildCommandsResult = applyBuildCommands(factions, planets, [], 0);
    expect(result.factions).toBe(factions);
    expect(result.planets).toBe(planets);
    expect(result.queuedEvents).toEqual([]);
    expect(result.trace).toEqual([]);
  });

  test('does not mutate inputs', () => {
    const factions = [faction('charter', startingCredits)];
    const planets = [planet('planet-A', 'charter')];
    const before = JSON.stringify({ factions, planets });
    applyBuildCommands(
      factions,
      planets,
      [queueBuild('charter', 'planet-A', 'frigate', 1, 'O')],
      5,
    );
    expect(JSON.stringify({ factions, planets })).toBe(before);
  });

  test('same input produces identical output across runs', () => {
    const factions = [faction('charter', startingCredits)];
    const planets = [planet('planet-A', 'charter')];
    const cmds: IssuedGalaxyCommand[] = [
      queueBuild('charter', 'planet-A', 'frigate', 2, 'O-A'),
      queueBuild('charter', 'planet-A', 'cruiser', 1, 'O-B'),
    ];
    const a = applyBuildCommands(factions, planets, cmds, 7);
    const b = applyBuildCommands(factions, planets, cmds, 7);
    expect(JSON.stringify(a.factions)).toBe(JSON.stringify(b.factions));
    expect(JSON.stringify(a.planets)).toBe(JSON.stringify(b.planets));
    expect(JSON.stringify(a.queuedEvents)).toBe(JSON.stringify(b.queuedEvents));
  });

  test('enqueueAtTick is stamped from currentTick parameter', () => {
    const factions = [faction('charter', startingCredits)];
    const planets = [planet('planet-A', 'charter')];
    const result = applyBuildCommands(
      factions,
      planets,
      [queueBuild('charter', 'planet-A', 'frigate', 1, 'O')],
      42,
    );
    const order = result.planets[0]!.production.queue[0]!;
    expect(order.enqueuedAtTick).toBe(42);
  });
});

// -----------------------------------------------------------------------------
// UI dispatch → reducer integration
//
// `submitQueueBuild` mints `newOrderIds[]` client-side and shapes the
// wire payload (galaxy-commands.md). The reducer treats that payload like any
// other `queue-build` command: insufficient credits → entire command no-ops, no
// partial enqueue (economy.md).
//
// This test pins the seam between the dispatch helper and the reducer:
// a click on Build with too few credits goes through the helper, lands
// on the wire as a single command, and the reducer no-ops it without
// debiting credits or appending orders. The optimistic
// `isQueueBuildButtonDisabled` predicate covered in the input handler test
// suite would normally prevent the click — this test verifies the safety net
// for the case where a hotkey path bypasses the disabled state (e.g. a
// `B`-hotkey + quantity selector that doesn't re-check affordability).
// -----------------------------------------------------------------------------

describe('submitQueueBuild → reducer integration', () => {
  test('insufficient-credits Build click emits a command but reducer no-ops', () => {
    // Charter has enough for 1 cruiser, panel dispatches a quantity-2
    // batch. Helper still emits the command (optimistic disable lives
    // on the button); reducer rejects the whole batch.
    const initial = makeGalaxy({
      factions: [faction('charter', cruiserCost + 50)],
      planets: [planet('planet-A', 'charter')],
    });

    const submitted: GalaxyLocalCommand[] = [];
    const mintOrderId = createBuildOrderIdGenerator('peer-A');
    submitQueueBuild({
      planetId: 'planet-A',
      shipTemplateId: 'cruiser',
      quantity: 2,
      mintOrderId,
      submit: (c) => submitted.push(c),
    });

    // Helper emitted exactly one command with quantity:2 + 2 newOrderIds.
    expect(submitted.length).toBe(1);
    expect(submitted[0]!.type).toBe('queue-build');

    // Lift the wire shape into the IssuedGalaxyCommand the reducer
    // expects (the session→reducer seam stamps `factionId` from
    // `peer.factionId` per galaxy-commands.md; we stamp it by hand here
    // since the seam wiring is owned by main.ts).
    const wire = submitted[0]!;
    const issued: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'queue-build',
        payload: wire.payload as QueueBuildCommand['payload'],
      },
    };

    const { next, commandTrace, buildQueuedEvents } = galaxyTick(initial, [issued]);

    // Reducer no-ops: credits unchanged, queue still empty, trace says so.
    expect(findFaction(next, 'charter').credits).toBe(cruiserCost + 50);
    expect(findPlanet(next, 'planet-A').production.queue).toEqual([]);
    expect(buildQueuedEvents).toEqual([]);
    expect(commandTrace[0]!.outcome).toBe('no-op');
    expect(commandTrace[0]!.reason).toBe('insufficient-credits');
  });

  test('happy path: helper-dispatched command applied by the reducer end-to-end', () => {
    // Sanity check that the dispatch shape matches what the reducer
    // accepts in the affordable case — guards against a payload-shape
    // drift that would silently no-op every Build click.
    // Provision enough credits for 5 frigates so this test stays
    // independent of `startingCredits` tuning.
    const seedCredits = 5 * frigateCost;
    const initial = makeGalaxy({
      factions: [faction('charter', seedCredits)],
      planets: [planet('planet-A', 'charter')],
    });

    const submitted: GalaxyLocalCommand[] = [];
    const mintOrderId = createBuildOrderIdGenerator('peer-A');
    submitQueueBuild({
      planetId: 'planet-A',
      shipTemplateId: 'frigate',
      quantity: 5,
      mintOrderId,
      submit: (c) => submitted.push(c),
    });

    const wire = submitted[0]!;
    const issued: IssuedGalaxyCommand = {
      factionId: 'charter',
      peerId: 'peer-charter',
      command: {
        type: 'queue-build',
        payload: wire.payload as QueueBuildCommand['payload'],
      },
    };

    const { next, commandTrace, buildQueuedEvents } = galaxyTick(initial, [issued]);

    expect(commandTrace[0]!.outcome).toBe('applied');
    expect(findFaction(next, 'charter').credits).toBe(0);
    const queue = findPlanet(next, 'planet-A').production.queue;
    expect(queue.length).toBe(5);
    // Order ids match what the helper minted, in order.
    expect(queue.map((o) => o.id)).toEqual([
      'peer-A-build-0',
      'peer-A-build-1',
      'peer-A-build-2',
      'peer-A-build-3',
      'peer-A-build-4',
    ]);
    expect(buildQueuedEvents.length).toBe(5);
  });
});

// -----------------------------------------------------------------------------
// PLANETARY MODIFIERS — shipyard (build time) + foundry (build cost)
// -----------------------------------------------------------------------------

describe('queue-build — planetary modifiers', () => {
  test('shipyard reduces build ticks (-25%, floored)', () => {
    const initial = makeGalaxy({
      factions: [faction('charter', 10 * frigateCost)],
      planets: [{ ...planet('planet-A', 'charter'), modifiers: ['shipyard'] }],
    });
    const { next } = galaxyTick(initial, [queueBuild('charter', 'planet-A', 'frigate', 1, 'O')]);
    // 22 * 30 = 660 → floor(660 * 0.75) = 495, minus one tick of PROGRESS.
    const head = findPlanet(next, 'planet-A').production.queue[0]!;
    expect(head.ticksRemaining).toBe(495 - 1);
  });

  test('a plain world still enqueues the full build ticks', () => {
    const initial = makeGalaxy({
      factions: [faction('charter', 10 * frigateCost)],
      planets: [planet('planet-A', 'charter')],
    });
    const { next } = galaxyTick(initial, [queueBuild('charter', 'planet-A', 'frigate', 1, 'O')]);
    const head = findPlanet(next, 'planet-A').production.queue[0]!;
    expect(head.ticksRemaining).toBe(frigateBuildSeconds * SIM_TICK_HZ - 1);
  });

  test('foundry discounts cost: debit, creditsPaid, and cancel-refund all match', () => {
    const discounted = Math.floor(frigateCost * 0.8); // 120
    // Fund exactly two DISCOUNTED frigates (240). At full price (150 each) that
    // would only buy one, so a fully-spent two-order queue proves the discount.
    const initial = makeGalaxy({
      factions: [faction('charter', 2 * discounted)],
      planets: [{ ...planet('planet-A', 'charter'), modifiers: ['foundry'] }],
    });
    const { next } = galaxyTick(initial, [queueBuild('charter', 'planet-A', 'frigate', 2, 'O')]);
    expect(findFaction(next, 'charter').credits).toBe(0);
    const queue = findPlanet(next, 'planet-A').production.queue;
    expect(queue.length).toBe(2);
    expect(queue[0]!.creditsPaid).toBe(discounted);
    expect(queue[1]!.creditsPaid).toBe(discounted);
    // 240 < 2 full-price frigates — the discount is what made room for the 2nd.
    expect(2 * discounted).toBeLessThan(2 * frigateCost);

    // Cancel the waiting (non-head) order → refund the discounted creditsPaid.
    const { next: afterCancel } = galaxyTick(next, [cancelBuild('charter', 'planet-A', 'O-1')]);
    expect(findFaction(afterCancel, 'charter').credits).toBe(discounted);
  });
});
