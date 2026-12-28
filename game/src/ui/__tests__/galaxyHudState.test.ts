// @vitest-environment node
//
// Productionized galaxy HUD — pure-helper unit tests.
//
// `src/ui/**` is coverage-exempt because Solid's `solid-js/web` routes
// through its server build under Vitest's default resolver — so render-
// side tests fail with "Client-only API called on the server side". This
// suite stays inside that boundary by pinning the **pure helpers** that
// drive the HUD's per-frame data shape:
//
//   - `computeCreditRate` — must match `applyEconomyStep`'s arithmetic
//     so the on-screen "+X/s" matches the next economy-cadence fire.
//   - `deriveSystemRows` — id-ascending walk filtered to player-owned
//     planets; contested flag wired to capture progress.
//   - `deriveFleetRows` — id-ascending walk filtered to player-owned
//     fleets; docked vs transit location-view conversion; transit
//     fraction + ETA derivation against `transitDurationTicks`.
//   - `deriveGarrisonRows` — per-planet garrison breakdown by ship
//     class; empty garrisons excluded.
//   - `deriveBuildQueueRows` — flatten of player's queues, ETA matches
//     `PlanetPanel.buildQueueEtaSeconds`.
//   - `apply*` helpers — diff-only signal writes (mirrors the
//     `applyFactionCounts` test treatment in state.test.ts).

import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import { CAPTURE } from '@content/text/galaxy';

import { SIDES } from '@content/text/sides';
import {
  buildSecondsFor,
  destroyerMaintenancePerSecond,
  effectiveIncomeForPlanet,
  frigateMaintenancePerSecond,
  garrisonUpkeepPerSecond,
  incomeForPlanet,
  incomePerSystemPerSecond,
} from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type { BuildOrder, Faction, Fleet, GalaxyState, Planet, ShipInstance } from '@core/types';

import { transitDurationTicks } from '../../galaxy/tick';

import {
  applyBuildQueueRows,
  applyCaptureRows,
  applyFleetRows,
  applyGarrisonRows,
  applySystemRows,
  computeCreditRate,
  computeEconomyBreakdown,
  createGalaxyHudState,
  EMPTY_ECONOMY_BREAKDOWN,
  sameEconomyBreakdown,
  deriveBuildQueueRows,
  deriveCaptureRows,
  deriveFleetRows,
  deriveGarrisonRows,
  deriveSystemRows,
  type BuildQueueRow,
  type CaptureRow,
  type FleetRow,
  type GarrisonRow,
  type SystemRow,
} from '../galaxyHudState';

// -----------------------------------------------------------------------------
// Fixtures
// -----------------------------------------------------------------------------

const CHARTER: Faction = {
  id: 'charter',
  name: SIDES.charter.name,
  color: SIDES.charter.color,
  credits: 0,
  bankruptcy: { status: 'solvent', counter: 0 },
};
const MARSHALATE: Faction = {
  id: 'marshalate',
  name: SIDES.marshalate.name,
  color: SIDES.marshalate.color,
  credits: 0,
  bankruptcy: { status: 'solvent', counter: 0 },
};

function ship(id: string, shipClass: ShipInstance['shipClass'] = 'frigate'): ShipInstance {
  return {
    id,
    shipClass,
    hp: { current: 80, max: 80 },
    xp: 0,
  };
}

function planet(overrides: Partial<Planet> = {}): Planet {
  return {
    id: overrides.id ?? 'planet-00',
    systemId: overrides.systemId ?? overrides.id ?? 'system-00',
    ...('income' in overrides ? { income: overrides.income } : {}),
    ...('defenseRating' in overrides ? { defenseRating: overrides.defenseRating } : {}),
    ...('modifiers' in overrides ? { modifiers: overrides.modifiers } : {}),
    ...('occupationResistance' in overrides
      ? { occupationResistance: overrides.occupationResistance }
      : {}),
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
    creditsPaid: overrides.creditsPaid ?? 100,
    ticksRemaining: overrides.ticksRemaining ?? buildSecondsFor('frigate') * SIM_TICK_HZ,
    enqueuedAtTick: overrides.enqueuedAtTick ?? 0,
  };
}

function fleet(overrides: Partial<Fleet> = {}): Fleet {
  return {
    id: overrides.id ?? 'fleet-1',
    ownerFactionId: overrides.ownerFactionId ?? 'charter',
    location: overrides.location ?? { kind: 'docked', systemId: 'system-00' },
    ships: overrides.ships ?? [ship('s-1')],
  };
}

