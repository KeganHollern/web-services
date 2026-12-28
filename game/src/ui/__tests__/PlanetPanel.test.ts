// @vitest-environment node
//
// Planet panel (galaxy-commands.md).
//
// Same constraint as `timeControlBar.test.ts`: exercising the Solid view
// from Vitest's resolver hits `solid-js/web`'s server stub
// ("Client-only API called on the server side"). `src/ui/**` is
// coverage-exempt for this reason — Solid components are checked by hand.
// This suite stays inside that boundary by pinning the **pure helpers**
// the panel re-uses for its render-time decisions:
//   - `buildQueueEtaSeconds` — how the ETA is worked out.
//   - `captureLabelFor` — capture-bar label selection.
//   - `buildButtonReasonFor` — disabled-tooltip text on Build.
//   - `garrisonActionReasonFor` — disabled-tooltip text on Deploy /
//     Scuttle garrison.
//   - `BUILD_SHIP_CLASSES`, `BUILD_QUANTITIES`, `REJECTION_FLASH_MS` —
//     constants the doc names directly.
//   - `createPlanetPanelState` — the host-facing reactive seam (mirror of
//     `createTimeControlBarState`'s test treatment).
//
// The render-side behaviour (id-sorted garrison, head-row in-progress
// styling, button click → submit dispatch) is covered indirectly because
// the helpers above pin every input the panel feeds into the existing
// `submitQueueBuild` / `submitCancelBuild` /
// `submitDeployGarrison` / `submitScuttleGarrison` paths from
// `@input/galaxyHandlers` — which have their own dedicated suites in
// `src/input/__tests__/`.

import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import { CAPTURE } from '@content/text/galaxy';

import { SIDES } from '@content/text/sides';
import {
  buildSecondsFor,
  capturePowerClamp,
  cruiserCost,
  destroyerCost,
  frigateCost,
  startingCredits,
} from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type {
  BuildOrder,
  Faction,
  Fleet,
  GalaxyState,
  Planet,
  ShipClassId,
  ShipInstance,
} from '@core/types';

import {
  BUILD_QUANTITIES,
  BUILD_SHIP_CLASSES,
  PLANET_PANEL_TESTID,
  REJECTION_FLASH_MS,
  buildButtonReasonFor,
  buildQueueEtaSeconds,
  capturePowerNeededAgainst,
  captureLabelFor,
  createPlanetPanelState,
  defendedAdvisoryFor,
  garrisonActionReasonFor,
  occupationPanelInfoFor,
} from '../PlanetPanel';

const CHARTER: Faction = {
  id: 'charter',
  name: SIDES.charter.name,
  color: SIDES.charter.color,
  credits: startingCredits,
  bankruptcy: { status: 'solvent', counter: 0 },
};
const MARSHALATE: Faction = {
  id: 'marshalate',
  name: SIDES.marshalate.name,
  color: SIDES.marshalate.color,
  credits: startingCredits,
  bankruptcy: { status: 'solvent', counter: 0 },
};

function planet(overrides: Partial<Planet> = {}): Planet {
  return {
    id: overrides.id ?? 'planet-00',
    systemId: overrides.systemId ?? 'system-00',
    // `??` would coalesce a deliberate `null` ownerId; `'ownerId' in
    // overrides` distinguishes "Unowned" from "default to charter".
    ownerId: 'ownerId' in overrides ? (overrides.ownerId ?? null) : 'charter',
    production: overrides.production ?? { queue: [] },
    garrison: overrides.garrison ?? [],
    captureProgress: overrides.captureProgress ?? { factionId: null, progress: 0 },
    position: overrides.position ?? { x: 0, y: 0 },
  };
}

function order(overrides: Partial<BuildOrder> = {}): BuildOrder {
  return {
    id: overrides.id ?? 'o-1',
    shipClass: overrides.shipClass ?? 'frigate',
    creditsPaid: overrides.creditsPaid ?? frigateCost,
    ticksRemaining:
      overrides.ticksRemaining ?? buildSecondsFor(overrides.shipClass ?? 'frigate') * SIM_TICK_HZ,
    enqueuedAtTick: overrides.enqueuedAtTick ?? 0,
  };
}

