// Galaxy capture reducer (docs/galaxy.md, Captures).
//
// Each planet evaluates the factions with at least one ship currently in its system
// (docked fleets + garrison; in-transit fleets do not count) and advances or decays
// `Planet.captureProgress` per the rule table:
//
//   | Situation                                | Effect                               |
//   |------------------------------------------|--------------------------------------|
//   | Exactly one eligible capturer, no others | progress += baseRate * sqrt(power)   |
//   | Owner faction only (Owned state)         | decay toward 0                       |
//   | Two+ factions present                    | pause (contested)                    |
//   | No ships at all                          | decay toward 0                       |
//   | progress >= 1 at end of tick             | state transition (see below)  |
//
// **Fleet-power weighting** (balance.ts §4 `captureWeightFor`): the advance is
// driven by the capturer's *capture power* — the sum of each present ship's
// per-class capture weight (frigate 1, cruiser 4, destroyer 12) — not a raw
// hull count. A destroyer therefore advances a capture, and clears a planet's
// `defenseRating` floor, far faster than a frigate. Power is an integer sum, so
// the `safeSqrt` lookup stays exact (determinism).
//
// "Eligible capturer": in `Owned(X)`, any single non-X faction present; in `Unowned`,
// any single faction present. The advance rate is clamped at `5 * baseRate` (effective
// power of 25) — `safeSqrt` already caps at `capturePowerClamp = 25`, so the clamp is
// implicit.
//
// **Single-slot semantics**: only one capturing faction is tracked at a time. If A is
// mid-capture at progress=0.5 and leaves while B arrives, A's progress decays to 0
// first; B does **not** begin advancing until the next tick after
// `captureProgress.factionId` flips back to null.
//
// **State transitions on `progress >= 1`**:
//   - `Owned(X)` + capturer Y → planet becomes `Unowned` (decapture
//     half-step). `captureProgress` resets to `{ null, 0 }`. If Y still has
//     ships uncontested *next tick*, the claim phase begins from 0.
//   - `Unowned` + capturer Y → planet becomes `Owned(Y)`. `captureProgress`
//     resets to `{ null, 0 }`. Y now defends.
//
// **Phase-boundary invariant**: if decapture completes at the end of tick T, the claim
// phase cannot also complete at tick T — `captureProgress` resets first, so the claim
// phase only begins to accrue from tick T+1. Earliest claim completion is therefore `T
// + ceil(1 / progressPerTick)`. This invariant is structural here: the per-tick advance
// runs once, then the transition resets the timer; any claim accrual happens on a
// subsequent tick's advance.
//
// **Build-queue clear on ownership transition** (economy.md): any `ownerId` change —
// including the `Owned(X) → Unowned` decapture half-step — clears
// `Planet.production.queue` in full. **No refund.** The transition emits a single
// `PlanetCapturedEvent` consumed by audio (audio.md) and any other render-side
// observers.
//
// **Determinism notes**:
//   - Iteration over fleets is `id`-sorted ascending; iteration over planets
//     likewise. Both are defensive re-sorts — the galaxyTick caller already
//     sorts these inputs, but a future direct caller that forgets will not
//     silently break replay.
//   - `events` are appended in id-sorted-planet iteration order, so
//     emission order is bit-identical across peers.
//   - Map reads in the situation switch only use `.size` and `.keys()` over
//     single-key maps (the eligible-capturer branch); never used to drive
//     order-dependent decisions.
//   - Math: `safeSqrt` (lookup table per src/core/safeSqrt.ts) for the
//     curve, plain addition / subtraction for accrual / decay. No
//     transcendentals on the hot path.

import {
  captureAttritionDamagePerTick,
  captureAttritionTickInterval,
  captureBaseRate,
  captureDecayTicks,
  captureWeightFor,
  defenseFloorFor,
} from '@core/balance';
import { safeSqrt } from '@core/safeSqrt';
import type { FactionId, Fleet, Planet, PlanetId, ShipInstance, ShipInstanceId } from '@core/types';

const EMPTY_PRESENCE: ReadonlyMap<FactionId, number> = new Map();