function galaxy(overrides: Partial<GalaxyState> = {}): GalaxyState {
  return {
    tick: 0,
    rngSeed: 0xdeadbeef,
    era: 'armistice',
    factions: overrides.factions ?? [CHARTER, MARSHALATE],
    planets: overrides.planets ?? [],
    fleets: overrides.fleets ?? [],
    hyperlanes: [],
    encounters: overrides.encounters ?? [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

// -----------------------------------------------------------------------------
// computeCreditRate
// -----------------------------------------------------------------------------

describe('computeCreditRate', () => {
  test('income only — owned planet count × incomePerSystemPerSecond', () => {
    const g = galaxy({
      planets: [
        planet({ id: 'a', ownerId: 'charter' }),
        planet({ id: 'b', ownerId: 'charter' }),
        planet({ id: 'c', ownerId: 'marshalate' }),
        planet({ id: 'd', ownerId: null }),
      ],
    });
    expect(computeCreditRate(g, 'charter')).toBe(2 * incomePerSystemPerSecond);
    expect(computeCreditRate(g, 'marshalate')).toBe(1 * incomePerSystemPerSecond);
  });

  test('sums authored per-world income (not a flat per-system rate)', () => {
    const g = galaxy({
      planets: [
        planet({ id: 'a', ownerId: 'charter', income: 30 }), // a rich world
        planet({ id: 'b', ownerId: 'charter', income: 5 }), // backwater
        planet({ id: 'c', ownerId: 'charter' }), // no income → baseline
      ],
    });
    expect(computeCreditRate(g, 'charter')).toBe(30 + 5 + incomePerSystemPerSecond);
  });

  test('subtracts fleet maintenance for owned fleets', () => {
    const g = galaxy({
      planets: [planet({ id: 'a', ownerId: 'charter' })],
      fleets: [
        fleet({
          id: 'f-1',
          ownerFactionId: 'charter',
          ships: [ship('s-1', 'frigate'), ship('s-2', 'destroyer')],
        }),
      ],
    });
    const expectedIncome = incomePerSystemPerSecond;
    const expectedMaint = frigateMaintenancePerSecond + destroyerMaintenancePerSecond;
    expect(computeCreditRate(g, 'charter')).toBe(expectedIncome - expectedMaint);
  });

  test('subtracts garrison maintenance at the fractional reserve rate', () => {
    // Garrisons are mothballed reserves: full-rate sum / divisor, floored
    // per planet. Two frigates (4 full-rate) floor to literally 0.
    const garrison = [ship('g-1', 'frigate'), ship('g-2', 'frigate')];
    const g = galaxy({
      planets: [planet({ id: 'a', ownerId: 'charter', garrison })],
    });
    expect(computeCreditRate(g, 'charter')).toBe(
      incomePerSystemPerSecond - garrisonUpkeepPerSecond(garrison),
    );
    expect(garrisonUpkeepPerSecond(garrison)).toBe(0);
  });

  test('ignores fleets/garrisons owned by other factions', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'a',
          ownerId: 'marshalate',
          garrison: [ship('g-1', 'destroyer')],
        }),
      ],
      fleets: [
        fleet({
          id: 'f-1',
          ownerFactionId: 'marshalate',
          ships: [ship('s-1', 'destroyer')],
        }),
      ],
    });
    expect(computeCreditRate(g, 'charter')).toBe(0);
  });

  test('rate can go negative under maintenance pressure', () => {
    const garrison = [ship('g-1', 'destroyer'), ship('g-2', 'destroyer'), ship('g-3', 'destroyer')];
    const g = galaxy({
      planets: [planet({ id: 'a', ownerId: 'charter', garrison })],
    });
    // Even at the fractional reserve rate, a triple-destroyer garrison
    // (floor(54/5) = 10/s) outweighs the baseline world income (8/s).
    expect(computeCreditRate(g, 'charter')).toBe(
      incomePerSystemPerSecond - garrisonUpkeepPerSecond(garrison),
    );
    expect(computeCreditRate(g, 'charter')).toBeLessThan(0);
  });
});

// -----------------------------------------------------------------------------
// deriveSystemRows
// -----------------------------------------------------------------------------

describe('deriveSystemRows', () => {
  test('only player-owned planets appear', () => {
    const g = galaxy({
      planets: [
        planet({ id: 'a', ownerId: 'charter' }),
        planet({ id: 'b', ownerId: 'marshalate' }),
        planet({ id: 'c', ownerId: null }),
        planet({ id: 'd', ownerId: 'charter' }),
      ],
    });
    const rows = deriveSystemRows(g, 'charter');
    expect(rows.map((r) => r.id)).toEqual(['a', 'd']);
  });

  test('sorted by planet id ascending', () => {
    const g = galaxy({
      planets: [
        planet({ id: 'planet-c', ownerId: 'charter' }),
        planet({ id: 'planet-a', ownerId: 'charter' }),
        planet({ id: 'planet-b', ownerId: 'charter' }),
      ],
    });
    expect(deriveSystemRows(g, 'charter').map((r) => r.id)).toEqual([
      'planet-a',
      'planet-b',
      'planet-c',
    ]);
  });

  test('contested flag wired to capture progress', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'a',
          ownerId: 'charter',
          captureProgress: { factionId: 'marshalate', progress: 0.4 },
        }),
        planet({
          id: 'b',
          ownerId: 'charter',
          captureProgress: { factionId: null, progress: 0 },
        }),
      ],
    });
    const rows = deriveSystemRows(g, 'charter');
    expect(rows[0]!.contested).toBe(true);
    expect(rows[1]!.contested).toBe(false);
  });

  test('incomePerSecond reflects each system’s authored per-world income', () => {
    // Per-world income (content/map → Planet.income): a rich world shows
    // a distinct rate from a backwater. Planets without an explicit income
    // fall back to the flat `incomePerSystemPerSecond` baseline.
    const g = galaxy({
      planets: [
        planet({ id: 'a', ownerId: 'charter', income: 30 }),
        planet({ id: 'b', ownerId: 'charter', income: 5 }),
        planet({ id: 'c', ownerId: 'charter' }),
      ],
    });
    const rows = deriveSystemRows(g, 'charter');
    expect(rows[0]!.incomePerSecond).toBe(30);
    expect(rows[1]!.incomePerSecond).toBe(5);
    expect(rows[2]!.incomePerSecond).toBe(incomePerSystemPerSecond);
  });

  test('rows carry each system’s modifiers (empty for plain worlds)', () => {
    const g = galaxy({
      planets: [
        planet({ id: 'a', ownerId: 'charter', modifiers: ['shipyard', 'trade-hub'] }),
        planet({ id: 'b', ownerId: 'charter' }),
      ],
    });
    const rows = deriveSystemRows(g, 'charter');
    expect(rows[0]!.modifiers).toEqual(['shipyard', 'trade-hub']);
    expect(rows[1]!.modifiers).toEqual([]);
  });

  test('a trade-hub system’s displayed income includes the modifier bonus', () => {
    // deriveSystemRows reads through incomeForPlanet, so the HUD rate matches
    // what the economy reducer actually applies (base 24 + trade-hub 12).
    const g = galaxy({
      planets: [planet({ id: 'a', ownerId: 'charter', income: 24, modifiers: ['trade-hub'] })],
    });
    expect(deriveSystemRows(g, 'charter')[0]!.incomePerSecond).toBe(36);
  });
});

