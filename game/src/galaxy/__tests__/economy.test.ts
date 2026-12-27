// @vitest-environment node
//
// Economy phase coverage. Pinned behaviours per economy.md (income, upkeep):
//   1. Cadence: applies on tick % 30 === 0 only; non-cadence ticks are a
//      reference-equal no-op so the per-tick state hash is stable.
//   2. Income: ownedCount * incomePerSystemPerSecond per faction; Unowned
//      planets contribute 0.
//   3. Maintenance: every ship pays — fleets (regardless of docked /
//      transit), garrison ships (charged to the planet's owner). Sum is
//      `maintenancePerSecondFor(shipClass)` per ship.
//   4. credits += income - maintenance applied per faction sorted by
//      faction.id ascending; integer arithmetic; output is sorted.
//   5. Determinism: shuffled-input + sorted-input runs produce bit-identical
//      faction lists.
//   6. End-to-end via galaxyTick: 5-system / 20-frigate net +10/s
//      accumulates correctly over 60 simulated seconds; lose 3 systems →
//      net -20/s, credits cross zero on the expected tick.

import { describe, expect, test } from 'vitest';

import {
  cruiserMaintenancePerSecond,
  destroyerMaintenancePerSecond,
  frigateMaintenancePerSecond,
  garrisonMaintenanceDivisor,
  garrisonUpkeepPerSecond,
  incomePerSystemPerSecond,
  occupationResistanceMax,
} from '@core/balance';
import type {
  Faction,
  FactionId,
  Fleet,
  GalaxyState,
  Planet,
  ShipClassId,
  ShipInstance,
} from '@core/types';

import { applyEconomyStep } from '../economy';
import { galaxyTick } from '../tick';

// -----------------------------------------------------------------------------
// Builders — minimal, sim-runnable shapes (no scenario factory dependency, so
// the tests pin economy semantics independent of the armistice seed).
// -----------------------------------------------------------------------------