/**
 * Event emitted on any `Planet.ownerId` transition — per audio.md
 * (`planet.captured`, consumed by the capture-complete SFX) and relayed
 * onto `galaxyBus` as `'planet-captured'` by the host. Both half-steps of a
 * Charter → Unowned → Marshalate flip emit one event each: `{ from:
 * 'charter', to: null }`, then `{ from: null, to: 'marshalate' }`.
 */
export type PlanetCapturedEvent = {
  readonly planetId: PlanetId;
  readonly fromOwnerId: FactionId | null;
  readonly toOwnerId: FactionId | null;
};

/**
 * Event emitted on every tick a planet's capture progress *advances*
 * (the eligible-capturer branch in `advanceCaptureForPlanet`). Per
 * audio.md the host fans these onto `audioBus` as `'capture.progress'`; the
 * audio subscriber throttles per-planet to at most one tick chime per 30
 * sim ticks (~1 s @ 30 Hz). The sim's emit cadence is **not** throttled —
 * it fires once per advancing tick per planet so the throttle window can
 * move into `audio/` without a sim-side knob.
 *
 * Emitted on advance only:
 *   - eligible-capturer branch (advance) → emits.
 *   - decay branch (owner alone, no ships, blocked-by-prior-capturer) → no.
 *   - contested / pause branch → no (no progress change).
 *
 * `progress` is the post-advance value (which may be ≥ 1.0 on the same
 * tick `finalizeOwnershipTransition` fires — both events emit; the
 * audio router treats them as independent cues).
 */
export type CaptureProgressEvent = {
  readonly planetId: PlanetId;
  readonly progress: number;
};

/**
 * Emitted when a ship loses HP to capture attrition. Lets the audio / UI
 * layer pulse a small "hit" cue and animate a HP-bar tick on the affected
 * ship. `destroyed` is true when the damage took the ship below 0 HP and
 * the reducer removed it from its fleet or garrison.
 */
export type ShipAttritionEvent = {
  readonly shipId: ShipInstanceId;
  readonly planetId: PlanetId;
  readonly factionId: FactionId;
  readonly destroyed: boolean;
};

export type CaptureStepResult = {
  readonly planets: Planet[];
  // Updated fleet list — capture attrition may have reduced ship HP or
  // removed destroyed ships (and dropped fleets that emptied as a result).
  // Sorted by `id` ascending per the determinism contract.
  readonly fleets: Fleet[];
  readonly events: PlanetCapturedEvent[];
  readonly progressEvents: CaptureProgressEvent[];
  readonly attritionEvents: ShipAttritionEvent[];
};

/**
 * Apply the per-tick capture rule to every planet (advance / decay /
 * pause) and finalize any ownership transition triggered by `progress >= 1`.
 * Returns the updated planet + fleet lists (id-sorted ascending) plus the
 * events that fired this tick. Pure: does not mutate inputs.
 *
 * `tick` drives the round-robin attrition selection — required in
 * production callers (threaded from `galaxyTick`); defaults to 0 for test
 * ergonomics. A single-tick test call effectively pulses one attrition
 * round (tick 0 % interval === 0) per advancing planet, which keeps
 * existing per-tick captureProgress assertions stable because attrition
 * affects ship HP, not progress accrual.
 */