// -----------------------------------------------------------------------------
// deriveCaptureRows
// -----------------------------------------------------------------------------

describe('deriveCaptureRows', () => {
  function dockedFleetOf(
    id: string,
    ownerFactionId: string,
    systemId: string,
    count: number,
  ): Fleet {
    return fleet({
      id,
      ownerFactionId,
      location: { kind: 'docked', systemId },
      ships: Array.from({ length: count }, (_, i) => ship(`${id}-s${i}`)),
    });
  }

  test('offensive claim of a neutral world — advancing, "Capturing for <us>"', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: null,
          captureProgress: { factionId: 'charter', progress: 0.4 },
        }),
      ],
      fleets: [dockedFleetOf('f1', 'charter', 'sys-a', 3)],
    });
    const rows = deriveCaptureRows(g, 'charter', new Set(['sys-a']));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      planetId: 'planet-a',
      state: 'advancing',
      defensive: false,
      progress: 0.4,
      label: CAPTURE.capturing({ side: SIDES.charter.inText }),
    });
  });

  test('defensive — a world we own being taken reads "Under attack", defensive:true', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: 'charter',
          captureProgress: { factionId: 'marshalate', progress: 0.3 },
        }),
      ],
      fleets: [dockedFleetOf('f1', 'marshalate', 'sys-a', 3)],
    });
    const rows = deriveCaptureRows(g, 'charter', new Set(['sys-a']));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      planetId: 'planet-a',
      defensive: true,
      label: CAPTURE.underAttack,
    });
  });

  test('contested — two factions present labels "Contested"', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: 'charter',
          captureProgress: { factionId: 'marshalate', progress: 0.5 },
        }),
      ],
      fleets: [
        dockedFleetOf('f1', 'marshalate', 'sys-a', 3),
        dockedFleetOf('f2', 'charter', 'sys-a', 2),
      ],
    });
    const rows = deriveCaptureRows(g, 'charter', new Set(['sys-a']));
    expect(rows[0]).toMatchObject({ state: 'contested', label: CAPTURE.contested });
  });

  test('fog excludes captures in systems the local faction cannot see', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: null,
          captureProgress: { factionId: 'charter', progress: 0.4 },
        }),
      ],
      fleets: [dockedFleetOf('f1', 'charter', 'sys-a', 3)],
    });
    // sys-a not in the visible set → row hidden.
    expect(deriveCaptureRows(g, 'charter', new Set())).toEqual([]);
  });

  test('captures we are not involved in are excluded', () => {
    // A neutral world an enemy is claiming, with no local stake.
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: null,
          captureProgress: { factionId: 'marshalate', progress: 0.4 },
        }),
      ],
      fleets: [dockedFleetOf('f1', 'marshalate', 'sys-a', 3)],
    });
    expect(deriveCaptureRows(g, 'charter', new Set(['sys-a']))).toEqual([]);
  });

  test('progress === 0 with a capture-capable fleet is excluded (not yet accruing)', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: null,
          captureProgress: { factionId: 'charter', progress: 0 },
        }),
      ],
      fleets: [dockedFleetOf('f1', 'charter', 'sys-a', 3)],
    });
    expect(deriveCaptureRows(g, 'charter', new Set(['sys-a']))).toEqual([]);
  });

  test('below-floor stall — lone frigate over a defended world surfaces "Fleet too small to capture"', () => {
    // One frigate (sqrt(1)=1) cannot clear a defense floor of 3, so progress
    // is pinned at 0 and there is no tracked capturer. It must still appear so
    // the player sees *why* nothing is happening.
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: null,
          defenseRating: 3,
          captureProgress: { factionId: null, progress: 0 },
        }),
      ],
      fleets: [dockedFleetOf('f1', 'charter', 'sys-a', 1)],
    });
    const rows = deriveCaptureRows(g, 'charter', new Set(['sys-a']));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      planetId: 'planet-a',
      state: 'below-floor',
      defensive: false,
      progress: 0,
      label: CAPTURE.fleetTooSmall,
    });
  });

  test('below-floor stall is hidden when the lone attacker is not the local faction', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: null,
          defenseRating: 3,
          captureProgress: { factionId: null, progress: 0 },
        }),
      ],
      fleets: [dockedFleetOf('f1', 'marshalate', 'sys-a', 1)],
    });
    expect(deriveCaptureRows(g, 'charter', new Set(['sys-a']))).toEqual([]);
  });

  test('below-floor stall respects fog of war', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: null,
          defenseRating: 3,
          captureProgress: { factionId: null, progress: 0 },
        }),
      ],
      fleets: [dockedFleetOf('f1', 'charter', 'sys-a', 1)],
    });
    expect(deriveCaptureRows(g, 'charter', new Set())).toEqual([]);
  });

  test('sorted progress-descending, planetId-ascending tiebreak', () => {
    const mk = (id: string, sys: string, progress: number): Planet =>
      planet({
        id,
        systemId: sys,
        ownerId: null,
        captureProgress: { factionId: 'charter', progress },
      });
    const g = galaxy({
      planets: [
        mk('planet-b', 'sys-b', 0.2),
        mk('planet-a', 'sys-a', 0.2),
        mk('planet-c', 'sys-c', 0.8),
      ],
      fleets: [
        dockedFleetOf('fa', 'charter', 'sys-a', 3),
        dockedFleetOf('fb', 'charter', 'sys-b', 3),
        dockedFleetOf('fc', 'charter', 'sys-c', 3),
      ],
    });
    const rows = deriveCaptureRows(g, 'charter', new Set(['sys-a', 'sys-b', 'sys-c']));
    // 0.8 first; the two 0.2 ties resolve planet-a before planet-b.
    expect(rows.map((r) => r.planetId)).toEqual(['planet-c', 'planet-a', 'planet-b']);
  });

  test('progress is quantized to 1% buckets', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-a',
          systemId: 'sys-a',
          ownerId: null,
          captureProgress: { factionId: 'charter', progress: 0.12345 },
        }),
      ],
      fleets: [dockedFleetOf('f1', 'charter', 'sys-a', 3)],
    });
    const rows = deriveCaptureRows(g, 'charter', new Set(['sys-a']));
    expect(rows[0]!.progress).toBe(0.12);
  });
});