const EMPTY_GALAXY: GalaxyState = {
  tick: 0,
  rngSeed: 0xdeadbeef,
  era: 'armistice',
  factions: [CHARTER, MARSHALATE],
  planets: [planet()],
  fleets: [],
  hyperlanes: [],
  encounters: [],
  techState: {},
  victoryRule: 'eliminate',
};

describe('PlanetPanel — constants', () => {
  test('BUILD_SHIP_CLASSES is the v1 frigate / cruiser / destroyer set', () => {
    // economy.md — exactly the three classes; in cheapest-first order so
    // the build picker reads as a cost ladder.
    expect(BUILD_SHIP_CLASSES).toEqual(['frigate', 'cruiser', 'destroyer']);
  });

  test('BUILD_QUANTITIES is [1, 5, 10]', () => {
    // The quantity selector is exactly 1 / 5 / 10.
    expect(BUILD_QUANTITIES).toEqual([1, 5, 10]);
  });

  test('REJECTION_FLASH_MS is 150 ms (galaxy-commands.md)', () => {
    expect(REJECTION_FLASH_MS).toBe(150);
  });

  test('PLANET_PANEL_TESTID is the stable test-id prefix', () => {
    // The full DOM tree built by the panel uses this prefix. Pinning it
    // here keeps a future rename load-bearing — every consumer
    // (manual-smoke harnesses, future UI-integration tests) reads from
    // this constant rather than hardcoding the literal.
    expect(PLANET_PANEL_TESTID).toBe('planet-panel');
  });
});

describe('PlanetPanel — buildQueueEtaSeconds', () => {
  test('uses durations locked in at enqueue, including shipyard discounts', () => {
    const q = [
      order({ ticksRemaining: 30 }),
      order({ shipClass: 'cruiser', ticksRemaining: 1125 }),
    ];
    expect(buildQueueEtaSeconds(q, 1)).toBe(38.5);
  });
  test('empty queue returns 0', () => {
    expect(buildQueueEtaSeconds([], 0)).toBe(0);
  });

  test('out-of-range index returns 0', () => {
    const q = [order({ id: 'a', ticksRemaining: 60 })];
    expect(buildQueueEtaSeconds(q, -1)).toBe(0);
    expect(buildQueueEtaSeconds(q, 1)).toBe(0);
  });

  test('head row ETA = ticksRemaining / SIM_TICK_HZ', () => {
    // Mid-build frigate: 30 ticks left → 1.0s.
    const q = [order({ id: 'a', ticksRemaining: 30 })];
    expect(buildQueueEtaSeconds(q, 0)).toBeCloseTo(1.0, 6);
  });

  test("row index 1: ETA includes the row's own build duration", () => {
    // ETA(i=1) = (head.ticksRemaining + ticksFor(queue[1])) / 30 —
    // the queued cruiser must wait for the head to finish AND then
    // build itself. Head has 60 ticks (2s) left; cruiser is
    // `buildSecondsFor('cruiser')` full build → 2 + cruiserSecs.
    const q = [order({ id: 'a', ticksRemaining: 60 }), order({ id: 'b', shipClass: 'cruiser' })];
    expect(buildQueueEtaSeconds(q, 1)).toBeCloseTo(2 + buildSecondsFor('cruiser'), 6);
  });

  test('row index 2: head + ticksFor(queue[1]) + ticksFor(queue[2])', () => {
    // Head 60 ticks (2s), cruiser at index 1, destroyer at index 2.
    // ETA(i=2) = 2 + cruiserSecs + destroyerSecs.
    const q = [
      order({ id: 'a', ticksRemaining: 60 }),
      order({ id: 'b', shipClass: 'cruiser' }),
      order({ id: 'c', shipClass: 'destroyer' }),
    ];
    expect(buildQueueEtaSeconds(q, 2)).toBeCloseTo(
      2 + buildSecondsFor('cruiser') + buildSecondsFor('destroyer'),
      6,
    );
  });

  test('mixed-class queue: each row reports its own completion time', () => {
    // Frigate head with 0 ticks left, then cruiser + destroyer +
    // frigate. Each row's ETA is its own completion time, so the
    // sum walks 1..i inclusive (queue[i] contributes its full build
    // duration to its own ETA).
    //   ETA(i=0) = 0 / 30 = 0 s (head, freshly out of work)
    //   ETA(i=1) = (0 + cruiserSecs)
    //   ETA(i=2) = (0 + cruiserSecs + destroyerSecs)
    //   ETA(i=3) = ETA(i=2) + frigateSecs
    const q = [
      order({ id: 'a', ticksRemaining: 0 }),
      order({ id: 'b', shipClass: 'cruiser' }),
      order({ id: 'c', shipClass: 'destroyer' }),
      order({ id: 'd', shipClass: 'frigate' }),
    ];
    const cs = buildSecondsFor('cruiser');
    const ds = buildSecondsFor('destroyer');
    const fs = buildSecondsFor('frigate');
    expect(buildQueueEtaSeconds(q, 0)).toBeCloseTo(0, 6);
    expect(buildQueueEtaSeconds(q, 1)).toBeCloseTo(cs, 6);
    expect(buildQueueEtaSeconds(q, 2)).toBeCloseTo(cs + ds, 6);
    expect(buildQueueEtaSeconds(q, 3)).toBeCloseTo(cs + ds + fs, 6);
  });
});

