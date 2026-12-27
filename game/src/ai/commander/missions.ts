// Commander AI mission generation — turns the intel picture into a
// priority-ordered list of objectives with EXACT force requirements, so
// tasking can mass enough power to win before committing anything. Routing
// each fleet greedily on its own would dribble single fleets into defended
// systems and lose them piecemeal.
//
// Mission kinds, by priority:
//   0 DEFEND     — an own planet is actively being decaptured (we have no
//                  presence there, or the enemy outguns it).
//   1 REINFORCE  — an encounter we are party to where the local balance is
//                  against us, or an own planet with hostile transits
//                  inbound that outweigh the standing defense.
//   2 TAKE       — claim a neutral world. Paced by the occupation-
//                  resistance budget: the sim divides pacification speed
//                  by the number of simultaneously-resisting worlds, so
//                  grabbing everything at once drowns the economy in
//                  unrest drain. Only frontier worlds (within expandHops
//                  of our territory) are considered.
//   3 ASSAULT    — take an enemy world. Gated on army dominance (or on
//                  the map running out of neutrals), and each target
//                  carries the combat power required to actually win the
//                  defense battle with margin.
//
// Force requirements:
//   requiredCombat  — combat-ladder power (1/6/24) that must be AT the
//                     target to win the fight, margins included.
//   requiredCapture — capture-ladder power (1/4/12) that must sit on the
//                     planet to clear its defense floor (exact inversion
//                     of the sim's `safeSqrt(power) > floor` gate).
//
// Determinism: integer math, id-sorted iteration, no RNG, no wall-clock.

import { capturePowerClamp, defenseFloorFor, incomeForPlanet } from '@core/balance';
import { safeSqrt } from '@core/safeSqrt';
import type { Planet } from '@core/types';

import type { CommanderConfig } from './config';
import { enemyCounterattackCombat, enemyDefensiveCombat, presenceOf, type Intel } from './intel';

export type MissionKind = 'defend' | 'reinforce' | 'take' | 'assault';

export type Mission = {
  readonly kind: MissionKind;
  readonly targetSystemId: string;
  // Lower = more urgent. Ties broken by value desc, then systemId asc.
  readonly priority: number;
  readonly value: number;
  readonly requiredCombat: number;
  readonly requiredCapture: number;
};

// ── Force math ──────────────────────────────────────────────────────────────

/**
 * Smallest capture power whose `safeSqrt` clears `floor` — the exact
 * inversion of the capture reducer's accrual gate. The sim clamps power at
 * `capturePowerClamp` (25) before the sqrt, and `maxDefenseFloor` is 4
 * (`safeSqrt(25) = 5 > 4`), so every authored floor is reachable.
 */
export function minCapturePowerToClear(floor: number): number {
  for (let p = 1; p <= capturePowerClamp; p++) {
    if (safeSqrt(p) > floor) return p;
  }
  return Infinity;
}

// Capture SPEED scales with power: rate = (safeSqrt(power) − floor)/900 per
// tick, so the bare floor-clearing minimum crawls (effective ~0.4 ⇒ ~2,200
// ticks per world — a fleet camped for a sim-minute per planet). Missions
// instead request enough power for effective ≥ 2 (≤ 450 ticks per capture),
// falling back to the sim's power clamp when the floor is too high for that
// target to exist.
const CAPTURE_EFFECTIVE_TARGET = 2;

export function captureRequirementFor(floor: number): number {
  for (let p = 1; p <= capturePowerClamp; p++) {
    if (safeSqrt(p) >= floor + CAPTURE_EFFECTIVE_TARGET) return p;
  }
  // No power reaches the speed target under the clamp — bring the clamp
  // (the fastest the sim allows) as long as the floor is clearable at all.
  return Number.isFinite(minCapturePowerToClear(floor)) ? capturePowerClamp : Infinity;
}

function withMargin(power: number, num: number, den: number): number {
  return Math.floor((power * num) / den);
}