function faction(id: FactionId, credits = 0): Faction {
  return {
    id,
    name: id,
    color: '#000000',
    credits,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function ship(id: string, shipClass: ShipClassId = 'frigate'): ShipInstance {
  return { id, shipClass, hp: { current: 1, max: 1 }, xp: 0 };
}

function shipsN(prefix: string, count: number, klass: ShipClassId = 'frigate'): ShipInstance[] {
  const out: ShipInstance[] = [];
  for (let i = 0; i < count; i++) {
    out.push(ship(`${prefix}-${String(i).padStart(3, '0')}`, klass));
  }
  return out;
}

function ownedPlanet(id: string, ownerId: FactionId | null, garrison: ShipInstance[] = []): Planet {
  return {
    id,
    systemId: id.replace('planet-', 'system-'),
    ownerId,
    production: { queue: [] },
    garrison,
    captureProgress: { factionId: null, progress: 0 },
    position: { x: 0, y: 0 },
  };
}

// Like `ownedPlanet` but carries an explicit per-world income (authored from
// in-universe value via content/map → Planet.income). Planets without it fall
// back to the flat `incomePerSystemPerSecond` baseline (see `incomeForPlanet`).
function incomePlanet(id: string, ownerId: FactionId | null, income: number): Planet {
  return { ...ownedPlanet(id, ownerId), income };
}

function dockedFleet(id: string, ownerId: FactionId, ships: ShipInstance[]): Fleet {
  return {
    id,
    ownerFactionId: ownerId,
    location: { kind: 'docked', systemId: 'system-X' },
    ships,
  };
}

function transitFleet(id: string, ownerId: FactionId, ships: ShipInstance[]): Fleet {
  return {
    id,
    ownerFactionId: ownerId,
    location: {
      kind: 'transit',
      fromSystemId: 'system-A',
      toSystemId: 'system-B',
      transitProgress: 0,
    },
    ships,
  };
}

// Build a minimal but valid GalaxyState. Used by the end-to-end galaxyTick
// scenarios so the behaviour is exercised through the same wiring the host
// uses, not just `applyEconomyStep` in isolation.
function makeGalaxy(opts: {
  factions: readonly Faction[];
  planets: readonly Planet[];
  fleets: readonly Fleet[];
}): GalaxyState {
  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions: [...opts.factions].sort(compareById),
    planets: [...opts.planets].sort(compareById),
    fleets: [...opts.fleets].sort(compareById),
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

function findFaction(galaxy: GalaxyState, id: FactionId): Faction {
  return galaxy.factions.find((f) => f.id === id)!;
}

// -----------------------------------------------------------------------------
// Cadence
// -----------------------------------------------------------------------------

describe('applyEconomyStep — cadence', () => {
  test('non-cadence ticks return the input array unchanged (reference equal)', () => {
    const factions = [faction('player', 100)];
    const planets = [ownedPlanet('planet-A', 'player')];
    const fleets: Fleet[] = [];
    for (const tick of [1, 2, 7, 15, 29, 31, 59, 61]) {
      const result = applyEconomyStep(factions, fleets, planets, tick);
      expect(result).toBe(factions); // same reference, not just equal
    }
  });

  test('cadence ticks (multiples of 30) return a fresh array with delta applied', () => {
    const factions = [faction('player', 100)];
    const planets = [ownedPlanet('planet-A', 'player')];
    const fleets: Fleet[] = [];
    for (const tick of [30, 60, 90, 1800]) {
      const result = applyEconomyStep(factions, fleets, planets, tick);
      expect(result).not.toBe(factions);
      expect(result[0]!.credits).toBe(100 + incomePerSystemPerSecond);
    }
  });

  test('tick 0 does NOT fire economy (cadence applies to post-increment ticks)', () => {
    // The galaxyTick caller passes `galaxy.tick + 1`, never 0 — but the
    // function's contract is "tick % 30 === 0 fires". Tick 0 satisfies that
    // and would fire, which is by design for the formula. We pin this as
    // the documented behaviour rather than a hidden carve-out: the caller
    // is responsible for not invoking the function with tick=0 if they
    // want tick 30 to be the first fire.
    const factions = [faction('player', 100)];
    const planets = [ownedPlanet('planet-A', 'player')];
    const result = applyEconomyStep(factions, [], planets, 0);
    expect(result[0]!.credits).toBe(100 + incomePerSystemPerSecond);
  });
});

// -----------------------------------------------------------------------------
// Income
// -----------------------------------------------------------------------------

describe('applyEconomyStep — income', () => {
  test('ownedCount * incomePerSystemPerSecond per faction', () => {
    const factions = [faction('player', 0)];
    const planets = [
      ownedPlanet('planet-A', 'player'),
      ownedPlanet('planet-B', 'player'),
      ownedPlanet('planet-C', 'player'),
      ownedPlanet('planet-D', 'player'),
      ownedPlanet('planet-E', 'player'),
    ];
    const result = applyEconomyStep(factions, [], planets, 30);
    expect(result[0]!.credits).toBe(5 * incomePerSystemPerSecond);
  });

  test('Unowned planets contribute 0 to anyone', () => {
    const factions = [faction('player', 0)];
    const planets = [
      ownedPlanet('planet-A', 'player'),
      ownedPlanet('planet-B', null), // Unowned — should not contribute
      ownedPlanet('planet-C', null),
    ];
    const result = applyEconomyStep(factions, [], planets, 30);
    expect(result[0]!.credits).toBe(1 * incomePerSystemPerSecond);
  });

  test('different factions accrue independently from their own planets', () => {
    const factions = [faction('alpha', 0), faction('beta', 0)];
    const planets = [
      ownedPlanet('planet-A', 'alpha'),
      ownedPlanet('planet-B', 'alpha'),
      ownedPlanet('planet-C', 'beta'),
    ];
    const result = applyEconomyStep(factions, [], planets, 30);
    const alpha = result.find((f) => f.id === 'alpha')!;
    const beta = result.find((f) => f.id === 'beta')!;
    expect(alpha.credits).toBe(2 * incomePerSystemPerSecond);
    expect(beta.credits).toBe(1 * incomePerSystemPerSecond);
  });

  test('trade-hub modifier adds its flat income bonus on top of the base', () => {
    const factions = [faction('player', 0)];
    const planets = [
      // base income 24 + trade-hub bonus 12 = 36
      { ...incomePlanet('planet-A', 'player', 24), modifiers: ['trade-hub'] as const },
      // plain world contributes its base only
      incomePlanet('planet-B', 'player', 10),
    ];
    const result = applyEconomyStep(factions, [], planets, 30);
    expect(result[0]!.credits).toBe(36 + 10);
  });

  test('per-world income: credits accrue Σ planet.income, not flat ownedCount×baseline', () => {
    // A faction holding a rich world (30/s) + a poor one
    // (5/s) earns 35/s — not 2×10 — proving income reads the
    // authored per-world value rather than a flat per-system rate.
    const factions = [faction('player', 0)];
    const planets = [
      incomePlanet('planet-rich', 'player', 30),
      incomePlanet('planet-poor', 'player', 5),
    ];
    const result = applyEconomyStep(factions, [], planets, 30);
    expect(result[0]!.credits).toBe(35);
  });

  test('mixed authored + baseline planets sum correctly', () => {
    // One authored world (15/s) + one planet without explicit income (falls
    // back to incomePerSystemPerSecond).
    const factions = [faction('player', 0)];
    const planets = [incomePlanet('planet-A', 'player', 15), ownedPlanet('planet-B', 'player')];
    const result = applyEconomyStep(factions, [], planets, 30);
    expect(result[0]!.credits).toBe(15 + incomePerSystemPerSecond);
  });

  test('unowned high-value world contributes nothing', () => {
    const factions = [faction('player', 0)];
    const planets = [
      incomePlanet('planet-A', 'player', 12),
      incomePlanet('planet-rich', null, 30), // neutral — no owner to credit
    ];
    const result = applyEconomyStep(factions, [], planets, 30);
    expect(result[0]!.credits).toBe(12);
  });

  test('occupation resistance reduces — and can invert — a world income', () => {
    // A freshly-captured world at full resistance contributes its NEGATIVE
    // effective income: base 12 → −12, dragging the faction's net below the
    // rest of its take. Here the only owned world is the resisted one, so
    // credits go net-negative on the cadence fire.
    const factions = [faction('player', 0)];
    const resisted: Planet = {
      ...incomePlanet('planet-occupied', 'player', 12),
      occupationResistance: occupationResistanceMax,
    };
    const result = applyEconomyStep(factions, [], [resisted], 30);
    expect(result[0]!.credits).toBe(-12);
  });

  test('a calm world subsidizes a resisted one (drain nets against income)', () => {
    // Calm world (+20) + freshly-captured world (base 10, full R → −10) nets +10.
    const factions = [faction('player', 0)];
    const resisted: Planet = {
      ...incomePlanet('planet-occupied', 'player', 10),
      occupationResistance: occupationResistanceMax,
    };
    const planets = [incomePlanet('planet-calm', 'player', 20), resisted];
    const result = applyEconomyStep(factions, [], planets, 30);
    expect(result[0]!.credits).toBe(10);
  });
});

// -----------------------------------------------------------------------------
// Maintenance
// -----------------------------------------------------------------------------

describe('applyEconomyStep — maintenance', () => {
  test('docked fleet ships pay maintenance per shipClass', () => {
    const factions = [faction('player', 1000)];
    const fleets = [
      dockedFleet('fleet-A', 'player', [
        ship('s-1', 'frigate'),
        ship('s-2', 'frigate'),
        ship('s-3', 'cruiser'),
      ]),
    ];
    const result = applyEconomyStep(factions, fleets, [], 30);
    const expected = 1000 - (2 * frigateMaintenancePerSecond + cruiserMaintenancePerSecond);
    expect(result[0]!.credits).toBe(expected);
  });

  test('in-transit fleets still pay maintenance (no combat carve-out)', () => {
    // All ships pay maintenance: in transit, in garrison and inside a
    // battle (economy.md, Upkeep).
    const factions = [faction('player', 1000)];
    const fleets = [transitFleet('fleet-A', 'player', shipsN('s', 4, 'frigate'))];
    const result = applyEconomyStep(factions, fleets, [], 30);
    expect(result[0]!.credits).toBe(1000 - 4 * frigateMaintenancePerSecond);
  });

  test('garrison ships are charged to the planet owner at the fractional reserve rate', () => {
    const factions = [faction('player', 1000)];
    const garrison = [ship('g-1', 'frigate'), ship('g-2', 'destroyer')];
    const planets = [ownedPlanet('planet-A', 'player', garrison)];
    const result = applyEconomyStep(factions, [], planets, 30);
    // +1 system income, − the mothballed-reserve garrison rate (full-rate
    // sum / garrisonMaintenanceDivisor, floored per planet) — NOT the full
    // fleet rate. Same helper the reducer charges through.
    const expected = 1000 + incomePerSystemPerSecond - garrisonUpkeepPerSecond(garrison);
    expect(garrisonUpkeepPerSecond(garrison)).toBe(
      Math.floor(
        (frigateMaintenancePerSecond + destroyerMaintenancePerSecond) / garrisonMaintenanceDivisor,
      ),
    );
    expect(result[0]!.credits).toBe(expected);
  });

  test('a small garrison can floor to literally free upkeep', () => {
    // 2 frigates = 4 full-rate; 4 / 5 floors to 0 — parking a frigate
    // screen on a world costs nothing until you deploy it.
    const factions = [faction('player', 1000)];
    const planets = [
      ownedPlanet('planet-A', 'player', [ship('g-1', 'frigate'), ship('g-2', 'frigate')]),
    ];
    const result = applyEconomyStep(factions, [], planets, 30);
    expect(result[0]!.credits).toBe(1000 + incomePerSystemPerSecond);
  });

  test('garrison on Unowned planets pays no faction (ownership flipped to null)', () => {
    // Edge case: a planet that decaptures to Unowned still carries its
    // garrison structurally (no rule wipes garrison on capture transition,
    // only the build queue clears — economy.md). The garrison's ships are
    // no longer attributed to anyone for either presence (capture.ts) or
    // maintenance (here). This is a deliberate "no-man's-land" tax hole
    // documented in economy.ts.
    const factions = [faction('player', 1000)];
    const planets = [ownedPlanet('planet-A', null, shipsN('g', 5, 'frigate'))];
    const result = applyEconomyStep(factions, [], planets, 30);
    expect(result[0]!.credits).toBe(1000); // unchanged — no income, no maintenance
  });
});

// -----------------------------------------------------------------------------
// Determinism — sorted iteration regression
// -----------------------------------------------------------------------------

describe('applyEconomyStep — determinism', () => {
  test('output is sorted by faction.id ascending regardless of input order', () => {
    const a = faction('zeta', 100);
    const b = faction('alpha', 200);
    const c = faction('mu', 50);
    const planets = [
      ownedPlanet('planet-A', 'zeta'),
      ownedPlanet('planet-B', 'alpha'),
      ownedPlanet('planet-C', 'alpha'),
      ownedPlanet('planet-D', 'mu'),
    ];
    const shuffled = applyEconomyStep([a, b, c], [], planets, 30);
    const sorted = applyEconomyStep([b, c, a], [], planets, 30);
    expect(shuffled.map((f) => f.id)).toEqual(['alpha', 'mu', 'zeta']);
    expect(sorted.map((f) => f.id)).toEqual(['alpha', 'mu', 'zeta']);
    expect(JSON.stringify(shuffled)).toBe(JSON.stringify(sorted));
  });

  test('shuffling fleets / planets does not change credits delta (integer commutativity + sorted iteration)', () => {
    const factions = [faction('player', 0)];
    const planetsA = [
      ownedPlanet('planet-zzz', 'player', [ship('g-1', 'cruiser')]),
      ownedPlanet('planet-aaa', 'player', [ship('g-2', 'frigate')]),
    ];
    const fleetsA = [
      dockedFleet('fleet-zzz', 'player', [ship('s-1', 'destroyer')]),
      dockedFleet('fleet-aaa', 'player', [ship('s-2', 'frigate')]),
    ];
    const planetsB = [...planetsA].reverse();
    const fleetsB = [...fleetsA].reverse();
    const a = applyEconomyStep(factions, fleetsA, planetsA, 30);
    const b = applyEconomyStep(factions, fleetsB, planetsB, 30);
    expect(a[0]!.credits).toBe(b[0]!.credits);
  });

  test('does not mutate the input collections', () => {
    const factions = [faction('player', 100)];
    const planets = [ownedPlanet('planet-A', 'player', [ship('g', 'frigate')])];
    const fleets = [dockedFleet('fleet-A', 'player', [ship('s', 'frigate')])];
    const factionsBefore = JSON.stringify(factions);
    const planetsBefore = JSON.stringify(planets);
    const fleetsBefore = JSON.stringify(fleets);
    applyEconomyStep(factions, fleets, planets, 30);
    expect(JSON.stringify(factions)).toBe(factionsBefore);
    expect(JSON.stringify(planets)).toBe(planetsBefore);
    expect(JSON.stringify(fleets)).toBe(fleetsBefore);
  });
});

// -----------------------------------------------------------------------------
// End-to-end via galaxyTick — typical factions
// -----------------------------------------------------------------------------

describe('galaxyTick — economy integration (economy.md)', () => {
  test('multi-system player accumulates positive net over 60 simulated seconds', () => {
    // Gross income = NUM_SYSTEMS * incomePerSystemPerSecond, maintenance =
    // NUM_FRIGATES * frigateMaintenancePerSecond, net = gross - maint.
    // Frigate count chosen so the scenario nets positive under the current
    // tuning. Over 60 s (1800 ticks) starting from credits=0 the player
    // accumulates 60 * net.
    const NUM_SYSTEMS = 5;
    const NUM_FRIGATES = 10;
    const grossPerSec = NUM_SYSTEMS * incomePerSystemPerSecond;
    const maintPerSec = NUM_FRIGATES * frigateMaintenancePerSecond;
    const netPerSec = grossPerSec - maintPerSec;
    expect(netPerSec).toBeGreaterThan(0); // sanity: scenario must net positive
    const player = faction('player', 0);
    const planets: Planet[] = [];
    for (let i = 0; i < NUM_SYSTEMS; i++) planets.push(ownedPlanet(`planet-${i}`, 'player'));
    const ships = shipsN('frig', NUM_FRIGATES, 'frigate');
    const fleet = dockedFleet('fleet-A', 'player', ships);

    let state = makeGalaxy({ factions: [player], planets, fleets: [fleet] });
    for (let t = 0; t < 1800; t++) state = galaxyTick(state).next;
    expect(state.tick).toBe(1800);
    expect(findFaction(state, 'player').credits).toBe(60 * netPerSec);
  });

  test('losing 3 systems flips net negative; credits cross zero on the expected tick', () => {
    // Setup: 5-system / NUM_FRIGATES-frigate with starting credits chosen
    // so Phase A nets positive and Phase B (after losing 3 systems) nets
    // negative. Run for 1 second of solvent income, then decapture three
    // planets and watch credits decay across 1 Hz economy fires.
    const NUM_FRIGATES = 10;
    const grossA = 5 * incomePerSystemPerSecond;
    const grossB = 2 * incomePerSystemPerSecond;
    const maintPerSec = NUM_FRIGATES * frigateMaintenancePerSecond;
    const netA = grossA - maintPerSec;
    const netB = grossB - maintPerSec;
    expect(netA).toBeGreaterThan(0);
    expect(netB).toBeLessThan(0);
    const startingCredits = 100;
    const player = faction('player', startingCredits);
    const planets: Planet[] = [];
    for (let i = 0; i < 5; i++) planets.push(ownedPlanet(`planet-${i}`, 'player'));
    const ships = shipsN('frig', NUM_FRIGATES, 'frigate');
    const fleet = dockedFleet('fleet-A', 'player', ships);

    let state = makeGalaxy({ factions: [player], planets, fleets: [fleet] });
    // Phase A: one second of solvent income (tick 1..30; economy fires at 30).
    for (let t = 0; t < 30; t++) state = galaxyTick(state).next;
    const afterPhaseA = startingCredits + netA;
    expect(findFaction(state, 'player').credits).toBe(afterPhaseA);

    // Decapture 3 of the player's planets to Unowned (no garrison so the
    // ships staying owned by the fleet keeps maintenance flat).
    state = {
      ...state,
      planets: state.planets.map((p) =>
        ['planet-0', 'planet-1', 'planet-2'].includes(p.id) ? { ...p, ownerId: null } : p,
      ),
    };

    // Phase B: fire economy until credits cross strictly below zero. Each
    // fire adds netB (negative) to credits. Loop with an upper-bound
    // safety so a future tuning that makes netB very small doesn't spin.
    const maxFires = Math.floor(afterPhaseA / -netB) + 2;
    let lastCredits = afterPhaseA;
    for (let i = 1; i <= maxFires; i++) {
      for (let t = 0; t < 30; t++) state = galaxyTick(state).next;
      lastCredits = findFaction(state, 'player').credits;
      expect(lastCredits).toBe(afterPhaseA + i * netB);
      if (lastCredits < 0) break;
    }
    expect(lastCredits).toBeLessThan(0);
  });

  test('iteration order is sorted: two factions credit independently, output id-ascending', () => {
    // Regression for the determinism contract: per-faction credit updates
    // must not depend on the input array order. Constructed with two
    // factions whose ids are deliberately reverse-alphabetical from their
    // owned-planet ids to guard against an "iterate in input order" bug.
    const ships = shipsN('frig', 4, 'frigate');
    const galaxy = makeGalaxy({
      factions: [faction('zeta', 0), faction('alpha', 0)],
      planets: [
        ownedPlanet('planet-1', 'zeta'),
        ownedPlanet('planet-2', 'alpha'),
        ownedPlanet('planet-3', 'alpha'),
      ],
      fleets: [
        dockedFleet('fleet-zeta', 'zeta', ships.slice(0, 2)),
        dockedFleet('fleet-alpha', 'alpha', ships.slice(2)),
      ],
    });
    let state = galaxy;
    for (let t = 0; t < 30; t++) state = galaxyTick(state).next;
    // Faction list is id-sorted ascending in the output.
    expect(state.factions.map((f) => f.id)).toEqual(['alpha', 'zeta']);
    // Each faction got their own income - maintenance independently.
    const alpha = findFaction(state, 'alpha');
    const zeta = findFaction(state, 'zeta');
    expect(alpha.credits).toBe(2 * incomePerSystemPerSecond - 2 * frigateMaintenancePerSecond);
    expect(zeta.credits).toBe(1 * incomePerSystemPerSecond - 2 * frigateMaintenancePerSecond);
  });
});
