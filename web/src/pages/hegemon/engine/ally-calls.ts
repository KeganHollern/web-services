import { COUNTRY_GEOM_BY_ID } from "../data/scenario-2024";
import {
  areAtFullWar,
  computeCeasefireMilitaryPower,
  getNationInfamy,
  isFormalAlly,
  sumUnitPower,
} from "./conflict";
import { clamp, haversineKm } from "./geo";
import type { AIDoctrineArchetype, BilateralEdge, GameState, NationId, NationState } from "./types";

/** What an ally looks at when asked to join a war. The same for every ally. */
interface WarSituation {
  readonly caller: NationState;
  readonly enemy: NationState;
  /** Everyone already fighting the enemy, the caller included. */
  readonly ownSide: readonly NationState[];
  /** The enemy and those of its allies who fight the caller. */
  readonly enemySide: readonly NationState[];
  readonly ownPower: number;
  readonly enemyPower: number;
  /** Who declared this war, if that is known. */
  readonly startedBy?: NationId;
  readonly isOnCallerSoil: boolean;
  readonly callerInfamy: number;
}

export interface CallAnswer {
  readonly joins: boolean;
  readonly score: number;
  /** What speaks against joining most, when the answer is no. */
  readonly reason?: string;
}

/** Tells whether an ally would join the caller's war against an enemy. */
export type CallJudge = (ally: NationState, enemy: NationState, toCaller: BilateralEdge, toEnemy: BilateralEdge) => CallAnswer;

/** How long a new alliance needs before it counts as much as an old one. */
const ALLIANCE_SETTLES_DAYS = 180;

const APPETITE_FOR_WAR: Readonly<Record<AIDoctrineArchetype, number>> = {
  HEGEMON_EXPEDITIONARY: 8,
  OPPORTUNIST_REGIONAL: 4,
  ASYMMETRIC_DENIAL: 0,
  FORTRESS_DETERRENCE: -6,
  ECONOMIC_TECHNOCRAT: -12,
};

/**
 * Prepares to ask any number of allies into `callerId`'s wars as they stand now. Make a new one once a war or an alliance
 * has changed.
 */
export function createCallJudge(state: GameState, callerId: NationId): CallJudge {
  const caller = state.nations[callerId];
  const living = Object.values(state.nations).filter((nation) => nation.alive);
  const unitPower = sumUnitPower(state);
  const wars = new Map<NationId, WarSituation>();
  const warCounts = new Map<NationId, number>();
  const powerOf = (nation: NationState) => computeCeasefireMilitaryPower(state, nation.id, undefined, unitPower);

  const describeWar = (enemy: NationState): WarSituation => {
    const ownSide = living.filter((nation) => nation === caller || areAtFullWar(state, nation.id, enemy.id));
    const enemySide = living.filter(
      (nation) =>
        nation === enemy || (areAtFullWar(state, nation.id, callerId) && isFormalAlly(state, nation.id, enemy.id)),
    );
    const add = (side: readonly NationState[]) => side.reduce((sum, nation) => sum + powerOf(nation), 0);
    return {
      caller,
      enemy,
      ownSide,
      enemySide,
      ownPower: add(ownSide),
      enemyPower: add(enemySide),
      startedBy: caller.relations[enemy.id]?.warStartedBy,
      isOnCallerSoil: Boolean(enemy.occupations[callerId]),
      callerInfamy: getNationInfamy(caller, state.day),
    };
  };

  return (ally, enemy, toCaller, toEnemy) => {
    let war = wars.get(enemy.id);
    if (!war) {
      war = describeWar(enemy);
      wars.set(enemy.id, war);
    }
    let warCount = warCounts.get(ally.id);
    if (warCount === undefined) {
      warCount = living.filter((other) => areAtFullWar(state, ally.id, other.id)).length;
      warCounts.set(ally.id, warCount);
    }
    return weighCall(state, war, ally, toCaller, toEnemy, powerOf(ally), warCount);
  };
}