export function applyCaptureStep(
  planets: readonly Planet[],
  fleets: readonly Fleet[],
  tick: number = 0,
): CaptureStepResult {
  const presenceBySystem = buildCapturePowerBySystem(planets, fleets);
  const sortedPlanets = [...planets].sort(compareById);
  const events: PlanetCapturedEvent[] = [];
  const progressEvents: CaptureProgressEvent[] = [];
  const attritionEvents: ShipAttritionEvent[] = [];

  // Track advanced planets (planetId → capturer) so the attrition pass
  // below can find the right ship pool for each.
  const advancedCapturers = new Map<PlanetId, FactionId>();

  const advancedPlanets: Planet[] = sortedPlanets.map((planet) => {
    const presence = presenceBySystem.get(planet.systemId) ?? EMPTY_PRESENCE;
    const advanced = advanceCaptureForPlanet(planet, presence);
    // Detect the advance branch by post > prior progress. Decay never
    // increases progress; the contested branch returns the same planet
    // identity. Sampled before `finalizeOwnershipTransition` resets the
    // counter to 0 on a `progress >= 1` tick.
    if (advanced.captureProgress.progress > planet.captureProgress.progress) {
      progressEvents.push({
        planetId: planet.id,
        progress: advanced.captureProgress.progress,
      });
      const capturer = advanced.captureProgress.factionId;
      if (capturer !== null) advancedCapturers.set(planet.id, capturer);
    }
    return advanced;
  });

  // Apply attrition only on the interval tick — every
  // `captureAttritionTickInterval` ticks during active capture. Walks
  // planets in id-sorted order (advancedPlanets is already sorted), and
  // for each advancing planet picks ONE ship from the capturer's force
  // at that system to take `captureAttritionDamagePerTick` damage. Ship
  // selection is `tick % shipCount` over the id-sorted ship list so the
  // damage rotates deterministically.
  let workingPlanets: Planet[] = advancedPlanets;
  let workingFleets: readonly Fleet[] = fleets;
  if (advancedCapturers.size > 0 && tick % captureAttritionTickInterval === 0) {
    for (const planet of advancedPlanets) {
      const capturer = advancedCapturers.get(planet.id);
      if (capturer === undefined) continue;
      const result = applyAttritionForPlanet(
        workingPlanets,
        workingFleets,
        planet.id,
        capturer,
        tick,
      );
      if (result === null) continue;
      workingPlanets = result.planets;
      workingFleets = result.fleets;
      attritionEvents.push(result.event);
    }
  }

  // Finalize transitions. The `prior` side of the transition event is the
  // un-advanced planet from `sortedPlanets`, indexed by id (advance + the
  // attrition pass above may have mutated garrison or progress but never
  // change ownerId).
  const priorById = new Map(sortedPlanets.map((p) => [p.id, p]));
  const finalPlanets = workingPlanets.map((p) => {
    const prior = priorById.get(p.id) ?? p;
    return finalizeOwnershipTransition(prior, p, events);
  });

  // Output sorted-by-id per the determinism contract.
  const sortedFinalPlanets = [...finalPlanets].sort(compareById);
  const sortedFinalFleets = [...workingFleets].sort(compareById);

  return {
    planets: sortedFinalPlanets,
    fleets: sortedFinalFleets,
    events,
    progressEvents,
    attritionEvents,
  };
}

/**
 * Apply one attrition pulse for a single capturing planet: pick the round-
 * robin ship from the capturer's force at this system and decrement its HP.
 * Returns `null` if the capturer has no ships present (no-op). Otherwise
 * returns the updated planet + fleet lists and the event to emit.
 *
 * Determinism notes:
 *   - The capturer's ship pool is built by walking fleets in id-sorted
 *     order then garrison in its existing array order (already id-sorted at
 *     enqueue per the determinism contract), and then re-sorting the flat
 *     list by ship id ascending. The flat-list re-sort is the load-bearing
 *     step — the rotation index is `tick % shipCount` over this list.
 *   - HP decrement is integer-only; ship removal preserves remaining-ship
 *     order; fleet removal preserves remaining-fleet order.
 */