// -----------------------------------------------------------------------------
// deriveFleetRows
// -----------------------------------------------------------------------------

describe('deriveFleetRows', () => {
  test('only player-owned fleets appear', () => {
    const g = galaxy({
      planets: [planet({ id: 'p', systemId: 'system-00' })],
      fleets: [
        fleet({ id: 'f-cha', ownerFactionId: 'charter' }),
        fleet({ id: 'f-mar', ownerFactionId: 'marshalate' }),
      ],
    });
    expect(deriveFleetRows(g, 'charter').map((r) => r.id)).toEqual(['f-cha']);
  });

  test('counts ships by class; total preserved on shipCount', () => {
    const g = galaxy({
      planets: [planet({ id: 'p', systemId: 'system-00' })],
      fleets: [
        fleet({
          id: 'f',
          ships: [
            ship('s-1', 'frigate'),
            ship('s-2', 'frigate'),
            ship('s-3', 'cruiser'),
            ship('s-4', 'destroyer'),
          ],
        }),
      ],
    });
    const row = deriveFleetRows(g, 'charter')[0]!;
    expect(row.counts.frigate).toBe(2);
    expect(row.counts.cruiser).toBe(1);
    expect(row.counts.destroyer).toBe(1);
    expect(row.shipCount).toBe(4);
  });

  test('sort: destroyers desc, then cruisers desc, then frigates desc, id asc', () => {
    const g = galaxy({
      planets: [planet({ id: 'p', systemId: 'system-00' })],
      fleets: [
        // 0 destroyers
        fleet({
          id: 'f-light',
          ships: [ship('a', 'frigate'), ship('b', 'frigate')],
        }),
        // 2 destroyers
        fleet({
          id: 'f-heavy-b',
          ships: [ship('c', 'destroyer'), ship('d', 'destroyer')],
        }),
        // 2 destroyers, but more cruisers → ties on destroyers; sort by cruisers
        fleet({
          id: 'f-heavy-a',
          ships: [ship('e', 'destroyer'), ship('f', 'destroyer'), ship('g', 'cruiser')],
        }),
        // 1 destroyer
        fleet({
          id: 'f-mid',
          ships: [ship('h', 'destroyer'), ship('i', 'frigate')],
        }),
      ],
    });
    expect(deriveFleetRows(g, 'charter').map((r) => r.id)).toEqual([
      'f-heavy-a', // 2D, 1C  — wins destroyers tie via cruiser count
      'f-heavy-b', // 2D, 0C  — loses cruiser tiebreak
      'f-mid', // 1D
      'f-light', // 0D
    ]);
  });

  test('inCombat true for docked fleet at engaged system', () => {
    const g = galaxy({
      planets: [planet({ id: 'p', systemId: 'system-A', ownerId: 'charter' })],
      fleets: [
        fleet({
          id: 'f',
          ownerFactionId: 'charter',
          location: { kind: 'docked', systemId: 'system-A' },
        }),
      ],
      encounters: [
        {
          id: 'enc-1',
          systemId: 'system-A',
          participants: ['charter', 'marshalate'],
          startedAtTick: 0,
          battleSeed: 1,
        },
      ],
    });
    expect(deriveFleetRows(g, 'charter')[0]!.inCombat).toBe(true);
  });

  test('inCombat false for docked fleet at engaged system whose faction is NOT a participant', () => {
    const g = galaxy({
      factions: [
        CHARTER,
        MARSHALATE,
        {
          id: 'neutrals',
          name: 'Neutrals',
          color: '#888',
          credits: 0,
          bankruptcy: { status: 'solvent', counter: 0 },
        },
      ],
      planets: [planet({ id: 'p', systemId: 'system-A', ownerId: 'neutrals' })],
      fleets: [
        fleet({
          id: 'f',
          ownerFactionId: 'neutrals',
          location: { kind: 'docked', systemId: 'system-A' },
        }),
      ],
      encounters: [
        {
          id: 'enc-1',
          systemId: 'system-A',
          participants: ['charter', 'marshalate'],
          startedAtTick: 0,
          battleSeed: 1,
        },
      ],
    });
    expect(deriveFleetRows(g, 'neutrals')[0]!.inCombat).toBe(false);
  });

  test('inCombat false for transit fleets even with active encounter at endpoints', () => {
    const g = galaxy({
      planets: [
        planet({ id: 'pA', systemId: 'system-A' }),
        planet({ id: 'pB', systemId: 'system-B' }),
      ],
      fleets: [
        fleet({
          id: 'f',
          location: {
            kind: 'transit',
            fromSystemId: 'system-A',
            toSystemId: 'system-B',
            transitProgress: 5,
          },
        }),
      ],
      encounters: [
        {
          id: 'enc-1',
          systemId: 'system-A',
          participants: ['charter', 'marshalate'],
          startedAtTick: 0,
          battleSeed: 1,
        },
      ],
    });
    expect(deriveFleetRows(g, 'charter')[0]!.inCombat).toBe(false);
  });

  test('docked fleet maps location.kind=docked with systemId', () => {
    const g = galaxy({
      planets: [planet({ id: 'p', systemId: 'system-00' })],
      fleets: [
        fleet({
          id: 'f',
          location: { kind: 'docked', systemId: 'system-00' },
        }),
      ],
    });
    const row = deriveFleetRows(g, 'charter')[0]!;
    expect(row.location.kind).toBe('docked');
    if (row.location.kind === 'docked') {
      expect(row.location.systemId).toBe('system-00');
    }
  });

  test('transit fleet maps to from/to/progressFraction/etaSeconds', () => {
    // Two systems DIST units apart in x → dx²=DIST*DIST → duration derived
    // from `transitDurationTicks`. We pick a DIST big enough that the
    // duration is even so `HALF_TICKS = duration / 2` lands exactly at the
    // 0.5 fraction, free of the transit-tuning constant in tick.ts.
    const DIST = 100;
    const DURATION = transitDurationTicks({ x: 0, y: 0 }, { x: DIST, y: 0 });
    const HALF_TICKS = Math.floor(DURATION / 2);
    const g = galaxy({
      planets: [
        planet({ id: 'p-from', systemId: 'sys-from', position: { x: 0, y: 0 } }),
        planet({
          id: 'p-to',
          systemId: 'sys-to',
          position: { x: DIST, y: 0 },
        }),
      ],
      fleets: [
        fleet({
          id: 'f',
          location: {
            kind: 'transit',
            fromSystemId: 'sys-from',
            toSystemId: 'sys-to',
            transitProgress: HALF_TICKS,
          },
        }),
      ],
    });
    const row = deriveFleetRows(g, 'charter')[0]!;
    expect(row.location.kind).toBe('transit');
    if (row.location.kind === 'transit') {
      expect(row.location.fromSystemId).toBe('sys-from');
      expect(row.location.toSystemId).toBe('sys-to');
      expect(row.location.progressFraction).toBeCloseTo(HALF_TICKS / DURATION, 6);
      expect(row.location.etaSeconds).toBeCloseTo((DURATION - HALF_TICKS) / SIM_TICK_HZ, 6);
    }
  });

  test('transit with missing endpoint positions collapses to etaSeconds=null', () => {
    const g = galaxy({
      planets: [],
      fleets: [
        fleet({
          id: 'f',
          location: {
            kind: 'transit',
            fromSystemId: 'sys-missing-a',
            toSystemId: 'sys-missing-b',
            transitProgress: 0,
          },
        }),
      ],
    });
    const row = deriveFleetRows(g, 'charter')[0]!;
    if (row.location.kind !== 'transit') throw new Error('expected transit');
    expect(row.location.etaSeconds).toBeNull();
    expect(row.location.progressFraction).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// deriveGarrisonRows
// -----------------------------------------------------------------------------

describe('deriveGarrisonRows', () => {
  test('only player-owned planets contribute rows', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'a',
          ownerId: 'charter',
          garrison: [ship('g-1', 'frigate')],
        }),
        planet({
          id: 'b',
          ownerId: 'marshalate',
          garrison: [ship('g-2', 'frigate')],
        }),
      ],
    });
    const rows = deriveGarrisonRows(g, 'charter');
    expect(rows.map((r) => r.planetId)).toEqual(['a']);
  });

  test('planets with empty garrisons are excluded', () => {
    const g = galaxy({
      planets: [
        planet({ id: 'a', ownerId: 'charter', garrison: [] }),
        planet({
          id: 'b',
          ownerId: 'charter',
          garrison: [ship('g-1', 'frigate')],
        }),
      ],
    });
    expect(deriveGarrisonRows(g, 'charter').map((r) => r.planetId)).toEqual(['b']);
  });

  test('counts bucket by ship class; total matches garrison length', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'a',
          ownerId: 'charter',
          garrison: [
            ship('g-1', 'frigate'),
            ship('g-2', 'frigate'),
            ship('g-3', 'cruiser'),
            ship('g-4', 'destroyer'),
          ],
        }),
      ],
    });
    const row = deriveGarrisonRows(g, 'charter')[0]!;
    expect(row.counts.frigate).toBe(2);
    expect(row.counts.cruiser).toBe(1);
    expect(row.counts.destroyer).toBe(1);
    expect(row.total).toBe(4);
  });

  test('sorted by planet id ascending', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'planet-c',
          ownerId: 'charter',
          garrison: [ship('s-1')],
        }),
        planet({
          id: 'planet-a',
          ownerId: 'charter',
          garrison: [ship('s-2')],
        }),
      ],
    });
    expect(deriveGarrisonRows(g, 'charter').map((r) => r.planetId)).toEqual([
      'planet-a',
      'planet-c',
    ]);
  });
});