// ── Target valuation ────────────────────────────────────────────────────────

// Integer "worth fighting for" score for a capturable planet. Income is the
// dominant term (income IS the win condition's engine); production modifiers
// add strategic value; distance from our territory subtracts so we grow
// contiguous and defensible.
function targetValue(planet: Planet, hopsFromOwnTerritory: number): number {
  let value = incomeForPlanet(planet) * 4;
  for (const mod of planet.modifiers ?? []) {
    if (mod === 'shipyard' || mod === 'foundry') value += 24;
    if (mod === 'sensor-array') value += 4;
    // trade-hub is already inside incomeForPlanet; fortress is priced via
    // the capture requirement, not the value.
  }
  value -= hopsFromOwnTerritory * 8;
  return value;
}

// Hop distance from each system to the NEAREST own planet, bounded by `cap`.
// One multi-source BFS instead of per-target scans.
export function distanceFromOwnTerritory(intel: Intel, cap: number): ReadonlyMap<string, number> {
  const dist = new Map<string, number>();
  let frontier: string[] = [];
  for (const planet of intel.ownPlanets) {
    dist.set(planet.systemId, 0);
    frontier.push(planet.systemId);
  }
  frontier.sort();
  for (let hop = 1; hop <= cap && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const sys of frontier) {
      for (const nb of intel.adjacency.get(sys) ?? []) {
        if (dist.has(nb)) continue;
        dist.set(nb, hop);
        next.push(nb);
      }
    }
    frontier = next;
  }
  return dist;
}

// ── Mission builders ────────────────────────────────────────────────────────

function defendMissions(intel: Intel, config: CommanderConfig): Mission[] {
  const missions: Mission[] = [];
  for (const planet of intel.ownPlanets) {
    const sys = planet.systemId;
    const p = presenceOf(intel, sys);

    // Active decapture: an enemy is flipping this planet right now. The
    // capture only accrues while they are UNOPPOSED, so any force that can
    // beat the squatters retakes the situation.
    const beingCaptured =
      planet.captureProgress.factionId !== null &&
      planet.captureProgress.factionId !== intel.selfId;

    // Projected threat: hostiles already here or landing within the
    // horizon, outweighing everything we have standing + inbound.
    const threatPower = p.enemyDockedCombat + p.inboundEnemyCombat;
    const ownPower = p.ownDockedCombat + p.garrisonCombat + p.inboundOwnCombat;
    const threatened =
      threatPower > 0 && threatPower * config.threatMarginDen >= ownPower * config.threatMarginNum;

    if (!beingCaptured && !threatened) continue;

    const required = Math.max(
      withMargin(threatPower, config.assaultMarginNum, config.assaultMarginDen),
      // A bare decapture squat can be tiny (one frigate accrues) — always
      // bring at least a cruiser's weight so the response actually wins.
      6,
    );
    missions.push({
      kind: 'defend',
      targetSystemId: sys,
      priority: beingCaptured ? 0 : 1,
      // Urgency scales with what we lose: the planet's full income, plus
      // how far along the enemy already is (progress is 0..1 scaled).
      value: incomeForPlanet(planet) * 4 + Math.floor(planet.captureProgress.progress * 100),
      requiredCombat: required,
      requiredCapture: 0,
    });
  }
  return missions;
}

function reinforceMissions(intel: Intel, config: CommanderConfig): Mission[] {
  const missions: Mission[] = [];
  for (const sys of [...intel.encounterSystems].sort()) {
    const p = presenceOf(intel, sys);
    const planet = intel.planetBySystem.get(sys);
    const ownGarrison = planet?.ownerId === intel.selfId ? p.garrisonCombat : 0;
    const ownLocal = p.ownDockedCombat + ownGarrison;
    if (ownLocal === 0) continue; // not our fight
    const enemyLocal = enemyDefensiveCombat(intel, sys) + p.inboundEnemyCombat;
    if (ownLocal + p.inboundOwnCombat >= withMargin(enemyLocal, 11, 10)) continue;
    missions.push({
      kind: 'reinforce',
      targetSystemId: sys,
      priority: 1,
      value: (planet !== undefined ? incomeForPlanet(planet) * 4 : 0) + ownLocal,
      requiredCombat: withMargin(enemyLocal, config.assaultMarginNum, config.assaultMarginDen),
      requiredCapture: 0,
    });
  }
  return missions;
}