describe('PlanetPanel — captureLabelFor', () => {
  test('factionId === null returns empty string (caller hides bar)', () => {
    const p = planet({
      captureProgress: { factionId: null, progress: 0.4 },
    });
    expect(captureLabelFor(p)).toBe('');
  });

  test('ownerId === null + factionId set → "Capturing for <name>"', () => {
    const p = planet({
      ownerId: null,
      captureProgress: { factionId: 'marshalate', progress: 0.5 },
    });
    expect(captureLabelFor(p)).toBe(CAPTURE.capturing({ side: SIDES.marshalate.inText }));
  });

  test('falls back to the id for a side the texts don’t know', () => {
    const p = planet({
      ownerId: null,
      captureProgress: { factionId: 'unknown-faction', progress: 0.1 },
    });
    expect(captureLabelFor(p)).toBe(CAPTURE.capturing({ side: 'unknown-faction' }));
  });

  test('ownerId set + factionId set → "Driving out <owner>"', () => {
    // galaxy.md / types.ts CaptureProgress comment: ownerId set +
    // factionId set means a flip toward Unowned is in progress. The
    // label names who loses the world, not who takes it.
    const p = planet({
      ownerId: 'charter',
      captureProgress: { factionId: 'marshalate', progress: 0.3 },
    });
    expect(captureLabelFor(p)).toBe(CAPTURE.decapturing({ owner: SIDES.charter.inText }));
  });
});

describe('PlanetPanel — capturePowerNeededAgainst', () => {
  test('rating 0 needs no power', () => {
    expect(capturePowerNeededAgainst(0)).toBe(0);
  });

  test('rating N needs ceil(N² + 1) capture power', () => {
    // sqrt(power) must exceed the rating: rating 3 ⇒ need > 9 ⇒ 10.
    expect(capturePowerNeededAgainst(3)).toBe(10);
  });

  test('clamped at capturePowerClamp (safeSqrt caps there)', () => {
    expect(capturePowerNeededAgainst(99)).toBe(capturePowerClamp);
  });
});