// -----------------------------------------------------------------------------
// deriveBuildQueueRows
// -----------------------------------------------------------------------------

describe('deriveBuildQueueRows', () => {
  test('only player-owned planets contribute orders', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'p-own',
          ownerId: 'charter',
          production: { queue: [order({ id: 'o-1' })] },
        }),
        planet({
          id: 'p-foe',
          ownerId: 'marshalate',
          production: { queue: [order({ id: 'o-2' })] },
        }),
      ],
    });
    const rows = deriveBuildQueueRows(g, 'charter');
    expect(rows.map((r) => r.orderId)).toEqual(['o-1']);
  });

  test('head order ETA = ticksRemaining / SIM_TICK_HZ; isHead is true', () => {
    const g = galaxy({
      planets: [
        planet({
          id: 'p',
          ownerId: 'charter',
          production: {
            queue: [order({ id: 'o-head', ticksRemaining: 60 })],
          },
        }),
      ],
    });
    const [head] = deriveBuildQueueRows(g, 'charter');
    expect(head!.etaSeconds).toBeCloseTo(60 / SIM_TICK_HZ, 6);
    expect(head!.isHead).toBe(true);
  });

  test('every row carries its own completion time (includes its full build duration)', () => {
    // Head frigate 30 ticks remaining → completes at t=1s. Second
    // order is a cruiser → completes at 1 + cruiserSecs. Third order
    // is a frigate → completes at 1 + cruiserSecs + frigateSecs.
    // The HUD's ETA is *completion* time, not "time until it starts".
    const g = galaxy({
      planets: [
        planet({
          id: 'p',
          ownerId: 'charter',
          production: {
            queue: [
              order({ id: 'o-1', ticksRemaining: 30, shipClass: 'frigate' }),
              order({ id: 'o-2', shipClass: 'cruiser' }),
              order({ id: 'o-3', shipClass: 'frigate' }),
            ],
          },
        }),
      ],
    });
    const cs = buildSecondsFor('cruiser');
    const fs = buildSecondsFor('frigate');
    const rows = deriveBuildQueueRows(g, 'charter');
    expect(rows[0]!.etaSeconds).toBeCloseTo(1.0, 6);
    expect(rows[1]!.etaSeconds).toBeCloseTo(1.0 + cs, 6);
    expect(rows[2]!.etaSeconds).toBeCloseTo(1.0 + cs + fs, 6);
    expect(rows[0]!.isHead).toBe(true);
    expect(rows[1]!.isHead).toBe(false);
    expect(rows[2]!.isHead).toBe(false);
  });

  test('rows sorted by ascending completion ETA across planets', () => {
    // Two planets, each with a head + tail order. Completion ETAs:
    //   near-head: 30/30 = 1s
    //   near-tail: 1 + 15 (frigate) = 16s
    //   far-head:  300/30 = 10s
    //   far-tail:  10 + 15 = 25s
    // Sorted ascending by completion time the order interleaves:
    // near-head (1) → far-head (10) → near-tail (16) → far-tail (25).
    const g = galaxy({
      planets: [
        planet({
          id: 'p-far',
          ownerId: 'charter',
          production: {
            queue: [
              order({ id: 'far-head', ticksRemaining: 300 }),
              order({ id: 'far-tail', shipClass: 'frigate' }),
            ],
          },
        }),
        planet({
          id: 'p-near',
          ownerId: 'charter',
          production: {
            queue: [
              order({ id: 'near-head', ticksRemaining: 30 }),
              order({ id: 'near-tail', shipClass: 'frigate' }),
            ],
          },
        }),
      ],
    });
    const rows = deriveBuildQueueRows(g, 'charter');
    expect(rows.map((r) => r.orderId)).toEqual(['near-head', 'far-head', 'near-tail', 'far-tail']);
  });

  test('ETA ties break by planetId then orderId', () => {
    // Two planets, each with one head frigate at the same starting
    // ticksRemaining. ETAs are identical (15s); tie-break must order
    // by planet id ascending.
    const g = galaxy({
      planets: [
        planet({
          id: 'p-b',
          ownerId: 'charter',
          production: { queue: [order({ id: 'o-b' })] },
        }),
        planet({
          id: 'p-a',
          ownerId: 'charter',
          production: { queue: [order({ id: 'o-a' })] },
        }),
      ],
    });
    expect(deriveBuildQueueRows(g, 'charter').map((r) => r.planetId)).toEqual(['p-a', 'p-b']);
  });
});