function applyAttritionForPlanet(
  planets: readonly Planet[],
  fleets: readonly Fleet[],
  planetId: PlanetId,
  capturer: FactionId,
  tick: number,
): {
  planets: Planet[];
  fleets: Fleet[];
  event: ShipAttritionEvent;
} | null {
  const planet = planets.find((p) => p.id === planetId);
  if (planet === undefined) return null;

  type FleetShipRef = {
    readonly shipId: ShipInstanceId;
    readonly kind: 'fleet';
    readonly fleetId: string;
  };
  type GarrisonShipRef = {
    readonly shipId: ShipInstanceId;
    readonly kind: 'garrison';
  };
  type ShipRef = FleetShipRef | GarrisonShipRef;

  const refs: ShipRef[] = [];
  // Capturer's docked fleets at this system.
  for (const fleet of [...fleets].sort(compareById)) {
    if (fleet.ownerFactionId !== capturer) continue;
    if (fleet.location.kind !== 'docked') continue;
    if (fleet.location.systemId !== planet.systemId) continue;
    for (const ship of fleet.ships) {
      refs.push({ shipId: ship.id, kind: 'fleet', fleetId: fleet.id });
    }
  }
  // Garrison contributes only if planet owner === capturer.
  if (planet.ownerId === capturer) {
    for (const ship of planet.garrison) {
      refs.push({ shipId: ship.id, kind: 'garrison' });
    }
  }

  if (refs.length === 0) return null;

  // Re-sort the flat pool by ship id so the rotation index is stable
  // across container boundaries.
  refs.sort((a, b) => (a.shipId < b.shipId ? -1 : a.shipId > b.shipId ? 1 : 0));

  const index = tick % refs.length;
  const target = refs[index]!;

  let destroyed = false;

  function damaged(ship: ShipInstance): ShipInstance | null {
    const next = ship.hp.current - captureAttritionDamagePerTick;
    if (next <= 0) {
      destroyed = true;
      return null;
    }
    return { ...ship, hp: { ...ship.hp, current: next } };
  }

  let newPlanets: Planet[] = [...planets];
  let newFleets: Fleet[] = [...fleets];

  if (target.kind === 'fleet') {
    newFleets = fleets
      .map((f) => {
        if (f.id !== target.fleetId) return f;
        const ships: ShipInstance[] = [];
        for (const ship of f.ships) {
          if (ship.id !== target.shipId) {
            ships.push(ship);
            continue;
          }
          const after = damaged(ship);
          if (after !== null) ships.push(after);
        }
        return { ...f, ships };
      })
      .filter((f) => f.ships.length > 0);
  } else {
    newPlanets = planets.map((p) => {
      if (p.id !== planet.id) return p;
      const garrison: ShipInstance[] = [];
      for (const ship of p.garrison) {
        if (ship.id !== target.shipId) {
          garrison.push(ship);
          continue;
        }
        const after = damaged(ship);
        if (after !== null) garrison.push(after);
      }
      return { ...p, garrison };
    });
  }

  return {
    planets: newPlanets,
    fleets: newFleets,
    event: {
      shipId: target.shipId,
      planetId: planet.id,
      factionId: capturer,
      destroyed,
    },
  };
}

function advanceCaptureForPlanet(
  planet: Planet,
  powerByFaction: ReadonlyMap<FactionId, number>,
): Planet {
  const cp = planet.captureProgress;
  const ownerId = planet.ownerId;
  const factionsPresent = powerByFaction.size;

  // Two+ factions present → contested → no advance, no decay (the owner plus
  // a non-owner counts as two factions).
  if (factionsPresent >= 2) return planet;

  // Determine the eligible capturer if there is one. In Owned(X) state the
  // owner alone is NOT a capturer (decay branch); in Unowned state the
  // single faction present IS the capturer.
  let eligibleCapturer: FactionId | null = null;
  let power = 0;
  if (factionsPresent === 1) {
    const [singleFaction] = powerByFaction.keys();
    if (singleFaction !== undefined && (ownerId === null || singleFaction !== ownerId)) {
      eligibleCapturer = singleFaction;
      power = powerByFaction.get(singleFaction) ?? 0;
    }
  }

  // Single-slot semantics (galaxy.md): a freshly arriving capturer cannot
  // displace an already-tracked faction's in-flight progress. If a different
  // faction is mid-capture, decay that progress out first; the new capturer
  // accrues from 0 only after factionId resets to null.
  const blockedByPriorCapturer =
    cp.factionId !== null && eligibleCapturer !== null && cp.factionId !== eligibleCapturer;

  if (eligibleCapturer !== null && !blockedByPriorCapturer) {
    // Advance for the eligible capturer. `safeSqrt` clamps capture power at
    // `capturePowerClamp = 25`, so the raw curve is implicitly bounded
    // at `5 * captureBaseRate` by the clamp.
    //
    // Subtract the planet's defense floor before applying the rate. An
    // attacker below the floor cannot accrue at all and instead decays any
    // prior in-flight progress — squatting with too little fleet power
    // shouldn't trickle a capture forward.
    const effective = Math.max(0, safeSqrt(power) - defenseFloorFor(planet));
    if (effective === 0) return decayCaptureProgress(planet);
    const advance = captureBaseRate * effective;
    return {
      ...planet,
      captureProgress: {
        factionId: eligibleCapturer,
        progress: cp.progress + advance,
      },
    };
  }

  // Decay branch: owner alone, no ships, or blocked-by-prior-capturer.
  return decayCaptureProgress(planet);
}

