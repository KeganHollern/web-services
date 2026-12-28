import { clamp } from "./geo";
import type { UnitState } from "./types";

/** Full trenches: about ten days of holding a line in contact with the enemy. */
export const MAX_ENTRENCHMENT = 0.5;
/** A garrison far from any enemy only prepares positions. */
const GARRISON_ENTRENCHMENT = 0.2;
const DIG_IN_PER_TICK = 0.006;
/** Units ordered to attack climb out of their trenches this fast. */
const CLIMB_OUT_PER_TICK = 0.02;
/** Attack strength given up by a unit that fights from full trenches instead of assaulting. */
const TRENCH_ATTACK_COST = 0.4;
/** Share of losses and lost ground that full trenches prevent. */
const TRENCH_COVER = 0.8;
/** An assault is planned: engineers and smoke spare some losses, and it hits harder than fire from a trench. */
const ASSAULT_COVER = 0.3;
const ASSAULT_BONUS = 0.25;
/** Share of the trench cover that an assault breaks through. */
const ASSAULT_BREACH = 0.3;
/** How much a unit's fire thins out with each enemy after the first that it has to fight. */
const EXTRA_FOE_COST = 0.6;
/** Share of drone, bomb and missile damage that full trenches prevent. */
const TRENCH_SHELTER = 0.6;
/** A broken unit that is running away is hard to finish off. */
const RETREAT_EXPOSURE = 0.5;
/** How much more firmly a fully dug-in unit holds the land around it. */
const TRENCH_GROUND_HOLD = 1;

/** For a ground unit that is standing still. */
export function digIn(unit: UnitState, dtScale: number): void {
  // An attack is over once the unit has arrived and nobody is left to fight
  if (unit.posture === "ATTACK" && !unit.engagedWithId) unit.posture = "HOLD";
  if (unit.posture === "ATTACK") {
    unit.entrenchment = Math.max(0, unit.entrenchment - CLIMB_OUT_PER_TICK * dtScale);
    return;
  }
  const limit = unit.engagedWithId || unit.posture === "FRONTLINE" ? MAX_ENTRENCHMENT : GARRISON_ENTRENCHMENT;
  if (unit.entrenchment >= limit) return;
  unit.entrenchment = Math.min(limit, unit.entrenchment + DIG_IN_PER_TICK * dtScale);
}

/** 0 in the open, 1 behind full trenches. */
export function getTrenchLevel(unit: UnitState): number {
  return clamp(unit.entrenchment / MAX_ENTRENCHMENT, 0, 1);
}

/** Scales the losses a unit takes and the ground it gives up: 1 in the open, falling as it digs in. */
export function getExposure(unit: UnitState, foe: UnitState): number {
  const assaultCover = unit.posture === "ATTACK" ? ASSAULT_COVER : 0;
  const breach = foe.posture === "ATTACK" ? 1 - ASSAULT_BREACH : 1;
  const cover = 1 - Math.max(assaultCover, TRENCH_COVER * breach * getTrenchLevel(unit));
  return unit.posture === "RETREAT" ? cover * RETREAT_EXPOSURE : cover;
}

/** Scales the damage a unit takes from drones, bombs and missiles. */
export function getStrikeExposure(unit: UnitState): number {
  return 1 - TRENCH_SHELTER * getTrenchLevel(unit);
}

/** Scales a unit's attack: best when ordered to assault, lower from behind trenches. */
export function getAttackShare(unit: UnitState): number {
  return unit.posture === "ATTACK" ? 1 + ASSAULT_BONUS : 1 - TRENCH_ATTACK_COST * getTrenchLevel(unit);
}

/** Share of its attack a unit can put on each enemy when it fights several at once. */
export function getFireShare(foeCount: number): number {
  return 1 / (1 + EXTRA_FOE_COST * Math.max(0, foeCount - 1));
}

/** Scales a unit's pull on the land around it. */
export function getGroundHold(unit: UnitState): number {
  return 1 + TRENCH_GROUND_HOLD * getTrenchLevel(unit);
}