// -----------------------------------------------------------------------------
// Diff-only apply helpers (mirror state.test.ts shape)
// -----------------------------------------------------------------------------

describe('apply* helpers — diff-only signal writes', () => {
  test('applySystemRows skips when row contents are unchanged', () => {
    createRoot((dispose) => {
      const state = createGalaxyHudState({
        localFactionId: 'charter',
        localFactionColor: CHARTER.color,
        localFactionName: CHARTER.name,
      });
      let writes = 0;
      const original = state.setSystems;
      (state as { setSystems: typeof state.setSystems }).setSystems = ((
        v: readonly SystemRow[] | ((prev: readonly SystemRow[]) => readonly SystemRow[]),
      ) => {
        writes++;
        return original(v as readonly SystemRow[]);
      }) as typeof state.setSystems;

      const a: SystemRow = {
        id: 'p-a',
        name: 'p-a',
        incomePerSecond: 10,
        defenseRating: 0,
        contested: false,
        modifiers: [],
      };
      applySystemRows(state, [a]);
      expect(writes).toBe(1);

      applySystemRows(state, [{ ...a }]);
      expect(writes).toBe(1);

      applySystemRows(state, [{ ...a, incomePerSecond: 12 }]);
      expect(writes).toBe(2);

      dispose();
    });
  });

  test('applyCaptureRows skips when row contents are unchanged, writes on progress change', () => {
    createRoot((dispose) => {
      const state = createGalaxyHudState({
        localFactionId: 'charter',
        localFactionColor: CHARTER.color,
        localFactionName: CHARTER.name,
      });
      let writes = 0;
      const original = state.setCaptures;
      (state as { setCaptures: typeof state.setCaptures }).setCaptures = ((
        v: readonly CaptureRow[] | ((prev: readonly CaptureRow[]) => readonly CaptureRow[]),
      ) => {
        writes++;
        return original(v as readonly CaptureRow[]);
      }) as typeof state.setCaptures;

      const a: CaptureRow = {
        planetId: 'planet-a',
        name: 'planet-a',
        label: CAPTURE.capturing({ side: SIDES.charter.inText }),
        progress: 0.12,
        state: 'advancing',
        defensive: false,
      };
      applyCaptureRows(state, [a]);
      expect(writes).toBe(1);

      // Identical content (same quantized progress) → no write.
      applyCaptureRows(state, [{ ...a }]);
      expect(writes).toBe(1);

      // A 1% progress step dirties the row.
      applyCaptureRows(state, [{ ...a, progress: 0.13 }]);
      expect(writes).toBe(2);

      // State / defensive flips dirty the row too.
      applyCaptureRows(state, [{ ...a, progress: 0.13, state: 'decaying' }]);
      expect(writes).toBe(3);

      dispose();
    });
  });

  test('applyFleetRows tracks shipCount + location', () => {
    createRoot((dispose) => {
      const state = createGalaxyHudState({
        localFactionId: 'charter',
        localFactionColor: CHARTER.color,
        localFactionName: CHARTER.name,
      });
      let writes = 0;
      const original = state.setFleets;
      (state as { setFleets: typeof state.setFleets }).setFleets = ((
        v: readonly FleetRow[] | ((prev: readonly FleetRow[]) => readonly FleetRow[]),
      ) => {
        writes++;
        return original(v as readonly FleetRow[]);
      }) as typeof state.setFleets;

      const base: FleetRow = {
        id: 'f',
        shipCount: 2,
        counts: { frigate: 2, cruiser: 0, destroyer: 0 },
        location: { kind: 'docked', systemId: 'sys-a' },
        inCombat: false,
      };
      applyFleetRows(state, [base]);
      expect(writes).toBe(1);

      applyFleetRows(state, [{ ...base }]);
      expect(writes).toBe(1);

      const transit: FleetRow = {
        ...base,
        location: {
          kind: 'transit',
          fromSystemId: 'sys-a',
          toSystemId: 'sys-b',
          progressFraction: 0.1,
          etaSeconds: 5,
        },
      };
      applyFleetRows(state, [transit]);
      expect(writes).toBe(2);

      // inCombat toggle alone must dirty the row.
      applyFleetRows(state, [{ ...transit, inCombat: true }]);
      expect(writes).toBe(3);

      dispose();
    });
  });

  // Regression: an in-transit fleet's transitProgress advances every sim tick,
  // so its raw progressFraction/etaSeconds drift on every frame. If applyFleetRows
  // wrote on that drift, the fleet list would get a fresh array reference ~30×/s,
  // the unkeyed `.map()` in GalaxyHud would rebuild every <li>, and a click in
  // flight (mousedown→mouseup) would be torn off its <button> — in-transit fleets
  // become unselectable. The diff must compare at the displayed granularity
  // (integer percent + whole-second ETA) so the rows stay stable between visible
  // changes.
  test('applyFleetRows ignores sub-second transit drift, writes on a whole-second / percent step', () => {
    createRoot((dispose) => {
      const state = createGalaxyHudState({
        localFactionId: 'charter',
        localFactionColor: CHARTER.color,
        localFactionName: CHARTER.name,
      });
      let writes = 0;
      const original = state.setFleets;
      (state as { setFleets: typeof state.setFleets }).setFleets = ((
        v: readonly FleetRow[] | ((prev: readonly FleetRow[]) => readonly FleetRow[]),
      ) => {
        writes++;
        return original(v as readonly FleetRow[]);
      }) as typeof state.setFleets;

      const transit = (progressFraction: number, etaSeconds: number): FleetRow => ({
        id: 'f',
        shipCount: 2,
        counts: { frigate: 2, cruiser: 0, destroyer: 0 },
        location: {
          kind: 'transit',
          fromSystemId: 'sys-a',
          toSystemId: 'sys-b',
          progressFraction,
          etaSeconds,
        },
        inCombat: false,
      });

      applyFleetRows(state, [transit(0.1, 100)]);
      expect(writes).toBe(1);

      // One tick of drift: ETA 100s → 99.5s, progress 10.0% → 10.4%. Same
      // displayed second (ceil → 100) and percent (round → 10) → no write.
      applyFleetRows(state, [transit(0.104, 99.5)]);
      expect(writes).toBe(1);

      // Crossing a whole-second ETA boundary (ceil 100 → 99) dirties the row.
      applyFleetRows(state, [transit(0.104, 98.5)]);
      expect(writes).toBe(2);

      // Crossing an integer-percent progress boundary (10% → 13%) dirties it.
      applyFleetRows(state, [transit(0.13, 98.5)]);
      expect(writes).toBe(3);

      dispose();
    });
  });

  test('applyGarrisonRows tracks per-class counts + total', () => {
    createRoot((dispose) => {
      const state = createGalaxyHudState({
        localFactionId: 'charter',
        localFactionColor: CHARTER.color,
        localFactionName: CHARTER.name,
      });
      let writes = 0;
      const original = state.setGarrisons;
      (state as { setGarrisons: typeof state.setGarrisons }).setGarrisons = ((
        v: readonly GarrisonRow[] | ((prev: readonly GarrisonRow[]) => readonly GarrisonRow[]),
      ) => {
        writes++;
        return original(v as readonly GarrisonRow[]);
      }) as typeof state.setGarrisons;

      const a: GarrisonRow = {
        planetId: 'p',
        name: 'p',
        counts: { frigate: 2, cruiser: 0, destroyer: 0 },
        total: 2,
      };
      applyGarrisonRows(state, [a]);
      expect(writes).toBe(1);

      applyGarrisonRows(state, [{ ...a }]);
      expect(writes).toBe(1);

      // Same total, different mix → write.
      applyGarrisonRows(state, [
        {
          planetId: 'p',
          name: 'p',
          counts: { frigate: 1, cruiser: 1, destroyer: 0 },
          total: 2,
        },
      ]);
      expect(writes).toBe(2);

      dispose();
    });
  });

  test('applyBuildQueueRows tracks etaSeconds + isHead', () => {
    createRoot((dispose) => {
      const state = createGalaxyHudState({
        localFactionId: 'charter',
        localFactionColor: CHARTER.color,
        localFactionName: CHARTER.name,
      });
      let writes = 0;
      const original = state.setBuildQueues;
      (state as { setBuildQueues: typeof state.setBuildQueues }).setBuildQueues = ((
        v:
          | readonly BuildQueueRow[]
          | ((prev: readonly BuildQueueRow[]) => readonly BuildQueueRow[]),
      ) => {
        writes++;
        return original(v as readonly BuildQueueRow[]);
      }) as typeof state.setBuildQueues;

      const a: BuildQueueRow = {
        planetId: 'p',
        name: 'p',
        orderId: 'o',
        shipClass: 'frigate',
        etaSeconds: 2.0,
        isHead: true,
      };
      applyBuildQueueRows(state, [a]);
      expect(writes).toBe(1);

      applyBuildQueueRows(state, [{ ...a }]);
      expect(writes).toBe(1);

      applyBuildQueueRows(state, [{ ...a, etaSeconds: 1.9 }]);
      expect(writes).toBe(2);

      dispose();
    });
  });
});