describe('PlanetPanel — defendedAdvisoryFor', () => {
  // The builder omits the optional defenseRating, so set it explicitly.
  const defended = (rating: number, overrides: Partial<Planet> = {}): Planet => ({
    ...planet({ ownerId: null, ...overrides }),
    defenseRating: rating,
  });

  test('below the floor with a force present → advisory naming the threshold + current power', () => {
    // rating 3 ⇒ need 10 power; 5 power present (e.g. 5 frigates) is below.
    const text = defendedAdvisoryFor({
      planet: defended(3),
      localFactionId: 'charter',
      localPower: 5,
      fogged: false,
    });
    expect(text).toBe(CAPTURE.defended({ needed: 10, have: 5 }));
  });

  test('shows at 0% progress (the core fix — a squat never accrues)', () => {
    const text = defendedAdvisoryFor({
      planet: defended(3, { captureProgress: { factionId: null, progress: 0 } }),
      localFactionId: 'charter',
      localPower: 5,
      fogged: false,
    });
    expect(text).toBe(CAPTURE.defended({ needed: 10, have: 5 }));
  });

  test('a force that clears the floor → null', () => {
    // 12 power = one destroyer, comfortably over the rating-3 floor of 10.
    expect(
      defendedAdvisoryFor({
        planet: defended(3),
        localFactionId: 'charter',
        localPower: 12,
        fogged: false,
      }),
    ).toBeNull();
  });

  test('undefended world (rating 0) → null', () => {
    expect(
      defendedAdvisoryFor({
        planet: defended(0),
        localFactionId: 'charter',
        localPower: 1,
        fogged: false,
      }),
    ).toBeNull();
  });

  test('no local force present → null (no advice needed)', () => {
    expect(
      defendedAdvisoryFor({
        planet: defended(3),
        localFactionId: 'charter',
        localPower: 0,
        fogged: false,
      }),
    ).toBeNull();
  });

  test('our own world → null (you cannot capture what you hold)', () => {
    expect(
      defendedAdvisoryFor({
        planet: defended(3, { ownerId: 'charter' }),
        localFactionId: 'charter',
        localPower: 5,
        fogged: false,
      }),
    ).toBeNull();
  });

  test('fogged world → null (no sensor coverage)', () => {
    expect(
      defendedAdvisoryFor({
        planet: defended(3),
        localFactionId: 'charter',
        localPower: 5,
        fogged: true,
      }),
    ).toBeNull();
  });

  test('null planet → null', () => {
    expect(
      defendedAdvisoryFor({
        planet: null,
        localFactionId: 'charter',
        localPower: 5,
        fogged: false,
      }),
    ).toBeNull();
  });
});

describe('PlanetPanel — occupationPanelInfoFor', () => {
  function shipOf(id: string, shipClass: ShipClassId): ShipInstance {
    return { id, shipClass, hp: { current: 1, max: 1 }, xp: 0 };
  }
  function dockedFleet(
    id: string,
    ownerId: string,
    systemId: string,
    ships: ShipInstance[],
  ): Fleet {
    return { id, ownerFactionId: ownerId, location: { kind: 'docked', systemId }, ships };
  }
  function occupied(overrides: Partial<Planet> = {}): Planet {
    return {
      ...planet({ ownerId: 'charter', ...overrides }),
      income: overrides.income ?? 8,
      // Fixed-point scale: full resistance is `occupationResistanceMax` (10000 ≙ 100%).
      occupationResistance: overrides.occupationResistance ?? 10000,
    };
  }

  test('null / unowned / pacified worlds return null (nothing to show)', () => {
    expect(occupationPanelInfoFor(null, [], [])).toBeNull();
    const unowned = occupied({ ownerId: null });
    expect(occupationPanelInfoFor(unowned, [], [unowned])).toBeNull();
    const pacified = occupied({ occupationResistance: 0 });
    expect(occupationPanelInfoFor(pacified, [], [pacified])).toBeNull();
  });

  test('ungarrisoned freshly-captured world: negative income, base pacification', () => {
    const p = occupied({ income: 8, occupationResistance: 10000 });
    const info = occupationPanelInfoFor(p, [], [p]);
    expect(info).not.toBeNull();
    expect(info!.resistancePct).toBe(100);
    expect(info!.baseIncome).toBe(8);
    expect(info!.effectiveIncome).toBe(-8); // drained at full resistance
    expect(info!.decayPctPerSec).toBeCloseTo(0.4); // base trickle 40/10000
    expect(info!.garrisoned).toBe(false);
  });

  test('garrison speeds pacification and flags garrisoned', () => {
    const p = occupied({ occupationResistance: 10000, garrison: [shipOf('g0', 'cruiser')] });
    const info = occupationPanelInfoFor(p, [], [p]);
    expect(info!.decayPctPerSec).toBeCloseTo(2.0); // (40 + 4·40)/10000
    expect(info!.garrisoned).toBe(true);
  });

  test('a docked owner fleet adds the small quarter-weight benefit', () => {
    const p = occupied({ systemId: 'system-00', occupationResistance: 10000 });
    const fleets = [dockedFleet('f0', 'charter', 'system-00', [shipOf('s0', 'destroyer')])];
    const info = occupationPanelInfoFor(p, fleets, [p]);
    expect(info!.decayPctPerSec).toBeCloseTo(1.6); // (40 + floor(12·40/4))/10000
    expect(info!.garrisoned).toBe(false); // docked, not deployed
  });

  test('rapid-expansion penalty: more occupied worlds slow the displayed rate', () => {
    const a = occupied({ id: 'planet-00', occupationResistance: 10000 });
    const b = occupied({ id: 'planet-01', occupationResistance: 10000 });
    const c = occupied({ id: 'planet-02', occupationResistance: 10000 });
    const info = occupationPanelInfoFor(a, [], [a, b, c]);
    expect(info!.decayPctPerSec).toBeCloseTo(0.2); // count 3 ⇒ floor(40·2/4)=20 → 0.2%/s
  });
});