function expansionQuota(intel: Intel, config: CommanderConfig): number {
  // Underwater economy = over-extended (occupation drain ate the income):
  // stop NEW grabs and let pacification recover. In-flight captures are
  // exempt (handled separately — their resistance cost is already sunk).
  if (intel.economy.effectiveIncomePerSec <= 0) return 0;
  // Broke = can't fund the pacification garrison a new conquest needs;
  // grabbing anyway compounds the unrest drain into a long credit hole
  // (every resisting world also slows the others via the rapid-expansion
  // divisor). Wait for the bank.
  if (intel.economy.credits <= 0) return 0;
  // Keep a single affordable expansion open when behind. Freezing every
  // neutral claim because an enemy banks capitals across the map surrenders
  // the income needed to catch up. Tasking still demands local superiority,
  // splits small occupation parties and recalls them for home defense.
  if (intel.ownArmyCombat * config.armyFloorDen < intel.enemyArmyCombat * config.armyFloorNum) {
    return 1;
  }
  const dominant =
    intel.ownArmyCombat * config.armyDominanceDen >=
    intel.enemyArmyCombat * config.armyDominanceNum;
  return dominant ? config.expandParallelDominant : config.expandParallel;
}

// The capture-power request for a target: the SPEED requirement when the
// navy can staff it, degrading to the bare floor-clearing minimum when it
// cannot (a slow capture beats a feasibility-filtered map — a small navy
// must still be offered every target it could eventually flip). Infinity
// when even the minimum exceeds the navy.
function staffableCaptureRequirement(intel: Intel, floor: number): number {
  const fast = captureRequirementFor(floor);
  if (fast <= intel.ownArmyCapture) return fast;
  const min = minCapturePowerToClear(floor);
  return min <= intel.ownArmyCapture ? min : Infinity;
}

function takeMissions(
  intel: Intel,
  config: CommanderConfig,
  territoryDist: ReadonlyMap<string, number>,
): Mission[] {
  const quota = expansionQuota(intel, config);

  const inFlight: Mission[] = [];
  const candidates: Mission[] = [];
  for (const planet of intel.neutralPlanets) {
    const sys = planet.systemId;
    const requiredCapture = staffableCaptureRequirement(intel, defenseFloorFor(planet));
    if (!Number.isFinite(requiredCapture)) continue;
    const p = presenceOf(intel, sys);
    // Someone already there? Bring enough to beat them too.
    const hostile =
      p.enemyDockedCombat + p.inboundEnemyCombat + enemyCounterattackCombat(intel, sys);
    const hops = territoryDist.get(sys);
    const mission: Mission = {
      kind: 'take',
      targetSystemId: sys,
      priority: 2,
      // High defense floors cost real force to staff — price them so an
      // easy floor-0 world outranks a slightly-richer fortress early on.
      value: targetValue(planet, hops ?? config.expandHops) - requiredCapture * 3,
      requiredCombat: withMargin(hostile, config.assaultMarginNum, config.assaultMarginDen),
      requiredCapture,
    };
    // A capture WE already started never drops off the mission list (that
    // would release its fleet mid-capture and orphan the progress — this
    // includes a just-DECAPTURED enemy world deep in hostile space, which
    // is briefly neutral before our claim completes). In-flight captures
    // bypass the frontier-distance filter, the feasibility filter, and the
    // quota — their resistance cost is already sunk.
    if (planet.captureProgress.factionId === intel.selfId) {
      inFlight.push(mission);
      continue;
    }
    if (hops === undefined || hops > config.expandHops) continue;
    if (mission.requiredCombat > intel.ownArmyCombat) continue;
    candidates.push(mission);
  }
  candidates.sort(compareMissions);
  return [...inFlight, ...candidates.slice(0, Math.max(0, quota - inFlight.length))];
}