// -----------------------------------------------------------------------------
// computeEconomyBreakdown — the itemized ledger behind computeCreditRate.
// -----------------------------------------------------------------------------

describe('computeEconomyBreakdown', () => {
  test('splits income / fleet upkeep / garrison upkeep with counts; net matches computeCreditRate', () => {
    const g = galaxy({
      planets: [
        planet({ id: 'a', ownerId: 'charter', garrison: [ship('g-1', 'cruiser')] }),
        planet({ id: 'b', ownerId: 'charter' }),
        planet({ id: 'c', ownerId: 'marshalate', garrison: [ship('g-2', 'destroyer')] }),
      ],
      fleets: [
        fleet({
          id: 'f-1',
          ownerFactionId: 'charter',
          ships: [ship('s-1', 'frigate'), ship('s-2', 'destroyer')],
        }),
        fleet({ id: 'f-2', ownerFactionId: 'marshalate', ships: [ship('s-3', 'destroyer')] }),
      ],
    });
    const eco = computeEconomyBreakdown(g, 'charter');
    expect(eco.planetIncome).toBe(2 * incomePerSystemPerSecond);
    expect(eco.planetCount).toBe(2);
    expect(eco.occupationPenalty).toBe(0);
    expect(eco.fleetUpkeep).toBe(frigateMaintenancePerSecond + destroyerMaintenancePerSecond);
    expect(eco.fleetShipCount).toBe(2);
    // Fractional reserve rate: floor(cruiser 8 / divisor 5) = 1.
    expect(eco.garrisonUpkeep).toBe(garrisonUpkeepPerSecond([{ shipClass: 'cruiser' }]));
    expect(eco.garrisonShipCount).toBe(1);
    expect(eco.net).toBe(
      eco.planetIncome - eco.occupationPenalty - eco.fleetUpkeep - eco.garrisonUpkeep,
    );
    expect(eco.net).toBe(computeCreditRate(g, 'charter'));
  });

  test('occupation penalty is itemized separately from base income', () => {
    // Resistance is fixed-point 0..10000 (10000 ≙ 100.00%); 8000 = 80%, deep
    // enough that the floor()'d penalty exceeds base income (net-negative).
    const occupied = planet({
      id: 'a',
      ownerId: 'charter',
      income: 20,
      occupationResistance: 8000,
    });
    const g = galaxy({ planets: [occupied] });
    const eco = computeEconomyBreakdown(g, 'charter');
    // Base income reported PRE-penalty; the penalty is its own line and the
    // two recombine to the same effective figure the reducer applies.
    expect(eco.planetIncome).toBe(incomeForPlanet(occupied));
    expect(eco.occupationPenalty).toBe(
      incomeForPlanet(occupied) - effectiveIncomeForPlanet(occupied),
    );
    expect(eco.occupationPenalty).toBeGreaterThan(0);
    expect(eco.net).toBe(computeCreditRate(g, 'charter'));
  });

  test('faction with nothing yields the all-zero breakdown', () => {
    const eco = computeEconomyBreakdown(galaxy(), 'charter');
    expect(eco).toEqual(EMPTY_ECONOMY_BREAKDOWN);
  });

  test('sameEconomyBreakdown: structural equality, field-sensitive', () => {
    const g = galaxy({ planets: [planet({ id: 'a', ownerId: 'charter' })] });
    const a = computeEconomyBreakdown(g, 'charter');
    const b = computeEconomyBreakdown(g, 'charter');
    expect(sameEconomyBreakdown(a, b)).toBe(true);
    expect(sameEconomyBreakdown(a, { ...b, fleetShipCount: b.fleetShipCount + 1 })).toBe(false);
    expect(sameEconomyBreakdown(a, { ...b, net: b.net - 1 })).toBe(false);
  });
});