describe('PlanetPanel — buildButtonReasonFor', () => {
  test('null planet → "No world selected"', () => {
    expect(
      buildButtonReasonFor({
        planet: null,
        localFaction: CHARTER,
        localFactionId: 'charter',
        shipClass: 'frigate',
        quantity: 1,
      }),
    ).toBe('No world selected');
  });

  test('not local owner → "You don’t hold this world"', () => {
    expect(
      buildButtonReasonFor({
        planet: planet({ ownerId: 'marshalate' }),
        localFaction: CHARTER,
        localFactionId: 'charter',
        shipClass: 'frigate',
        quantity: 1,
      }),
    ).toBe('You don’t hold this world');
  });

  test('null local faction (defensive) → "Unknown faction"', () => {
    expect(
      buildButtonReasonFor({
        planet: planet(),
        localFaction: null,
        localFactionId: 'charter',
        shipClass: 'frigate',
        quantity: 1,
      }),
    ).toBe('Unknown faction');
  });

  test('insufficient credits → "Insufficient credits (have/need)"', () => {
    const broke: Faction = { ...CHARTER, credits: 50 };
    expect(
      buildButtonReasonFor({
        planet: planet(),
        localFaction: broke,
        localFactionId: 'charter',
        shipClass: 'cruiser',
        quantity: 1,
      }),
    ).toBe(`Insufficient credits (50/${cruiserCost})`);
  });

  test('quantity multiplies cost in the displayed total', () => {
    const cap: Faction = { ...CHARTER, credits: destroyerCost * 9 };
    // 9 * destroyerCost < 10 * destroyerCost → button disabled, total
    // shows the quantity-multiplied number.
    expect(
      buildButtonReasonFor({
        planet: planet(),
        localFaction: cap,
        localFactionId: 'charter',
        shipClass: 'destroyer',
        quantity: 10,
      }),
    ).toBe(`Insufficient credits (${destroyerCost * 9}/${destroyerCost * 10})`);
  });

  test('owner + sufficient credits → empty string (button enabled)', () => {
    expect(
      buildButtonReasonFor({
        planet: planet(),
        localFaction: CHARTER,
        localFactionId: 'charter',
        shipClass: 'frigate',
        quantity: 1,
      }),
    ).toBe('');
  });
});