/**
 * Capture situation for a single planet, classified from the ships present.
 * This is a **read-only mirror** of `advanceCaptureForPlanet`'s branch table
 * (above) — it returns *which branch would run* without mutating anything, so
 * the UI (left-HUD Captures section) can label/colour a capture without
 * re-deriving sim logic and drifting from it.
 *
 *   - `'contested'`   — two+ factions present (advance/decay both paused).
 *   - `'below-floor'` — one eligible capturer, but its `safeSqrt(power)`
 *                       does not clear the planet's defense floor, so no
 *                       progress can accrue (it decays instead).
 *   - `'advancing'`   — one eligible capturer above the floor; progress climbs.
 *   - `'decaying'`    — owner alone, no ships, or a capturer blocked by an
 *                       already-tracked prior capturer; progress bleeds to 0.
 *
 * NOTE: this function is **never called by the reducer** (`applyCaptureStep` /
 * `advanceCaptureForPlanet`) — it exists purely for presentation. Keeping it
 * separate guarantees zero behavioural coupling, so the replay-hash canary is
 * unaffected. If the branch rules above change, update this mirror to match.
 */
export type CaptureState = 'advancing' | 'contested' | 'decaying' | 'below-floor';

export function classifyCaptureState(
  planet: Planet,
  powerByFaction: ReadonlyMap<FactionId, number>,
): CaptureState {
  const cp = planet.captureProgress;
  const ownerId = planet.ownerId;
  const factionsPresent = powerByFaction.size;

  if (factionsPresent >= 2) return 'contested';

  if (factionsPresent === 1) {
    const [singleFaction] = powerByFaction.keys();
    if (singleFaction !== undefined && (ownerId === null || singleFaction !== ownerId)) {
      const effective = Math.max(
        0,
        safeSqrt(powerByFaction.get(singleFaction) ?? 0) - defenseFloorFor(planet),
      );
      if (effective === 0) return 'below-floor';
      const blockedByPriorCapturer = cp.factionId !== null && cp.factionId !== singleFaction;
      return blockedByPriorCapturer ? 'decaying' : 'advancing';
    }
  }

  // Owner alone, no ships present, or no eligible capturer.
  return 'decaying';
}

/**
 * Apply the `progress >= 1` state transition for a single planet. Called
 * once per planet per tick, *after* `advanceCaptureForPlanet` has either
 * accrued or decayed `captureProgress`. The `prior` planet is the
 * pre-advance snapshot — `advanced` is its post-advance form. Both share
 * the same `ownerId` (the advance step never writes ownership), so reading
 * `prior.ownerId` and `advanced.ownerId` is interchangeable; using `prior`
 * makes the "from" side of the emitted event explicit.
 *
 * Transition rule (galaxy.md, When a world changes hands):
 *   - `Owned(X)` + capturer Y → `Unowned`. Build queue cleared
 *     (economy.md). Event: `{ from: X, to: null }`.
 *   - `Unowned` + capturer Y → `Owned(Y)`. Build queue cleared. Event:
 *     `{ from: null, to: Y }`.
 *
 * `captureProgress` resets to `{ null, 0 }` — guarantees the phase-boundary
 * invariant (no claim completion on the same tick decapture completes).
 */
function finalizeOwnershipTransition(
  prior: Planet,
  advanced: Planet,
  events: PlanetCapturedEvent[],
): Planet {
  const cp = advanced.captureProgress;
  if (cp.progress < 1) return advanced;
  // Defensive: progress >= 1 is only reachable from the advance branch,
  // which always sets a non-null factionId. If a future producer manages
  // to land progress >= 1 with a null capturer, snap progress back to 1.0
  // and leave ownership alone — surfaces as "stuck at 1.0" rather than a
  // mystery faction takeover.
  if (cp.factionId === null) return advanced;

  const fromOwnerId = prior.ownerId;
  // Owned(X) → Unowned (decapture); Unowned → Owned(Y) (claim).
  const toOwnerId: FactionId | null = fromOwnerId === null ? cp.factionId : null;

  events.push({ planetId: prior.id, fromOwnerId, toOwnerId });

  // Build-queue clear on any ownerId change — including the decapture
  // half-step (economy.md). No refund.
  return {
    ...advanced,
    ownerId: toOwnerId,
    captureProgress: { factionId: null, progress: 0 },
    production: { queue: [] },
  };
}