function assaultMissions(
  intel: Intel,
  config: CommanderConfig,
  territoryDist: ReadonlyMap<string, number>,
): Mission[] {
  if (intel.enemyPlanets.length === 0) return [];
  const dominant =
    intel.ownArmyCombat * config.armyDominanceDen >=
    intel.enemyArmyCombat * config.armyDominanceNum;
  // Attack when we outgun them — or when there is nothing left to expand
  // into (elimination is the only win condition; someone has to push).
  const neutralFrontier = intel.neutralPlanets.some((pl) => {
    const hops = territoryDist.get(pl.systemId);
    return hops !== undefined && hops <= config.expandHops;
  });

  const candidates: Mission[] = [];
  for (const planet of intel.enemyPlanets) {
    const sys = planet.systemId;
    const hops = territoryDist.get(sys);
    if (hops === undefined) continue; // unreachable inside the BFS cap
    const p = presenceOf(intel, sys);
    const requiredCapture = staffableCaptureRequirement(intel, defenseFloorFor(planet));
    if (!Number.isFinite(requiredCapture)) continue;
    const defense =
      enemyDefensiveCombat(intel, sys) +
      p.inboundEnemyCombat +
      enemyCounterattackCombat(intel, sys);
    // A remote enemy doomstack should not protect an undefended frontier
    // by its mere existence. Raid exposed income and finish captures already
    // underway; keep the conservative posture for defended fresh targets.
    const committed = planet.captureProgress.factionId === intel.selfId;
    if (!dominant && neutralFrontier && defense > 0 && !committed) continue;
    if (defense === 0 && !committed && expansionQuota(intel, config) === 0) continue;
    candidates.push({
      // An UNDEFENDED enemy world is logistically a take (no fight to
      // mass for) — classifying it so unlocks the take machinery
      // (right-sized splits → parallel conquests) for the endgame sweep
      // of a collapsed opponent.
      kind: defense === 0 ? 'take' : 'assault',
      targetSystemId: sys,
      priority: 3,
      value: targetValue(planet, hops) - requiredCapture * 3,
      requiredCombat:
        defense === 0
          ? 0
          : Math.max(withMargin(defense, config.assaultMarginNum, config.assaultMarginDen), 6),
      requiredCapture,
    });
  }
  candidates.sort(compareMissions);
  return candidates.slice(0, config.maxOffensiveMissions);
}

export function compareMissions(a: Mission, b: Mission): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.value !== b.value) return b.value - a.value;
  return a.targetSystemId < b.targetSystemId ? -1 : a.targetSystemId > b.targetSystemId ? 1 : 0;
}

// ── Entry ───────────────────────────────────────────────────────────────────

/**
 * Build the priority-ordered mission list. At most one mission per target
 * system (the most urgent wins), so tasking never double-books a front.
 */
export function buildMissions(intel: Intel, config: CommanderConfig): Mission[] {
  const territoryDist = distanceFromOwnTerritory(intel, config.expandHops + config.gatherHops);
  const all = [
    ...defendMissions(intel, config),
    ...reinforceMissions(intel, config),
    ...takeMissions(intel, config, territoryDist),
    ...assaultMissions(intel, config, territoryDist),
  ];
  all.sort(compareMissions);
  const seen = new Set<string>();
  const deduped: Mission[] = [];
  for (const m of all) {
    if (seen.has(m.targetSystemId)) continue;
    seen.add(m.targetSystemId);
    deduped.push(m);
  }
  return deduped;
}