describe('PlanetPanel — garrisonActionReasonFor', () => {
  test('null planet → empty string', () => {
    expect(garrisonActionReasonFor(null, 'charter')).toBe('');
  });

  test('not owner → "You don’t hold this world"', () => {
    expect(garrisonActionReasonFor(planet({ ownerId: 'marshalate' }), 'charter')).toBe(
      'You don’t hold this world',
    );
  });

  test('owner with empty garrison → "Garrison is empty"', () => {
    expect(garrisonActionReasonFor(planet({ garrison: [] }), 'charter')).toBe('Garrison is empty');
  });

  test('owner with non-empty garrison → empty string (button enabled)', () => {
    expect(
      garrisonActionReasonFor(
        planet({
          garrison: [
            {
              id: 'ship-1',
              shipClass: 'frigate',
              hp: { current: 100, max: 100 },
              xp: 0,
            },
          ],
        }),
        'charter',
      ),
    ).toBe('');
  });
});

describe('PlanetPanel — createPlanetPanelState', () => {
  test('initial galaxy/selection seed the signals', () => {
    createRoot((dispose) => {
      const state = createPlanetPanelState({
        initialGalaxy: EMPTY_GALAXY,
        initialSelection: { kind: 'planet', planetId: 'planet-00' },
      });
      expect(state.galaxy()).toBe(EMPTY_GALAXY);
      expect(state.selection()).toEqual({
        kind: 'planet',
        planetId: 'planet-00',
      });
      dispose();
    });
  });

  test('default initialSelection is { kind: "none" }', () => {
    createRoot((dispose) => {
      const state = createPlanetPanelState({ initialGalaxy: EMPTY_GALAXY });
      expect(state.selection()).toEqual({ kind: 'none' });
      dispose();
    });
  });

  test('setGalaxy / setSelection update the signals', () => {
    createRoot((dispose) => {
      const state = createPlanetPanelState({ initialGalaxy: EMPTY_GALAXY });
      const next: GalaxyState = { ...EMPTY_GALAXY, tick: 30 };
      state.setGalaxy(next);
      expect(state.galaxy().tick).toBe(30);

      state.setSelection({ kind: 'planet', planetId: 'planet-00' });
      expect(state.selection()).toEqual({
        kind: 'planet',
        planetId: 'planet-00',
      });

      state.setSelection({ kind: 'fleet', fleetIds: ['fleet-1'] });
      expect(state.selection()).toEqual({
        kind: 'fleet',
        fleetIds: ['fleet-1'],
      });

      dispose();
    });
  });

  test('build-form signals seed at frigate × 1 and survive setGalaxy bumps', () => {
    // Regression for the "BUILD NEW dropdown closes on every tick" bug:
    // hoisting the picker signals onto the factory means a sim tick
    // (which only mutates `galaxy`) cannot reset the player's pick.
    // If a future refactor moves these back into the component body
    // they'd appear identical at the type level but a galaxy bump that
    // re-runs a parent reactive scope would re-seed them — this test
    // pins the persistent shape.
    createRoot((dispose) => {
      const state = createPlanetPanelState({ initialGalaxy: EMPTY_GALAXY });
      expect(state.buildShipClass()).toBe('frigate');
      expect(state.buildQuantity()).toBe(1);
      expect(state.flashingButtonId()).toBe(null);

      state.setBuildShipClass('cruiser');
      state.setBuildQuantity(5);
      state.setFlashingButtonId('build-new');

      // 30 sim-tick bumps in a row — the user's pick must outlive every
      // one of them.
      for (let tick = 1; tick <= 30; tick++) {
        state.setGalaxy({ ...EMPTY_GALAXY, tick });
      }
      expect(state.buildShipClass()).toBe('cruiser');
      expect(state.buildQuantity()).toBe(5);
      expect(state.flashingButtonId()).toBe('build-new');

      dispose();
    });
  });

  test('setBuildShipClass / setBuildQuantity / setFlashingButtonId update the signals', () => {
    createRoot((dispose) => {
      const state = createPlanetPanelState({ initialGalaxy: EMPTY_GALAXY });
      state.setBuildShipClass('destroyer');
      expect(state.buildShipClass()).toBe('destroyer');
      state.setBuildQuantity(10);
      expect(state.buildQuantity()).toBe(10);
      state.setFlashingButtonId('cancel-o-1');
      expect(state.flashingButtonId()).toBe('cancel-o-1');
      state.setFlashingButtonId(null);
      expect(state.flashingButtonId()).toBe(null);
      dispose();
    });
  });
});