function decayCaptureProgress(planet: Planet): Planet {
  const cp = planet.captureProgress;

  // Already at zero: leave the planet object identity intact when possible
  // (the canary fixture asserts unchanged ticks produce unchanged hashes).
  if (cp.progress <= 0) {
    if (cp.factionId !== null) {
      return { ...planet, captureProgress: { factionId: null, progress: 0 } };
    }
    return planet;
  }

  // Linear decay: per-tick step is `1 / decayTicks`. A full progress of 1.0
  // therefore decays in exactly `decayTicks` ticks (galaxy.md default: 300
  // ticks ⇒ 10 s @ 30 Hz). Once this tick would bring progress to or below
  // zero, snap to 0 and reset factionId to null.
  const decayStep = 1 / captureDecayTicks;
  if (cp.progress <= decayStep) {
    return { ...planet, captureProgress: { factionId: null, progress: 0 } };
  }
  return {
    ...planet,
    captureProgress: { ...cp, progress: cp.progress - decayStep },
  };
}

// -----------------------------------------------------------------------------
// Capture-power map
// -----------------------------------------------------------------------------

/**
 * Build a `systemId → factionId → capturePower` map covering every system with
 * ≥1 ship present. *Capture power* is the sum of each present ship's per-class
 * capture weight (`captureWeightFor`, balance.ts §4) — a frigate contributes
 * 1, a destroyer 12 — so a faction's entry reflects fleet composition, not a
 * raw hull count. Power includes garrison ships (attributed to the planet's
 * `ownerId`) and docked fleets. In-transit fleets are skipped per galaxy.md.
 * Fleets are walked in `id`-ascending order, planets in `id`-ascending order,
 * for determinism (though integer-sum is order-independent regardless).
 */
export function buildCapturePowerBySystem(
  planets: readonly Planet[],
  fleets: readonly Fleet[],
): Map<string, Map<FactionId, number>> {
  const presence = new Map<string, Map<FactionId, number>>();

  const sortedFleets = [...fleets].sort(compareById);
  for (const fleet of sortedFleets) {
    if (fleet.location.kind !== 'docked') continue;
    if (fleet.ships.length === 0) continue;
    addPower(presence, fleet.location.systemId, fleet.ownerFactionId, capturePowerOf(fleet.ships));
  }

  // Garrison ships count toward the planet owner's presence: a garrison is
  // docked ships, not ground forces. On `Unowned` planets garrison should be
  // empty in well-formed state; defensively skip if ownerId is null.
  const sortedPlanets = [...planets].sort(compareById);
  for (const planet of sortedPlanets) {
    if (planet.ownerId === null) continue;
    if (planet.garrison.length === 0) continue;
    addPower(presence, planet.systemId, planet.ownerId, capturePowerOf(planet.garrison));
  }

  return presence;
}

/**
 * Summed capture power of a ship list — `captureWeightFor` over each hull.
 * Integer-only (weights are integers), so the result is exact and order-
 * independent, keeping the downstream `safeSqrt` lookup deterministic.
 */
function capturePowerOf(ships: readonly ShipInstance[]): number {
  let power = 0;
  for (const ship of ships) power += captureWeightFor(ship.shipClass);
  return power;
}

function addPower(
  presence: Map<string, Map<FactionId, number>>,
  systemId: string,
  factionId: FactionId,
  power: number,
): void {
  let bySystem = presence.get(systemId);
  if (bySystem === undefined) {
    bySystem = new Map();
    presence.set(systemId, bySystem);
  }
  bySystem.set(factionId, (bySystem.get(factionId) ?? 0) + power);
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}
