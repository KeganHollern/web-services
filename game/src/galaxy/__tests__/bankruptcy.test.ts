// @vitest-environment node
//
// Bankruptcy state machine coverage. Pinned behaviours per economy.md,
// Bankruptcy:
//   1. Solvent → Bankrupt onset: counter ticks up while `credits < 0`,
//      transition fires when counter reaches `bankruptcyOnsetSeconds * 30`
//      (default 300 ticks ≈ 10 s @ 30 Hz). Counter resets to 0 on transition.
//   2. Bankrupt → Solvent recovery: counter ticks up while
//      `credits >= bankruptcyRecoverThreshold`, transition fires when
//      counter reaches `bankruptcyRecoverySeconds * 30` (default 600 ticks
//      ≈ 20 s @ 30 Hz). Counter resets to 0 on transition.
//   3. Hysteresis: recovery requires `credits >= 50`, NOT bare break-even.
//      Hovering credits between 0 and 49 in a Bankrupt faction does NOT
//      advance recovery.
//   4. Streak reset: any tick that breaks the active-edge predicate resets
//      `counter` to 0. The next true tick restarts from 1.
//   5. Reference equality: when no faction's bankruptcy state changes this
//      tick (counter unchanged + status unchanged), the function returns
//      the input array reference verbatim — keeps the per-tick state hash
//      stable on long runs of solvent / positive-credit gameplay.
//   6. Determinism: output array is sorted by faction.id ascending; same
//      input ⇒ identical output regardless of input order.
//   7. State-hash inclusion: `Faction.bankruptcy` is part of the per-tick
//      state. JSON-stringify a faction list before/after a bankruptcy
//      transition and confirm the serialized form changes — the canonical
//      hash will detect any per-tick state difference.
//   8. End-to-end via galaxyTick: a faction bleeds maintenance to negative
//      credits, sits there 10 s, transitions to Bankrupt; then is rescued
//      to credits >= 50, sits there 20 s, recovers to Solvent.

import { describe, expect, test } from 'vitest';

import {
  bankruptcyOnsetSeconds,
  bankruptcyRecoverThreshold,
  bankruptcyRecoverySeconds,
  frigateMaintenancePerSecond,
  incomePerSystemPerSecond,
} from '@core/balance';
import { SIM_TICK_HZ } from '@core/clock';
import type {
  BankruptcyStatus,
  Faction,
  FactionId,
  Fleet,
  GalaxyState,
  Planet,
  ShipClassId,
  ShipInstance,
} from '@core/types';

import { applyBankruptcyStep } from '../bankruptcy';
import { galaxyTick } from '../tick';

const ONSET_TICKS = bankruptcyOnsetSeconds * SIM_TICK_HZ; // 300
const RECOVERY_TICKS = bankruptcyRecoverySeconds * SIM_TICK_HZ; // 600

// -----------------------------------------------------------------------------
// Builders
// -----------------------------------------------------------------------------