/**
 * An ally weighs how much it cares for the caller and fears the enemy against who started the war, who is in it, and
 * what state it is in itself.
 */
function weighCall(
  state: GameState,
  war: WarSituation,
  ally: NationState,
  toCaller: BilateralEdge,
  toEnemy: BilateralEdge,
  allyPower: number,
  warCount: number,
): CallAnswer {
  const { caller, enemy } = war;
  const reasons: [value: number, against: string][] = [];
  const weigh = (value: number, against: string) => reasons.push([value, against]);

  const isAttack = war.startedBy === caller.id;
  weigh(toCaller.relation * 0.4, "Low trust");
  weigh((ally.credibility - 0.8) * 25, "Unreliable");
  const isOldAlliance = toCaller.alliedSinceDay === undefined;
  const newness = isOldAlliance ? 0 : 1 - clamp((state.day - toCaller.alliedSinceDay!) / ALLIANCE_SETTLES_DAYS, 0, 1);
  weigh(-42 * newness, "New alliance");
  if (isOldAlliance) weigh(12, "");

  // Whoever signed up with the war in sight feels less bound to defend the caller
  if (isAttack) weigh(-33, "You started it");
  else if (war.startedBy) weigh(22 * (1 - newness), "");
  if (war.isOnCallerSoil) weigh(5, "");
  weigh(-Math.min(25, war.callerInfamy * 0.5), `Your infamy (${war.callerInfamy})`);

  weigh(-toEnemy.relation * 0.1, "Friends with them");
  weigh(Math.min(15, toEnemy.threat * 0.15), "");

  // Being strong enough is no reason to go to war, but being too weak is one to stay out
  const odds = Math.log2(war.enemyPower / (war.ownPower + allyPower));
  weigh(clamp(-14 * odds, -34, 0), "Enemy too strong");
  if (war.enemySide.some((nation) => nation.nuclearWarheads > 0)) {
    const isCovered = war.ownSide.some((nation) => nation.nuclearWarheads > 0);
    const fear = ally.nuclearWarheads > 0 ? 16 : isCovered ? 22 : 28;
    weigh(-fear * (isAttack ? 1.5 : 1), "Nuclear enemy");
  }

  const isFellowFighter = (nation: NationState) => nation !== caller && isFormalAlly(state, ally.id, nation.id);
  weigh(Math.min(isAttack ? 2 : 6, war.ownSide.filter(isFellowFighter).length * 2), "");
  weigh(-Math.min(24, war.enemySide.filter(isFellowFighter).length * 12), "Allies on both sides");

  if (!isNextTo(ally.id, enemy.id) && !isNextTo(ally.id, caller.id)) {
    const farness = clamp((getDistanceKm(ally.id, enemy.id) - 1000) / 250, 0, 16);
    weigh(ally.isMajor ? -farness / 2 : -farness, "Too far away");
  }

  weigh(-Math.min(32, warCount * 12), "Already at war");
  weigh(-ally.warExhaustion * 0.35, "Tired of war");
  weigh(-Math.max(0, 50 - ally.stability) * 0.5, "Unrest at home");
  weigh(APPETITE_FOR_WAR[ally.aiArchetype], "Avoids wars");

  const score = reasons.reduce((sum, [value]) => sum + value, 0);
  if (score >= 0) return { joins: true, score };
  const [, reason] = reasons.reduce((worst, entry) => (entry[0] < worst[0] ? entry : worst));
  return { joins: false, score, reason };
}

function isNextTo(a: NationId, b: NationId): boolean {
  return COUNTRY_GEOM_BY_ID[a]?.neighbors.includes(b) ?? false;
}

function getDistanceKm(a: NationId, b: NationId): number {
  const [from, to] = [COUNTRY_GEOM_BY_ID[a], COUNTRY_GEOM_BY_ID[b]];
  if (!from || !to) return 0;
  return haversineKm(
    { lon: from.labelPos[0], lat: from.labelPos[1] },
    { lon: to.labelPos[0], lat: to.labelPos[1] },
  );
}