function faction(
  id: FactionId,
  credits: number,
  status: BankruptcyStatus = 'solvent',
  counter = 0,
): Faction {
  return {
    id,
    name: id,
    color: '#000000',
    credits,
    bankruptcy: { status, counter },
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

function ownedPlanet(id: string, ownerId: FactionId | null): Planet {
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

function dockedFleet(id: string, ownerId: FactionId, ships: ShipInstance[]): Fleet {
  return {
    id,
    ownerFactionId: ownerId,
    location: { kind: 'docked', systemId: 'system-X' },
    ships,
  };
}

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
// Onset (Solvent → Bankrupt)
// -----------------------------------------------------------------------------

describe('applyBankruptcyStep — solvent → bankrupt onset', () => {
  test('counter increments on each tick while credits < 0', () => {
    let factions: readonly Faction[] = [faction('player', -1)];
    for (let i = 1; i <= 5; i++) {
      factions = applyBankruptcyStep(factions);
      expect(factions[0]!.bankruptcy.counter).toBe(i);
      expect(factions[0]!.bankruptcy.status).toBe('solvent');
    }
  });

  test('transitions to bankrupt exactly when counter reaches onset threshold', () => {
    // Onset threshold = 10 s * 30 Hz = 300 ticks. Tick 299 is still
    // solvent; tick 300 (counter would reach 300) flips to bankrupt and
    // resets counter to 0.
    let factions: readonly Faction[] = [faction('player', -1)];
    for (let i = 0; i < ONSET_TICKS - 1; i++) {
      factions = applyBankruptcyStep(factions);
    }
    // After 299 ticks, status is solvent and counter is 299.
    expect(factions[0]!.bankruptcy.status).toBe('solvent');
    expect(factions[0]!.bankruptcy.counter).toBe(ONSET_TICKS - 1);

    // Tick 300 — predicate true, counter becomes 300, threshold reached, flip.
    factions = applyBankruptcyStep(factions);
    expect(factions[0]!.bankruptcy.status).toBe('bankrupt');
    expect(factions[0]!.bankruptcy.counter).toBe(0);
  });

  test('counter resets to 0 if credits return to non-negative before threshold', () => {
    let factions: readonly Faction[] = [faction('player', -1)];
    // 100 ticks negative.
    for (let i = 0; i < 100; i++) factions = applyBankruptcyStep(factions);
    expect(factions[0]!.bankruptcy.counter).toBe(100);

    // Credits flip non-negative.
    factions = factions.map((f) => ({ ...f, credits: 0 }));
    factions = applyBankruptcyStep(factions);
    expect(factions[0]!.bankruptcy.counter).toBe(0);
    expect(factions[0]!.bankruptcy.status).toBe('solvent');

    // Credits dip again — counter restarts from 1, NOT from 100.
    factions = factions.map((f) => ({ ...f, credits: -1 }));
    factions = applyBankruptcyStep(factions);
    expect(factions[0]!.bankruptcy.counter).toBe(1);
  });

  test('credits at 0 is NOT below zero — counter stays at 0 in solvent', () => {
    // Onset predicate is `credits < 0`, strict. credits=0 does NOT advance.
    let factions: readonly Faction[] = [faction('player', 0)];
    for (let i = 0; i < 50; i++) factions = applyBankruptcyStep(factions);
    expect(factions[0]!.bankruptcy.counter).toBe(0);
    expect(factions[0]!.bankruptcy.status).toBe('solvent');
  });
});

// -----------------------------------------------------------------------------
// Recovery (Bankrupt → Solvent) + hysteresis
// -----------------------------------------------------------------------------

describe('applyBankruptcyStep — bankrupt → solvent recovery (hysteresis)', () => {
  test('counter increments on each tick while credits >= recoverThreshold', () => {
    let factions: readonly Faction[] = [
      faction('player', bankruptcyRecoverThreshold, 'bankrupt', 0),
    ];
    for (let i = 1; i <= 5; i++) {
      factions = applyBankruptcyStep(factions);
      expect(factions[0]!.bankruptcy.counter).toBe(i);
      expect(factions[0]!.bankruptcy.status).toBe('bankrupt');
    }
  });

  test('transitions to solvent exactly when counter reaches recovery threshold', () => {
    // Recovery threshold = 20 s * 30 Hz = 600 ticks.
    let factions: readonly Faction[] = [
      faction('player', bankruptcyRecoverThreshold, 'bankrupt', 0),
    ];
    for (let i = 0; i < RECOVERY_TICKS - 1; i++) {
      factions = applyBankruptcyStep(factions);
    }
    expect(factions[0]!.bankruptcy.status).toBe('bankrupt');
    expect(factions[0]!.bankruptcy.counter).toBe(RECOVERY_TICKS - 1);

    factions = applyBankruptcyStep(factions);
    expect(factions[0]!.bankruptcy.status).toBe('solvent');
    expect(factions[0]!.bankruptcy.counter).toBe(0);
  });

  test('hysteresis: credits at 0 (positive but below threshold) does NOT advance recovery', () => {
    // The whole point of `bankruptcyRecoverThreshold` (default 50) is to
    // require a positive credits buffer for recovery. A faction sitting at
    // credits=0 is still bankrupt and the counter should pin at 0.
    let factions: readonly Faction[] = [faction('player', 0, 'bankrupt', 0)];
    for (let i = 0; i < RECOVERY_TICKS + 100; i++) {
      factions = applyBankruptcyStep(factions);
    }
    expect(factions[0]!.bankruptcy.status).toBe('bankrupt');
    expect(factions[0]!.bankruptcy.counter).toBe(0);
  });

  test('hysteresis: credits at threshold - 1 does NOT advance recovery', () => {
    // Strict `>=` predicate: 49 credits is below 50, so the streak does
    // not start.
    let factions: readonly Faction[] = [
      faction('player', bankruptcyRecoverThreshold - 1, 'bankrupt', 0),
    ];
    for (let i = 0; i < 100; i++) factions = applyBankruptcyStep(factions);
    expect(factions[0]!.bankruptcy.counter).toBe(0);
  });

  test('counter resets to 0 if credits drop below threshold before recovery completes', () => {
    let factions: readonly Faction[] = [
      faction('player', bankruptcyRecoverThreshold, 'bankrupt', 0),
    ];
    for (let i = 0; i < 200; i++) factions = applyBankruptcyStep(factions);
    expect(factions[0]!.bankruptcy.counter).toBe(200);

    // Credits dip below threshold — counter resets.
    factions = factions.map((f) => ({ ...f, credits: bankruptcyRecoverThreshold - 1 }));
    factions = applyBankruptcyStep(factions);
    expect(factions[0]!.bankruptcy.counter).toBe(0);
    expect(factions[0]!.bankruptcy.status).toBe('bankrupt');
  });
});

// -----------------------------------------------------------------------------
// Flicker (hysteresis prevents thrash)
// -----------------------------------------------------------------------------

describe('applyBankruptcyStep — flicker / hysteresis stability', () => {
  test('credits oscillating between -1 and +1 does NOT thrash status (Solvent)', () => {
    // The conquest-loop motivating case: a faction hovering near zero
    // would otherwise have its `bankruptcy.status` flip every economy
    // fire, which (per economy.md) is exactly when randomized combat
    // performance is the last thing the player needs. The Solvent →
    // Bankrupt transition requires `credits < 0` for ONSET_TICKS
    // *consecutive* ticks; intermittent positive ticks reset the counter
    // long before threshold.
    let factions: readonly Faction[] = [faction('player', -1)];
    for (let i = 0; i < ONSET_TICKS * 3; i++) {
      // Alternate -1 / +1 each tick. The counter never accumulates more
      // than 1 before being reset.
      const credits = i % 2 === 0 ? -1 : 1;
      factions = factions.map((f) => ({ ...f, credits }));
      factions = applyBankruptcyStep(factions);
    }
    expect(factions[0]!.bankruptcy.status).toBe('solvent');
    // Counter is 0 (last sample was credits=+1, which resets) or 1
    // depending on parity — pin to "did NOT transition".
    expect(factions[0]!.bankruptcy.counter).toBeLessThan(ONSET_TICKS);
  });

  test('bankrupt faction with credits oscillating around threshold does NOT recover', () => {
    // A bankrupt faction whose credits oscillate between 49 and 50 does
    // NOT accumulate a recovery streak: every other tick the predicate
    // breaks and the counter resets.
    let factions: readonly Faction[] = [
      faction('player', bankruptcyRecoverThreshold, 'bankrupt', 0),
    ];
    for (let i = 0; i < RECOVERY_TICKS * 3; i++) {
      const credits = i % 2 === 0 ? bankruptcyRecoverThreshold : bankruptcyRecoverThreshold - 1;
      factions = factions.map((f) => ({ ...f, credits }));
      factions = applyBankruptcyStep(factions);
    }
    expect(factions[0]!.bankruptcy.status).toBe('bankrupt');
    expect(factions[0]!.bankruptcy.counter).toBeLessThan(RECOVERY_TICKS);
  });
});

// -----------------------------------------------------------------------------
// Reference equality / no-op
// -----------------------------------------------------------------------------

describe('applyBankruptcyStep — reference equality', () => {
  test('returns the input array reference when no faction state changes', () => {
    // All factions solvent + credits >= 0 + counter at 0 → no-op.
    const factions = [faction('alpha', 100), faction('beta', 0), faction('zeta', 50)];
    const result = applyBankruptcyStep(factions);
    expect(result).toBe(factions);
  });

  test('returns a new array when at least one faction state changes', () => {
    const factions = [faction('alpha', -1), faction('beta', 100)];
    const result = applyBankruptcyStep(factions);
    expect(result).not.toBe(factions);
    expect(result.find((f) => f.id === 'alpha')!.bankruptcy.counter).toBe(1);
    // Unchanged faction is the same reference object so the canonical
    // serializer can fast-path id-equal records.
    expect(result.find((f) => f.id === 'beta')).toBe(factions.find((f) => f.id === 'beta'));
  });
});

// -----------------------------------------------------------------------------
// Determinism — sorted iteration regression
// -----------------------------------------------------------------------------

describe('applyBankruptcyStep — determinism', () => {
  test('output is sorted by faction.id ascending regardless of input order', () => {
    const a = faction('zeta', -1);
    const b = faction('alpha', -1);
    const c = faction('mu', -1);
    const shuffled = applyBankruptcyStep([a, b, c]);
    const sorted = applyBankruptcyStep([b, c, a]);
    expect(shuffled.map((f) => f.id)).toEqual(['alpha', 'mu', 'zeta']);
    expect(sorted.map((f) => f.id)).toEqual(['alpha', 'mu', 'zeta']);
    expect(JSON.stringify(shuffled)).toBe(JSON.stringify(sorted));
  });

  test('does not mutate the input', () => {
    const factions = [faction('player', -1)];
    const before = JSON.stringify(factions);
    applyBankruptcyStep(factions);
    expect(JSON.stringify(factions)).toBe(before);
  });
});

// -----------------------------------------------------------------------------
// Faction.bankruptcy is part of the canonical state (state-hash visible)
// -----------------------------------------------------------------------------

describe('Faction.bankruptcy — canonical state visibility', () => {
  test('JSON-serialized form changes when bankruptcy.counter advances', () => {
    // A canonical state hash that walks `Faction` fields will see
    // `bankruptcy.{ status, counter }` on each pass. Stringifying is the
    // simplest equivalent: if the counter advance is reflected in the
    // serialized form, any reasonable canonicalizer (JSON, FNV walking
    // sorted fields, etc.) will hash a different value tick-over-tick.
    let factions: readonly Faction[] = [faction('player', -1)];
    const before = JSON.stringify(factions);
    factions = applyBankruptcyStep(factions);
    const after = JSON.stringify(factions);
    expect(after).not.toBe(before);
    // Sanity — the field that changed is the bankruptcy counter, not
    // some other accidental write.
    expect(JSON.parse(after)[0].bankruptcy.counter).toBe(1);
  });

  test('JSON-serialized form changes on the bankruptcy status transition', () => {
    let factions: readonly Faction[] = [faction('player', -1, 'solvent', ONSET_TICKS - 1)];
    const before = JSON.stringify(factions);
    factions = applyBankruptcyStep(factions);
    const after = JSON.stringify(factions);
    expect(after).not.toBe(before);
    const parsed = JSON.parse(after)[0];
    expect(parsed.bankruptcy.status).toBe('bankrupt');
    expect(parsed.bankruptcy.counter).toBe(0);
  });
});

// -----------------------------------------------------------------------------
// End-to-end via galaxyTick — onset + recovery through the real reducer
// -----------------------------------------------------------------------------

describe('galaxyTick — bankruptcy onset + recovery integration', () => {
  test('faction bleeding maintenance enters bankrupt 10 s after credits cross zero', () => {
    // 1-system / 10-frigate setup. Net per second = income - 10*maint
    // (negative). Starting credits chosen so the first economy fire (tick
    // 30) pushes credits to exactly -5 (a deliberate small negative buffer
    // so the bankruptcy counter starts climbing). From there it advances
    // every tick while credits stays < 0.
    const NUM_FRIGATES = 10;
    const netPerSec = incomePerSystemPerSecond - NUM_FRIGATES * frigateMaintenancePerSecond;
    // startingCredits + netPerSec === -5 ⟹ startingCredits = -5 - netPerSec.
    // With netPerSec negative, this is a positive small buffer.
    const startingCredits = -5 - netPerSec;
    const player = faction('player', startingCredits);
    const planets = [ownedPlanet('planet-A', 'player')];
    const ships = shipsN('frig', NUM_FRIGATES, 'frigate');
    const fleet = dockedFleet('fleet-A', 'player', ships);

    let state = makeGalaxy({ factions: [player], planets, fleets: [fleet] });

    // Tick 1..30: economy fires at 30 → credits land at exactly -5;
    // bankruptcy counter starts at 1.
    for (let t = 0; t < 30; t++) state = galaxyTick(state).next;
    expect(findFaction(state, 'player').credits).toBe(-5);
    expect(findFaction(state, 'player').bankruptcy.counter).toBe(1);
    expect(findFaction(state, 'player').bankruptcy.status).toBe('solvent');

    // Now drive to the ONSET_TICKS threshold — counter should reach
    // ONSET_TICKS at tick 30+ONSET_TICKS, triggering the flip.
    for (let t = 0; t < ONSET_TICKS - 1; t++) state = galaxyTick(state).next;
    // After ONSET_TICKS-1 more ticks, total elapsed since dipping was
    // ONSET_TICKS ticks, so counter just hit threshold and flipped.
    expect(findFaction(state, 'player').bankruptcy.status).toBe('bankrupt');
    expect(findFaction(state, 'player').bankruptcy.counter).toBe(0);
  });

  test('rescued bankrupt faction recovers to solvent 20 s after credits cross threshold', () => {
    // Build a player that's already bankrupt with counter=0. Drive credits
    // to >= 50 (default threshold) and run RECOVERY_TICKS ticks. The
    // bankruptcy step runs every tick (not 1 Hz), so the counter
    // accumulates at 1 per tick directly.
    const player: Faction = {
      ...faction('player', bankruptcyRecoverThreshold, 'bankrupt', 0),
    };
    // Empty galaxy so income/maintenance leaves credits exactly at 50.
    const state0 = makeGalaxy({
      factions: [player],
      // No owned planets → no income; no fleets → no maintenance. credits
      // stays at 50 forever.
      planets: [],
      fleets: [],
    });

    let state = state0;
    // The bankruptcy phase runs every tick, so RECOVERY_TICKS ticks are
    // sufficient to reach threshold.
    for (let t = 0; t < RECOVERY_TICKS - 1; t++) state = galaxyTick(state).next;
    // One tick before threshold, still bankrupt with counter just below.
    expect(findFaction(state, 'player').bankruptcy.status).toBe('bankrupt');
    expect(findFaction(state, 'player').bankruptcy.counter).toBe(RECOVERY_TICKS - 1);

    state = galaxyTick(state).next;
    // Threshold reached → flip to solvent, counter resets to 0.
    expect(findFaction(state, 'player').bankruptcy.status).toBe('solvent');
    expect(findFaction(state, 'player').bankruptcy.counter).toBe(0);
  });

  test('one-system / 20-frigate flicker scenario does not thrash bankruptcy status', () => {
    // 1-system / 20-frigate setup with steeply negative net (income -
    // 20*frigate-maintenance). Starting credits 0. Each economy fire drops
    // credits by `|netPerSec|`. The bankruptcy counter advances every TICK
    // (not just on economy fires), so once credits go negative and stay
    // negative for ONSET_TICKS ticks the faction transitions. This is the
    // "no flicker" case — the predicate stays true across every
    // intermediate tick because credits don't bounce back to >=0 between
    // economy fires (income is a 1 Hz pulse, maintenance comes out at the
    // same time, neither modifies credits between fires).
    const NUM_FRIGATES = 20;
    const netPerSec = incomePerSystemPerSecond - NUM_FRIGATES * frigateMaintenancePerSecond;
    expect(netPerSec).toBeLessThan(0); // sanity: scenario must net negative
    const player = faction('player', 0);
    const planets = [ownedPlanet('planet-A', 'player')];
    const ships = shipsN('frig', NUM_FRIGATES, 'frigate');
    const fleet = dockedFleet('fleet-A', 'player', ships);

    let state = makeGalaxy({ factions: [player], planets, fleets: [fleet] });
    // Tick 1..30: credits 0 → netPerSec; counter starts climbing.
    for (let t = 0; t < 30; t++) state = galaxyTick(state).next;
    expect(findFaction(state, 'player').credits).toBe(netPerSec);

    // Run to onset threshold. This case verifies that the *combination* of
    // 1 Hz economy + every-tick bankruptcy step delivers a smooth, non-
    // thrashing transition. Counter at tick 30 was 1; we need ONSET_TICKS-1
    // more ticks to flip.
    for (let t = 0; t < ONSET_TICKS - 1; t++) state = galaxyTick(state).next;
    expect(findFaction(state, 'player').bankruptcy.status).toBe('bankrupt');
  });
});
