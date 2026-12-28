import {
  COUNTRY_GEOM_BY_ID,
  isRegionalSupportUnitType,
  MAJOR_POWERS,
  NATO_MEMBERS,
  UNIT_BLUEPRINTS,
} from "../data/scenario-2024";
import {
  areAlliedOrPartner,
  areAtFullWar,
  areHostileOrAtWar,
  areInHostilities,
  canActorLaunchNuclear,
  checkEscalateToTotalWar,
  checkNationDefconEligibility,
  clearHostilitiesBorderBaseline,
  computeCeasefireMilitaryPower,
  computeLiveBilateralBorderChains,
  computeOccupiedTerritoryShare,
  countWarshipsInChokepointAoE,
  evaluateCeasefireAcceptance,
  evaluateDiploProposalAcceptance,
  getNationDefcon,
  getNationDynamicNeighbors,
  getNationInfamy,
  getWorldHighestNuclearDefcon,
  hasNuclearArsenal,
  isFormalAlly,
  isNationInAnyConflict,
  snapshotHostilitiesBorderBaseline,
} from "./conflict";
import {
  ensureOccupationGrid,
  extractSmoothContours,
  getCoreLandHeldRatio,
} from "./frontline";
import { bearingRad, clamp, clampLat, destinationGeo, haversineKm, normalizeLon } from "./geo";
import {
  canLandUnitEnterPoint,
  getCountryAtPoint,
  getOceanBasinAt,
  isNationCoastal,
  isNavigableWaterPoint,
  isPointOnLand,
  snapToNearestOcean,
  snapToNearestPermittedLand,
} from "./nav";
import { nextRandom } from "./prng";
import type {
  ActivePopupEvent,
  BilateralEdge,
  CeasefireTerms,
  CityState,
  DiploStance,
  GameCommand,
  GameState,
  GeoPoint,
  MobilizationTier,
  NationId,
  NationState,
  NewsWireItem,
  OccupationLaw,
  OccupationRecord,
  PendingPeaceDeal,
  ResourceKey,
  UnitDomain,
  UnitState,
  UnitType,
} from "./types";
import {
  addRegionalSupportForUnitType,
  computeUnitTechBonuses,
  getTerritoryControllerAt,
  repatriateStrandedUnits,
} from "./warfare";

const MAX_NEWS_WIRE = 60;
const TICKS_PER_DAY = 8;

export const OCCUPATION_LAW_SPECS: Readonly<
  Record<
    OccupationLaw,
    {
      readonly garrisonMult: number;
      readonly compliancePerDay: number;
      readonly resistanceTargetMod: number;
      readonly resourceYieldMod: number;
      readonly gdpYieldMod: number;
    }
  >
> = {
  LOCAL_AUTONOMY: {
    garrisonMult: 0.4,
    compliancePerDay: 0.09,
    resistanceTargetMod: 10,
    resourceYieldMod: -0.15,
    gdpYieldMod: -0.15,
  },
  MILITARY_GOVERNOR: {
    garrisonMult: 1.0,
    compliancePerDay: 0.05,
    resistanceTargetMod: 0,
    resourceYieldMod: 0,
    gdpYieldMod: 0,
  },
  MARTIAL_LAW: {
    garrisonMult: 1.6,
    compliancePerDay: 0.015,
    resistanceTargetMod: -25,
    resourceYieldMod: 0.05,
    gdpYieldMod: -0.1,
  },
  HARSH_EXTRACTION: {
    garrisonMult: 1.9,
    compliancePerDay: -0.02,
    resistanceTargetMod: 25,
    resourceYieldMod: 0.45,
    gdpYieldMod: 0.3,
  },
};

const DIPLO_PP_COST: Readonly<
  Record<Extract<GameCommand, { type: "DIPLO_ACTION" }>["action"], number>
> = {
  PROPOSE_ALLY: 35,
  PROPOSE_PARTNER: 20,
  NORMALIZE: 15,
  IMPOSE_TARIFF: 15,
  SANCTION_SWIFT: 30,
  ENTER_PROXY_HOSTILITY: 25,
  DEESCALATE_HOSTILITIES: 15,
  DECLARE_WAR: 35,
  CALL_TO_ARMS: 10,
  OFFER_CEASEFIRE: 20,
  SEND_ARMS_T1: 15,
  SEND_ARMS_T2: 25,
  SEND_ARMS_T3: 40,
  SEND_VOLUNTEERS: 15,
  FUND_OPPOSITION: 25,
  FUND_SEPARATISTS: 30,
  SIGN_RESOURCE_PACT: 20,
  ISSUE_ULTIMATUM: 40,
  GUARANTEE_INDEPENDENCE: 25,
  DISRUPT_CHOKEPOINT: 30,
};

function formatSimDate(state: GameState): string {
  const baseMs = state.startDateUtcMs || Date.UTC(2024, 10, 6);
  const ts = state.simTimestampUtcMs || baseMs + state.day * 86_400_000;
  return new Date(ts).toISOString().slice(0, 10);
}

export function pushNewsWire(
  state: GameState,
  severity: NewsWireItem["severity"],
  headline: string,
  actorId?: NationId,
  focusPos?: GeoPoint,
): void {
  const randSuffix = Math.floor(nextRandom(state.rngState) * 0xffffff)
    .toString(36)
    .padStart(4, "0");
  const item: NewsWireItem = {
    id: `nw_${state.tick}_${randSuffix}`,
    day: state.day,
    dateStr: formatSimDate(state),
    severity,
    headline,
    focusPos,
    actorId,
  };
  state.newsWire.unshift(item);
  if (state.newsWire.length > MAX_NEWS_WIRE) {
    state.newsWire.length = MAX_NEWS_WIRE;
  }
}

export function getNationFocusPos(state: GameState, nationId: NationId): GeoPoint {
  let fallbackCity: CityState | undefined;
  for (const city of Object.values(state.cities)) {
    if (city.controllerId === nationId && city.isCapital) return city.pos;
    if (city.countryId === nationId && city.isCapital) fallbackCity = city;
    else if (!fallbackCity && city.controllerId === nationId) fallbackCity = city;
  }
  if (fallbackCity) return fallbackCity.pos;
  const geom = COUNTRY_GEOM_BY_ID[nationId];
  if (geom) return { lon: geom.labelPos[0], lat: geom.labelPos[1] };
  return { lon: 0, lat: 20 };
}

function computeAlignmentBaselineRelation(a?: NationState, b?: NationState): number {
  if (!a || !b) return 0;
  if (a.id === b.id) return 100;
  const dx = Math.abs((a.alignX || 0) - (b.alignX || 0));
  const dy = Math.abs((a.alignY || 0) - (b.alignY || 0));
  const dist = Math.hypot(dx * 0.85, dy * 0.45);
  const blocBonus = a.bloc !== "NON_ALIGNED" && a.bloc === b.bloc ? 12 : 0;
  const regimeBonus = a.regimeType === b.regimeType ? 4 : -2;
  return Math.round(clamp(40 - dist * 0.5 + blocBonus + regimeBonus, -60, 65));
}

export function getEdge(state: GameState, fromId: NationId, toId: NationId): BilateralEdge {
  const existing = state.nations[fromId]?.relations[toId];
  if (existing) return existing;
  return {
    stance: "NEUTRAL",
    relation: computeAlignmentBaselineRelation(state.nations[fromId], state.nations[toId]),
    threat: 0,
    tariffExtra: 0,
    guarantee: false,
    advisorTier: 0,
    fundingOpposition: false,
    fundingSeparatists: false,
    truceUntilTick: 0,
    cooldownUntilTick: 0,
  };
}

export function ensureEdge(state: GameState, fromId: NationId, toId: NationId): BilateralEdge {
  const fromNation = state.nations[fromId];
  if (!fromNation) return getEdge(state, fromId, toId);
  const existing = fromNation.relations[toId];
  if (existing) return existing;
  const created = getEdge(state, fromId, toId);
  fromNation.relations[toId] = created;
  return created;
}

export const PEACE_TRUCE_DAYS = 1460; // 4-year binding interstate truce after peace settlement

export function areAtWar(state: GameState, a: NationId, b: NationId): boolean {
  if (a === b) return false;
  return (
    state.nations[a]?.relations[b]?.stance === "DECLARED_WAR" ||
    state.nations[b]?.relations[a]?.stance === "DECLARED_WAR"
  );
}

export function getTruceRemainingTicks(state: GameState, a: NationId, b: NationId): number {
  if (a === b) return 0;
  const tAB = state.nations[a]?.relations[b]?.truceUntilTick ?? 0;
  const tBA = state.nations[b]?.relations[a]?.truceUntilTick ?? 0;
  return Math.max(0, Math.max(tAB, tBA) - state.tick);
}

export function hasActiveTruce(state: GameState, a: NationId, b: NationId): boolean {
  return getTruceRemainingTicks(state, a, b) > 0;
}

export function areAllied(state: GameState, a: NationId, b: NationId): boolean {
  if (a === b) return false;
  const na = state.nations[a];
  const nb = state.nations[b];
  if (!na || !nb) return false;
  if (na.puppetOf === b || nb.puppetOf === a) return true;
  return na.relations[b]?.stance === "ALLY" || nb.relations[a]?.stance === "ALLY";
}

/**
 * Evaluates whether `actorId` can call allied nation `allyId` into `actorId`'s active war against `enemyId`.
 */
export function checkCallAllyToWar(
  state: GameState,
  actorId: NationId,
  allyId: NationId,
  enemyId: NationId,
): { ok: boolean; reason?: string } {
  if (actorId === allyId || allyId === enemyId || actorId === enemyId) {
    return { ok: false, reason: "Invalid target" };
  }
  const actor = state.nations[actorId];
  const ally = state.nations[allyId];
  const enemy = state.nations[enemyId];
  if (!actor?.alive || !ally?.alive || !enemy?.alive) {
    return { ok: false, reason: "Nation inactive" };
  }
  if (!areAtWar(state, actorId, enemyId)) {
    return { ok: false, reason: "Not at war" };
  }
  if (!areAllied(state, actorId, allyId)) {
    return { ok: false, reason: "Not allied" };
  }
  if (areAtWar(state, allyId, enemyId)) {
    return { ok: false, reason: "Already in war" };
  }
  if (hasActiveTruce(state, allyId, enemyId)) {
    return { ok: false, reason: "Active truce" };
  }
  if (areAllied(state, allyId, enemyId)) {
    return { ok: false, reason: "Allied w/ foe" };
  }
  const isPuppet = ally.puppetOf === actorId;
  if (!isPuppet) {
    if (ally.warExhaustion >= 82 || ally.stability < 18) {
      return { ok: false, reason: "Exhausted" };
    }
    if (getEdge(state, allyId, actorId).relation < 10) {
      return { ok: false, reason: "Low trust" };
    }
  }
  return { ok: true };
}

export function hasActiveAllianceSplitFlag(
  state: GameState,
  aId: NationId,
  bId: NationId,
): boolean {
  const na = state.nations[aId];
  const nb = state.nations[bId];
  const fa = na?.flags[`left_ally_${bId}`];
  if (fa?.value && (fa.expiresOnDay === undefined || state.day < fa.expiresOnDay)) return true;
  const fb = nb?.flags[`left_ally_${aId}`];
  if (fb?.value && (fb.expiresOnDay === undefined || state.day < fb.expiresOnDay)) return true;
  return false;
}

export function checkAllianceEligibility(
  state: GameState,
  actorId: NationId,
  targetId: NationId,
): { ok: boolean; reason?: string } {
  if (actorId === targetId) return { ok: false, reason: "Same nation" };
  const actor = state.nations[actorId];
  const target = state.nations[targetId];
  if (!actor || !target || !actor.alive || !target.alive) {
    return { ok: false, reason: "Nation inactive" };
  }
  if (areAtWar(state, actorId, targetId)) {
    return { ok: false, reason: "At war" };
  }
  if (areAllied(state, actorId, targetId)) {
    return { ok: false, reason: "Already allied" };
  }
  if (hasActiveAllianceSplitFlag(state, actorId, targetId)) {
    return { ok: false, reason: "Recent split" };
  }

  const isPuppet = target.puppetOf === actorId || actor.puppetOf === targetId;
  if (!isPuppet) {
    if (actor.occupations[targetId] || target.occupations[actorId]) {
      return { ok: false, reason: "Occupying territory" };
    }
    for (const city of Object.values(state.cities)) {
      if (
        (city.countryId === targetId && city.controllerId === actorId) ||
        (city.countryId === actorId && city.controllerId === targetId)
      ) {
        return { ok: false, reason: "Occupying territory" };
      }
    }
  }

  const curEdge = getEdge(state, actorId, targetId);
  const targetEdge = getEdge(state, targetId, actorId);

  if (!isPuppet && (curEdge.truceUntilTick > state.tick || targetEdge.truceUntilTick > state.tick)) {
    return { ok: false, reason: "Recent war" };
  }

  if (
    curEdge.stance === "SANCTIONED_EMBARGOED" ||
    targetEdge.stance === "SANCTIONED_EMBARGOED" ||
    curEdge.stance === "PROXY_HOSTILITY" ||
    targetEdge.stance === "PROXY_HOSTILITY"
  ) {
    return { ok: false, reason: "Hostile stance" };
  }

  if (Math.abs(actor.alignX - target.alignX) > 65) {
    let sharedWarEnemy = false;
    for (const otherId of Object.keys(state.nations)) {
      if (otherId === actorId || otherId === targetId || !state.nations[otherId]?.alive) continue;
      if (areHostileOrAtWar(state, actorId, otherId) && areHostileOrAtWar(state, targetId, otherId)) {
        sharedWarEnemy = true;
        break;
      }
    }
    if (!sharedWarEnemy) {
      return { ok: false, reason: "Rival bloc" };
    }
  }

  if (targetEdge.relation < 22) {
    return { ok: false, reason: "Low trust (Send Aid)" };
  }

  return { ok: true };
}

export function isNationAtWar(state: GameState, nationId: NationId): boolean {
  const nation = state.nations[nationId];
  if (!nation) return false;
  for (const [peerId, edge] of Object.entries(nation.relations)) {
    if (peerId !== nationId && edge.stance === "DECLARED_WAR" && state.nations[peerId]?.alive) {
      return true;
    }
  }
  for (const other of Object.values(state.nations)) {
    if (other.id !== nationId && other.alive && other.relations[nationId]?.stance === "DECLARED_WAR") {
      return true;
    }
  }
  return false;
}

export function isDefconLockedAtOne(state: GameState): boolean {
  if (
    state.worldFlags.nuclear_release ||
    state.worldFlags.nuclear_used ||
    state.worldFlags.defcon_locked_1
  ) {
    return true;
  }
  for (const imp of state.impacts) {
    if (imp.kind === "NUCLEAR_HIT") return true;
  }
  for (const strike of Object.values(state.strikes)) {
    if (strike.warhead === "NUCLEAR") return true;
  }
  return false;
}

export function countMajorPowersAtWar(state: GameState): number {
  let count = 0;
  for (const nat of Object.values(state.nations)) {
    if (!nat.alive || (!nat.isMajor && !MAJOR_POWERS.has(nat.id))) continue;
    if (isNationAtWar(state, nat.id)) {
      count += 1;
    }
  }
  return count;
}

export function isWorldWarActive(state: GameState): boolean {
  return countMajorPowersAtWar(state) >= 3;
}

export function isNationInWorldWar(state: GameState, nationId: NationId): boolean {
  if (!isNationAtWar(state, nationId) || !isWorldWarActive(state)) return false;
  const self = state.nations[nationId];
  if (!self?.alive) return false;
  if (self.isMajor || MAJOR_POWERS.has(nationId)) return true;
  // Non-major nation counts as in the World War if fighting against or allied with a Major Power at war
  for (const other of Object.values(state.nations)) {
    if (!other.alive || other.id === nationId) continue;
    if (!other.isMajor && !MAJOR_POWERS.has(other.id)) continue;
    if (areAtWar(state, nationId, other.id)) return true;
    if (areAllied(state, nationId, other.id) && isNationAtWar(state, other.id)) return true;
  }
  return false;
}

export function isNationActivelyOccupied(state: GameState, nationId: NationId): boolean {
  const nat = state.nations[nationId];
  if (!nat?.alive) return false;
  for (const city of Object.values(state.cities)) {
    if (
      city.countryId === nationId &&
      city.controllerId !== nationId &&
      nat.puppetOf !== city.controllerId &&
      areAtWar(state, nationId, city.controllerId)
    ) {
      return true;
    }
  }
  return getCoreLandHeldRatio(state, nationId) <= 0.9;
}

export function canNationUseNuclearWeapons(
  state: GameState,
  nationId: NationId,
): { ok: boolean; reason?: string } {
  return canActorLaunchNuclear(state, nationId);
}

export function computeWorldDefcon(state: GameState): 1 | 2 | 3 | 4 | 5 {
  return getWorldHighestNuclearDefcon(state);
}

export type WorldOpinionShiftScope =
  | "HOSTILITIES"
  | "TOTAL_WAR"
  | "ANNEXATION"
  | "CHOKEPOINT_DISRUPTION"
  | "PEACEFUL_DEESCALATION";

export function addWorldInfamyAndOpinionShift(
  state: GameState,
  actorId: NationId,
  infamyDelta: number,
  opinionDelta: number,
  options?: {
    scope?: WorldOpinionShiftScope;
    targetId?: NationId;
    partnerNeighborOpinionDelta?: number;
    littorals?: readonly NationId[];
  },
): void {
  const actor = state.nations[actorId];
  if (!actor || !actor.alive) return;

  const curInfamy = getNationInfamy(actor, state.day);
  const nextInfamy = clamp(Math.round((curInfamy + infamyDelta) * 10) / 10, 0, 100);
  actor.flags.world_infamy = {
    value: nextInfamy,
    setOnDay: state.day,
  };

  if (opinionDelta === 0) return;

  const scope = options?.scope ?? "HOSTILITIES";
  const targetId = options?.targetId;
  const actorNeighbors = new Set<NationId>(getNationDynamicNeighbors(state, actorId));
  const targetNeighbors = new Set<NationId>(
    targetId ? getNationDynamicNeighbors(state, targetId) : [],
  );
  const littoralSet = new Set<NationId>(options?.littorals ?? []);

  for (const observer of Object.values(state.nations)) {
    if (!observer.alive || observer.id === actorId || observer.puppetOf === actorId) continue;
    if (areAtFullWar(state, observer.id, actorId)) continue;

    const isAllyOfActor = isFormalAlly(state, observer.id, actorId);
    const isPartnerOfActor = areAlliedOrPartner(state, observer.id, actorId);
    const isMajor = observer.isMajor || MAJOR_POWERS.has(observer.id);
    const isNeighbor = actorNeighbors.has(observer.id) || targetNeighbors.has(observer.id);
    const isPlayer = observer.id === state.playerNationId;

    let shift = 0;

    if (scope === "HOSTILITIES") {
      if (isPartnerOfActor || observer.id === targetId) continue;
      if (isMajor || isNeighbor || isPlayer) {
        shift = opinionDelta;
      }
    } else if (scope === "TOTAL_WAR") {
      if (isAllyOfActor || observer.id === targetId) continue;
      const isTargetPartnerOrNeighbor =
        Boolean(targetId) &&
        (targetNeighbors.has(observer.id) ||
          areAlliedOrPartner(state, observer.id, targetId!) ||
          Boolean(observer.relations[targetId!]?.guarantee));
      shift = isTargetPartnerOrNeighbor
        ? (options?.partnerNeighborOpinionDelta ?? -40)
        : opinionDelta;
    } else if (scope === "ANNEXATION") {
      if (isAllyOfActor) continue;
      shift = opinionDelta;
    } else if (scope === "CHOKEPOINT_DISRUPTION") {
      if (isAllyOfActor) continue;
      if (isMajor || observer.gdpB >= 500 || littoralSet.has(observer.id) || isPlayer) {
        shift = opinionDelta;
      }
    } else if (scope === "PEACEFUL_DEESCALATION") {
      if (areHostileOrAtWar(state, observer.id, actorId)) continue;
      if (observer.relations[actorId]?.stance === "SANCTIONED_EMBARGOED") continue;
      if (targetId && observer.id !== targetId && areHostileOrAtWar(state, observer.id, targetId)) {
        continue;
      }
      if (
        observer.id === targetId ||
        isMajor ||
        isNeighbor ||
        isPlayer ||
        Boolean(observer.relations[actorId])
      ) {
        shift = opinionDelta;
      }
    }

    if (shift === 0) continue;

    const obsEdge = ensureEdge(state, observer.id, actorId);
    obsEdge.relation = clamp(obsEdge.relation + shift, -100, 100);
    if (actor.relations[observer.id] || observer.id === targetId || isPlayer) {
      const actEdge = ensureEdge(state, actorId, observer.id);
      actEdge.relation = clamp(actEdge.relation + shift, -100, 100);
    }
  }
}

export function addGlobalEscalation(
  state: GameState,
  delta: number,
  actorId?: NationId,
  focusPos?: GeoPoint,
  headline?: string,
): void {
  if (!Number.isFinite(delta)) return;
  const prevDefcon = state.defcon;
  state.globalEscalation = clamp(state.globalEscalation + delta, 0, 100);
  const nextDefcon = computeWorldDefcon(state);
  state.defcon = nextDefcon;

  if (actorId && delta > 0) {
    const actor = state.nations[actorId];
    if (actor) {
      const origin = focusPos ?? getNationFocusPos(state, actorId);
      const actorNeighbors = new Set<NationId>(getNationDynamicNeighbors(state, actorId));

      for (const observer of Object.values(state.nations)) {
        if (observer.id === actorId || !observer.alive || observer.puppetOf === actorId) continue;

        const isNeighbor = actorNeighbors.has(observer.id);
        const isMajor = observer.isMajor || MAJOR_POWERS.has(observer.id);
        const hasExistingEdge = Boolean(observer.relations[actorId]);
        const obsPos = getNationFocusPos(state, observer.id);
        const distKm = haversineKm(origin, obsPos);

        if (!isNeighbor && !isMajor && !hasExistingEdge && distKm > 3400) continue;

        const baseDecay = Math.exp(-distKm / 2800);
        const rawDistAtten = Math.min(1.2, baseDecay * (isNeighbor ? 1.25 : 1.0));
        const distFactor = isMajor ? Math.max(0.32, rawDistAtten) : rawDistAtten;

        const alignGap = Math.abs((observer.alignX || 0) - (actor.alignX || 0)) / 200;
        let alignFactor = 0.65 + 0.85 * alignGap;
        if (areAllied(state, observer.id, actorId)) {
          alignFactor = 0.12;
        } else if (observer.bloc !== "NON_ALIGNED" && observer.bloc === actor.bloc && alignGap < 0.25) {
          alignFactor = 0.45;
        }

        const threatDelta = delta * 1.45 * distFactor * alignFactor;
        if (threatDelta < 0.35 && !hasExistingEdge) continue;

        const edge = ensureEdge(state, observer.id, actorId);
        edge.threat = clamp(edge.threat + threatDelta, 0, 100);
        if (!areAllied(state, observer.id, actorId)) {
          edge.relation = clamp(edge.relation - threatDelta * 0.32, -100, 100);
        }
      }
    }
  }

  if (headline) {
    let severity: NewsWireItem["severity"] = delta >= 6 ? "CONFLICT" : "WIRE";
    if (headline.startsWith("[MARKET]")) severity = "MARKET";
    else if (headline.startsWith("[DEFCON]")) severity = "DEFCON";
    else if (headline.startsWith("[CONFLICT]")) severity = "CONFLICT";
    const cleanHeadline = headline.replace(/^\[(WIRE|MARKET|CONFLICT|DEFCON)\]\s*/, "");
    pushNewsWire(state, severity, cleanHeadline, actorId, focusPos);
  }

  if (nextDefcon < prevDefcon) {
    pushNewsWire(
      state,
      "DEFCON",
      `STRATCOM ALERT: GLOBAL READINESS ELEVATED TO DEFCON ${nextDefcon} (GEI ${Math.round(state.globalEscalation)})`,
      actorId,
      focusPos,
    );
  }
}

export function pickUnitDeployPosition(
  state: GameState,
  nationId: NationId,
  preferredCityId: string | undefined,
  domain: UnitDomain,
): GeoPoint {
  const nation = state.nations[nationId];
  const controlledCities: CityState[] = [];
  let preferredCity: CityState | undefined;
  let capitalCity: CityState | undefined;

  for (const city of Object.values(state.cities)) {
    if (city.controllerId !== nationId) continue;
    controlledCities.push(city);
    if (preferredCityId && preferredCityId !== "__SPAWN__" && city.id === preferredCityId) {
      preferredCity = city;
    }
    if (city.isCapital) capitalCity = city;
  }

  controlledCities.sort((a, b) => b.vp - a.vp);

  // Use player/nation Military Tab spawnPoint whenever no explicit city override was requested!
  let customAnchor: GeoPoint | undefined;
  if (!preferredCity && nation?.spawnPoint) {
    const sp = nation.spawnPoint;
    if (isPointOnLand(sp)) {
      const ctrl = getTerritoryControllerAt(state, sp) ?? getCountryAtPoint(sp);
      const controlledByActor =
        ctrl === nationId || (ctrl ? state.nations[ctrl]?.puppetOf === nationId : false);
      if (controlledByActor) {
        customAnchor = sp;
      }
    }
    if (!customAnchor && (capitalCity || controlledCities[0])) {
      const fallbackCity = capitalCity ?? controlledCities[0];
      nation.spawnPoint = { lon: fallbackCity.pos.lon, lat: fallbackCity.pos.lat };
      nation.spawnLabel = fallbackCity.name;
      customAnchor = nation.spawnPoint;
    }
  }

  const anchorCity = preferredCity ?? capitalCity ?? controlledCities[0];
  const anchorPos = customAnchor ?? anchorCity?.pos;
  if (!anchorPos) {
    const focus = getNationFocusPos(state, nationId);
    if (domain === "NAVAL") {
      return snapToNearestOcean(focus, 20) ?? focus;
    }
    return snapToNearestPermittedLand(state, nationId, focus, 16)?.point ?? focus;
  }

  if (domain === "NAVAL") {
    let baseOcean = snapToNearestOcean(anchorPos, 28);
    if (!baseOcean) {
      const otherCities = [...controlledCities].sort(
        (a, b) => haversineKm(anchorPos, a.pos) - haversineKm(anchorPos, b.pos),
      );
      for (const city of otherCities) {
        const oceanPt = snapToNearestOcean(city.pos, 24);
        if (oceanPt) {
          baseOcean = oceanPt;
          break;
        }
      }
    }
    baseOcean ??= snapToNearestOcean(anchorPos, 54);
    if (!baseOcean) return anchorPos;

    const nearbyShips: GeoPoint[] = [];
    for (const u of Object.values(state.units)) {
      if (u.hp <= 0) continue;
      if (u.nationId !== nationId && !areAlliedOrPartner(state, nationId, u.nationId)) continue;
      if (UNIT_BLUEPRINTS[u.type].domain !== "NAVAL" && !u.atSea) continue;
      if (haversineKm(baseOcean, u.pos) <= 240) {
        nearbyShips.push(u.pos);
      }
    }
    const isOceanSpotClear = (pt: GeoPoint, minKm: number) =>
      !nearbyShips.some((p) => haversineKm(p, pt) < minKm);
    if (isOceanSpotClear(baseOcean, 72)) return baseOcean;

    const basin = getOceanBasinAt(baseOcean);
    const seedAng = (Object.keys(state.units).length * 2.399963) % (Math.PI * 2);
    for (const ringKm of [84, 130, 176]) {
      for (let k = 0; k < 10; k++) {
        const ang = seedAng + (k * Math.PI * 2) / 10;
        const probe = destinationGeo(baseOcean, ang, ringKm);
        const snappedSea = isNavigableWaterPoint(probe)
          ? probe
          : snapToNearestOcean(probe, 3, basin);
        if (
          snappedSea &&
          (basin < 0 || getOceanBasinAt(snappedSea) === basin) &&
          isOceanSpotClear(snappedSea, 68)
        ) {
          return snappedSea;
        }
      }
    }
    return baseOcean;
  }

  const jitterAngle = nextRandom(state.rngState) * Math.PI * 2;
  const minClearKm = domain === "AIR" ? 34 : 48;
  const nearbySameSurface: GeoPoint[] = [];
  for (const u of Object.values(state.units)) {
    if (u.hp <= 0 || u.atSea) continue;
    if (u.nationId !== nationId && !areAlliedOrPartner(state, nationId, u.nationId)) continue;
    const uDom = UNIT_BLUEPRINTS[u.type].domain;
    if (domain === "AIR" ? uDom !== "AIR" : uDom !== "GROUND" && uDom !== "STRATEGIC") continue;
    if (haversineKm(anchorPos, u.pos) <= 200) {
      nearbySameSurface.push(u.pos);
    }
  }

  const isControlledSpawnSpot = (pt: GeoPoint): boolean => {
    if (!isPointOnLand(pt)) return false;
    const cid = getCountryAtPoint(pt);
    if (!cid || !canLandUnitEnterPoint(state, nationId, pt, cid)) return false;
    const ctrl = getTerritoryControllerAt(state, pt) ?? cid;
    return ctrl === nationId || state.nations[ctrl]?.puppetOf === nationId;
  };
  const isLandClear = (pt: GeoPoint, minKm: number) =>
    !nearbySameSurface.some((p) => haversineKm(p, pt) < minKm);

  const ringRadii = domain === "AIR" ? [10, 40, 72] : [12, 54, 88, 122];
  for (const ringKm of ringRadii) {
    const samples = ringKm <= 14 ? 4 : 10;
    for (let k = 0; k < samples; k++) {
      const ang = jitterAngle + (k * Math.PI * 2) / samples;
      const probe = destinationGeo(anchorPos, ang, ringKm);
      const cand = isControlledSpawnSpot(probe)
        ? probe
        : snapToNearestPermittedLand(state, nationId, probe, 2)?.point;
      if (cand && isControlledSpawnSpot(cand) && isLandClear(cand, minClearKm)) {
        return cand;
      }
    }
  }

  const candidate = destinationGeo(anchorPos, jitterAngle, 12);
  const snapped =
    snapToNearestPermittedLand(state, nationId, candidate, 12) ??
    snapToNearestPermittedLand(state, nationId, anchorPos, 16);
  return snapped ? snapped.point : anchorPos;
}

function formatOrdinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

export function spawnUnitForNation(
  state: GameState,
  nationId: NationId,
  unitType: UnitType,
  pos: GeoPoint,
  options?: { isInsurgent?: boolean; customName?: string; targetCityId?: string },
): UnitState {
  const bp = UNIT_BLUEPRINTS[unitType];
  const nation = state.nations[nationId];
  const bonuses = computeUnitTechBonuses(nation, unitType);
  const maxHp = bonuses.maxHp;
  const magazineMax = bonuses.magazineMax;

  let sameTypeCount = 1;
  for (const existing of Object.values(state.units)) {
    if (existing.nationId === nationId && existing.type === unitType) sameTypeCount++;
  }

  let uid = `u_${nationId}_${bp.shortLabel}_${state.tick}_${Math.floor(
    nextRandom(state.rngState) * 0xffffff,
  ).toString(36)}`;
  while (state.units[uid]) {
    uid += "x";
  }

  const normPos: GeoPoint = { lon: normalizeLon(pos.lon), lat: clampLat(pos.lat), altKm: 0 };
  if (isRegionalSupportUnitType(unitType)) {
    addRegionalSupportForUnitType(nation, unitType, 1);
    return {
      id: uid,
      nationId,
      type: unitType,
      name: options?.customName ?? `${formatOrdinal(sameTypeCount)} ${bp.name}`,
      pos: normPos,
      headingRad: 0,
      hp: maxHp,
      maxHp,
      org: bp.maxOrg,
      maxOrg: bp.maxOrg,
      supplyStock: 1,
      entrenchment: 0,
      magazine: magazineMax,
      magazineMax,
      reloadProgress: 0,
      emcon: false,
      airStance: "CAP",
      revealUntilTick: state.tick + 12,
      waypoints: [],
      posture: "HOLD",
      encircled: false,
    };
  }

  let placedPos: GeoPoint = normPos;
  if (bp.domain === "NAVAL") {
    const ocean = snapToNearestOcean(normPos, 20) ?? snapToNearestOcean(normPos, 48);
    if (ocean) placedPos = { lon: ocean.lon, lat: ocean.lat, altKm: 0 };
  } else {
    const landSnap =
      snapToNearestPermittedLand(state, nationId, normPos, 16) ??
      snapToNearestPermittedLand(state, nationId, getNationFocusPos(state, nationId), 24);
    if (landSnap) {
      placedPos = { lon: landSnap.point.lon, lat: landSnap.point.lat, altKm: 0 };
    }
  }

  const unit: UnitState = {
    id: uid,
    nationId,
    type: unitType,
    name: options?.customName ?? `${formatOrdinal(sameTypeCount)} ${bp.name}`,
    pos: placedPos,
    headingRad: 0,
    hp: maxHp,
    maxHp,
    org: bp.maxOrg,
    maxOrg: bp.maxOrg,
    supplyStock: 1,
    entrenchment: 0,
    magazine: magazineMax,
    magazineMax,
    reloadProgress: 0,
    emcon: false,
    airStance: "CAP",
    revealUntilTick: 0,
    waypoints: [],
    posture: options?.isInsurgent ? "ATTACK" : "HOLD",
    targetCityId: options?.targetCityId,
    isInsurgent: options?.isInsurgent,
    encircled: false,
    upgradeTier: bonuses.upgradeTier,
  };
  state.units[uid] = unit;
  return unit;
}

function hasControlledCellsInOccupationGrid(
  state: GameState,
  occupierId: NationId,
  countryId: NationId,
): boolean {
  if (occupierId === countryId) return false;
  const grid = state.occupationGrids[countryId];
  if (!grid) return false;
  const occWeights = grid.weights[occupierId];
  if (!occWeights) return false;
  const total = grid.width * grid.height;
  for (let idx = 0; idx < total; idx++) {
    if (grid.landMask[idx] !== 1) continue;
    const w = occWeights[idx] ?? 0;
    if (w > 0.5) return true;
  }
  return false;
}

export function syncOccupationRecords(state: GameState): Map<string, CityState[]> {
  const occupiedCitiesByPair = new Map<string, CityState[]>();
  const controlledCountByNation: Record<NationId, number> = {};

  for (const city of Object.values(state.cities)) {
    controlledCountByNation[city.controllerId] =
      (controlledCountByNation[city.controllerId] ?? 0) + 1;
    if (city.controllerId === city.countryId) continue;
    const owner = state.nations[city.countryId];
    if (owner?.puppetOf === city.controllerId) continue;

    const key = `${city.controllerId}::${city.countryId}`;
    const list = occupiedCitiesByPair.get(key);
    if (list) list.push(city);
    else occupiedCitiesByPair.set(key, [city]);

    const occupier = state.nations[city.controllerId];
    if (occupier && !occupier.occupations[city.countryId]) {
      occupier.occupations[city.countryId] = {
        originalOwnerId: city.countryId,
        occupierId: city.controllerId,
        law: "MILITARY_GOVERNOR",
        resistance: 26,
        compliance: 8,
        garrisonFulfillment: 1,
        highResistanceDays: 0,
        inExile: (controlledCountByNation[city.countryId] ?? 0) === 0,
      };
    }
  }

  // Also ensure occupation records exist for painted frontline/annexed border strips without cities
  for (const [countryId, grid] of Object.entries(state.occupationGrids)) {
    const owner = state.nations[countryId];
    for (const factionId of grid.factions) {
      if (factionId === countryId || owner?.puppetOf === factionId) continue;
      const occupier = state.nations[factionId];
      if (!occupier || !occupier.alive) continue;
      if (!occupier.occupations[countryId] && hasControlledCellsInOccupationGrid(state, factionId, countryId)) {
        occupier.occupations[countryId] = {
          originalOwnerId: countryId,
          occupierId: factionId,
          law: "MILITARY_GOVERNOR",
          resistance: 24,
          compliance: 10,
          garrisonFulfillment: 1,
          highResistanceDays: 0,
          inExile: (controlledCountByNation[countryId] ?? 0) === 0,
        };
      }
    }
  }

  for (const nation of Object.values(state.nations)) {
    for (const occupiedId of Object.keys(nation.occupations)) {
      const key = `${nation.id}::${occupiedId}`;
      const heldCities = occupiedCitiesByPair.get(key);
      const holdsGridCells = hasControlledCellsInOccupationGrid(state, nation.id, occupiedId);
      if ((!heldCities || heldCities.length === 0) && !holdsGridCells) {
        delete nation.occupations[occupiedId];
      } else {
        nation.occupations[occupiedId].inExile =
          Boolean(state.nations[occupiedId]?.alive) &&
          (controlledCountByNation[occupiedId] ?? 0) === 0;
      }
    }
  }

  return occupiedCitiesByPair;
}

function anyMajorsAtWar(state: GameState): boolean {
  for (const nation of Object.values(state.nations)) {
    if (!nation.alive || (!nation.isMajor && !MAJOR_POWERS.has(nation.id))) continue;
    for (const [peerId, edge] of Object.entries(nation.relations)) {
      if (edge.stance !== "DECLARED_WAR") continue;
      const peer = state.nations[peerId];
      if (peer?.alive && (peer.isMajor || MAJOR_POWERS.has(peer.id))) {
        return true;
      }
    }
  }
  return false;
}

function updateDailyNatoCohesion(state: GameState): void {
  const usa = state.nations.USA;
  let delta = 0;

  if (usa && usa.alive) {
    if (usa.alignY < -35) {
      delta -= ((-35 - usa.alignY) / 30) * 0.055;
    }
    if (usa.baseTariff >= 0.25) {
      delta -= usa.baseTariff * 0.22;
    }
    let tariffedNatoCount = 0;
    for (const memberId of NATO_MEMBERS) {
      if (
        memberId === "USA" ||
        !state.nations[memberId]?.alive ||
        state.nations[memberId]?.flags.nato_opted_out?.value
      ) {
        continue;
      }
      const edge = usa.relations[memberId];
      if (edge && (edge.tariffExtra > 0 || edge.stance === "RIVAL_TARIFFED")) {
        tariffedNatoCount++;
      }
    }
    if (tariffedNatoCount > 0) {
      delta -= Math.min(0.35, tariffedNatoCount * 0.06);
    }
  }

  const rus = state.nations.RUS;
  if (rus && rus.alive) {
    let euroWars = 0;
    for (const [peerId, edge] of Object.entries(rus.relations)) {
      if (edge.stance !== "DECLARED_WAR") continue;
      const peer = state.nations[peerId];
      if (peer?.alive && peer.continent === "Europe") {
        euroWars++;
      }
    }
    if (euroWars > 1) {
      delta += (euroWars - 1) * 0.16;
    }
  }

  if (Math.abs(delta) < 0.005) {
    delta += (66 - state.natoCohesion) * 0.008;
  }

  state.natoCohesion = clamp(state.natoCohesion + delta, 0, 100);
}

function stepStaggeredDiplomaticDrift(state: GameState, nationIds: readonly NationId[]): void {
  const activeMajors = nationIds.filter(
    (id) => state.nations[id]?.alive && (state.nations[id].isMajor || MAJOR_POWERS.has(id)),
  );

  for (let idx = 0; idx < nationIds.length; idx++) {
    if ((idx + state.day) % 5 !== 0) continue;
    const nation = state.nations[nationIds[idx]];
    if (!nation || !nation.alive) continue;

    // 1. Drift alignX away from hostile tariffing / sanctioning powers
    if (!nation.puppetOf) {
      let alignPushX = 0;
      for (const majorId of activeMajors) {
        if (majorId === nation.id) continue;
        const major = state.nations[majorId];
        if (!major || Math.abs(major.alignX) < 15) continue;
        const mEdge = major.relations[nation.id];
        const ownEdge = nation.relations[majorId];
        const poleSign = Math.sign(major.alignX);

        let hostilityWeight = 0;
        if (mEdge) {
          if (mEdge.stance === "SANCTIONED_EMBARGOED") hostilityWeight += 1.4;
          else if (mEdge.stance === "RIVAL_TARIFFED" || mEdge.tariffExtra > 0) {
            hostilityWeight += 0.55 + mEdge.tariffExtra * 0.8;
          } else if (mEdge.stance === "PROXY_HOSTILITY") hostilityWeight += 1.1;
          else if (mEdge.stance === "DECLARED_WAR") hostilityWeight += 2.0;
        }
        if (major.baseTariff >= 0.25 && !areAllied(state, nation.id, majorId)) {
          hostilityWeight += major.baseTariff * 0.6;
        }
        if (ownEdge?.stance === "ALLY") {
          alignPushX += poleSign * 0.35;
        } else if (hostilityWeight > 0) {
          alignPushX -= poleSign * hostilityWeight * 0.65;
        }
      }
      if (alignPushX !== 0) {
        nation.alignX = clamp(nation.alignX + clamp(alignPushX, -2.2, 2.2), -100, 100);
      }
    } else {
      const overlord = state.nations[nation.puppetOf];
      if (overlord?.alive) {
        nation.alignX = clamp(nation.alignX + (overlord.alignX - nation.alignX) * 0.25, -100, 100);
        nation.alignY = clamp(nation.alignY + (overlord.alignY - nation.alignY) * 0.25, -100, 100);
      }
    }

    // 2. Drift active bilateral relations toward equilibrium & cool peacetime threat
    for (const [peerId, edge] of Object.entries(nation.relations)) {
      const peer = state.nations[peerId];
      if (!peer || !peer.alive) continue;

      if (edge.stance !== "DECLARED_WAR" && edge.threat > 0) {
        const decay = edge.stance === "ALLY" ? 0.9 : 0.45;
        edge.threat = clamp(edge.threat - decay, 0, 100);
      }

      if (edge.stance === "DECLARED_WAR") {
        edge.relation = -100;
        continue;
      }

      let eq = computeAlignmentBaselineRelation(nation, peer);
      if (edge.resourcePact) eq += 16;
      if (edge.guarantee || peer.relations[nation.id]?.guarantee) eq += 12;
      eq += edge.advisorTier * 5;

      // "Enemy of my enemy": shared threat or shared war against a third power
      let sharedThreatBonus = 0;
      for (const majorId of activeMajors) {
        if (majorId === nation.id || majorId === peerId) continue;
        const myThreat = nation.relations[majorId]?.threat ?? 0;
        const peerThreat = peer.relations[majorId]?.threat ?? 0;
        if (myThreat >= 30 && peerThreat >= 30) {
          sharedThreatBonus += Math.min(18, (myThreat + peerThreat) * 0.12);
        }
        if (areAtWar(state, nation.id, majorId) && areAtWar(state, peerId, majorId)) {
          sharedThreatBonus += 22;
        }
      }
      eq += Math.min(28, sharedThreatBonus);

      // Posture & friction penalties
      if (edge.stance === "ALLY") eq += 28;
      else if (edge.stance === "STRATEGIC_PARTNER") eq += 16;
      else if (edge.stance === "RIVAL_TARIFFED") eq -= 22;
      else if (edge.stance === "SANCTIONED_EMBARGOED") eq -= 48;
      else if (edge.stance === "PROXY_HOSTILITY") eq -= 58;

      eq -= edge.tariffExtra * 25;
      eq -= edge.threat * 0.45;
      if (peer.relations[nation.id]?.fundingOpposition || peer.relations[nation.id]?.fundingSeparatists) {
        eq -= 25;
      }

      const clampedEq = clamp(eq, -100, 100);
      edge.relation = clamp(edge.relation + (clampedEq - edge.relation) * 0.14, -100, 100);
    }
  }
}

function stepEmergentDefensiveCoalitions(state: GameState, nationIds: readonly NationId[]): void {
  // Single O(Edges) pass over active high-threat bilateral edges instead of O(N^2) 176x176 matrix scan!
  const threatenedByAggressor = new Map<NationId, NationState[]>();

  for (let i = 0; i < nationIds.length; i++) {
    const candidateId = nationIds[i];
    const cand = state.nations[candidateId];
    if (!cand || !cand.alive) continue;

    for (const [aggressorId, edgeToAggressor] of Object.entries(cand.relations)) {
      if (edgeToAggressor.threat < 55 || aggressorId === candidateId) continue;
      if (cand.puppetOf === aggressorId) continue;
      const aggressor = state.nations[aggressorId];
      if (!aggressor || !aggressor.alive) continue;
      if (areAtWar(state, candidateId, aggressorId) || areAllied(state, candidateId, aggressorId)) {
        continue;
      }
      let list = threatenedByAggressor.get(aggressorId);
      if (!list) {
        list = [];
        threatenedByAggressor.set(aggressorId, list);
      }
      list.push(cand);
    }
  }

  for (const [aggressorId, threatenedMembers] of threatenedByAggressor.entries()) {
    if (threatenedMembers.length < 3) continue;
    const aggressor = state.nations[aggressorId];
    if (!aggressor || !aggressor.alive) continue;

    // Limit coalition mesh size to top 10 most-threatened & major powers to avoid quadratic explosion
    threatenedMembers.sort((a, b) => {
      const scoreA = (a.relations[aggressorId]?.threat ?? 0) + (a.isMajor ? 14 : 0);
      const scoreB = (b.relations[aggressorId]?.threat ?? 0) + (b.isMajor ? 14 : 0);
      return scoreB - scoreA;
    });
    const coreCoalition = threatenedMembers.slice(0, 10);

    let newPactsFormed = 0;
    for (let i = 0; i < coreCoalition.length; i++) {
      for (let j = i + 1; j < coreCoalition.length; j++) {
        const mA = coreCoalition[i];
        const mB = coreCoalition[j];
        if (areHostileOrAtWar(state, mA.id, mB.id)) continue;
        if (hasActiveAllianceSplitFlag(state, mA.id, mB.id)) continue;

        const eAB = ensureEdge(state, mA.id, mB.id);
        const eBA = ensureEdge(state, mB.id, mA.id);
        if (eAB.stance === "SANCTIONED_EMBARGOED" || eBA.stance === "SANCTIONED_EMBARGOED") {
          continue;
        }

        // NEVER unilaterally set "ALLY" or guarantee on the player nation — send an explicit proposal popup!
        if (mA.id === state.playerNationId || mB.id === state.playerNationId) {
          const sender = mA.id === state.playerNationId ? mB : mA;
          const player = mA.id === state.playerNationId ? mA : mB;
          if (!areAllied(state, sender.id, player.id) && (sender.isMajor || MAJOR_POWERS.has(sender.id))) {
            const propCdKey = `ally_prop_to_${player.id}`;
            const propCd = sender.flags[propCdKey];
            const onPropCd =
              propCd?.value && (propCd.expiresOnDay === undefined || state.day < propCd.expiresOnDay);
            const alreadyQueued = state.activeEvents.some(
              (ev) =>
                ev.eventId === "DIPLO_PROPOSAL_ALLY" &&
                ev.targetNationId === player.id &&
                ev.counterpartyId === sender.id,
            );
            const evalCheck = evaluateDiploProposalAcceptance(state, sender.id, player.id, "ALLY");
            if (!onPropCd && !alreadyQueued && (evalCheck.accept || eAB.relation >= 10)) {
              sender.flags[propCdKey] = {
                value: true,
                setOnDay: state.day,
                expiresOnDay: state.day + 90,
              };
              state.activeEvents.push({
                uid: `evt_ally_prop_${sender.id}_${state.tick}`,
                eventId: "DIPLO_PROPOSAL_ALLY",
                targetNationId: player.id,
                counterpartyId: sender.id,
                title: `Defensive Alliance Proposal from ${sender.name}`,
                description: `Amid rising regional aggression from ${aggressor.name}, ${sender.name} proposes a formal mutual defense alliance with ${player.name}.`,
                category: "GEOPOLITICS",
                urgency: "MAJOR",
                createdDay: state.day,
                expiresDay: state.day + 6,
                defaultOptionId: "DECLINE_ALLY",
                options: [
                  {
                    id: "ACCEPT_ALLY",
                    label: "Ratify Mutual Defense Alliance",
                    subtext: `Sign a formal mutual defense treaty and bilateral guarantee with ${sender.name}.`,
                    badges: [
                      { text: `Allied w/ ${sender.name}`, tone: "positive" },
                      { text: "+25 Relations", tone: "positive" },
                    ],
                  },
                  {
                    id: "DECLINE_ALLY",
                    label: "Decline Alliance",
                    subtext: "Preserve strategic autonomy without binding defense obligations.",
                    badges: [{ text: "Remain Independent", tone: "neutral" }],
                  },
                ],
                context: { senderId: sender.id, aggressorId },
              });
            }
          }
          continue;
        }

        const alreadyBound =
          (eAB.stance === "ALLY" && eBA.stance === "ALLY") || (eAB.guarantee && eBA.guarantee);
        if (alreadyBound && eAB.relation >= 35 && eBA.relation >= 35) {
          continue;
        }

        eAB.guarantee = true;
        eBA.guarantee = true;
        eAB.tariffExtra = 0;
        eBA.tariffExtra = 0;
        eAB.fundingOpposition = false;
        eBA.fundingOpposition = false;
        eAB.fundingSeparatists = false;
        eBA.fundingSeparatists = false;

        if (Math.abs(mA.alignX - mB.alignX) <= 85 || eAB.relation >= 10) {
          eAB.stance = "ALLY";
          eBA.stance = "ALLY";
        } else if (eAB.stance !== "ALLY") {
          eAB.stance = "STRATEGIC_PARTNER";
          eBA.stance = "STRATEGIC_PARTNER";
        }
        eAB.relation = clamp(Math.max(eAB.relation + 18, 35), -100, 100);
        eBA.relation = clamp(Math.max(eBA.relation + 18, 35), -100, 100);

        if (!alreadyBound) newPactsFormed++;
      }
    }

    if (newPactsFormed > 0) {
      const flagKey = `coalition_wire_day_${aggressorId}`;
      const lastFiredDay =
        typeof state.worldFlags[flagKey] === "number" ? (state.worldFlags[flagKey] as number) : -999;
      if (state.day - lastFiredDay >= 25) {
        state.worldFlags[flagKey] = state.day;
        pushNewsWire(
          state,
          "WIRE",
          `DEFENSIVE COALITION FORMED TO CONTAIN ${aggressor.name.toUpperCase()} AGGRESSION`,
          coreCoalition[0].id,
          getNationFocusPos(state, aggressorId),
        );
      }
    }
  }
}

function stepProxyOperations(state: GameState, nationIds: readonly NationId[]): void {
  for (const sponsorId of nationIds) {
    const sponsor = state.nations[sponsorId];
    if (!sponsor || !sponsor.alive) continue;

    for (const [targetId, edge] of Object.entries(sponsor.relations)) {
      if (!edge.fundingOpposition && !edge.fundingSeparatists) continue;
      const target = state.nations[targetId];
      if (!target || !target.alive || areAllied(state, sponsorId, targetId)) {
        edge.fundingOpposition = false;
        edge.fundingSeparatists = false;
        continue;
      }

      if (edge.fundingOpposition) {
        target.stability = clamp(target.stability - 0.18, 5, 98);
        target.approval = clamp(target.approval - 0.1, 5, 98);
      }

      if (edge.fundingSeparatists) {
        const occupiedKeys = Object.keys(target.occupations);
        if (occupiedKeys.length > 0) {
          for (const occId of occupiedKeys) {
            const occ = target.occupations[occId];
            occ.resistance = clamp(occ.resistance + 0.9, 0, 100);
          }
        } else {
          // Low-stability border city unrest when target holds no foreign occupations
          target.stability = clamp(target.stability - 0.08, 5, 98);
          let borderCity: CityState | undefined;
          for (const city of Object.values(state.cities)) {
            if (city.controllerId !== targetId) continue;
            if (!city.isCapital || !borderCity) borderCity = city;
          }
          if (borderCity) {
            borderCity.supplyDamage = clamp(borderCity.supplyDamage + 0.018, 0, 1);
          }
        }

        // Low-stability separatist uprising check (< 22 stability)
        if (target.stability < 22) {
          const lastSpawnDay =
            typeof target.flags.last_separatist_uprising?.value === "number"
              ? (target.flags.last_separatist_uprising.value as number)
              : -999;

          let activeInsurgentsAgainstTarget = 0;
          for (const u of Object.values(state.units)) {
            if (u.isInsurgent && u.targetCityId && state.cities[u.targetCityId]?.controllerId === targetId) {
              activeInsurgentsAgainstTarget++;
            }
          }

          if (
            state.day - lastSpawnDay >= 24 &&
            activeInsurgentsAgainstTarget < 3 &&
            nextRandom(state.rngState) < 0.14
          ) {
            let spawnCity: CityState | undefined;
            for (const city of Object.values(state.cities)) {
              if (city.controllerId !== targetId) continue;
              if (city.countryId !== targetId) {
                spawnCity = city;
                break;
              }
              if (!city.isCapital || !spawnCity) spawnCity = city;
            }

            if (spawnCity) {
              let insurgentOwnerId: NationId = sponsorId;
              if (spawnCity.countryId !== targetId && state.nations[spawnCity.countryId]) {
                const origNation = state.nations[spawnCity.countryId];
                if (
                  !origNation.alive &&
                  !hasActiveTruce(state, spawnCity.countryId, targetId)
                ) {
                  insurgentOwnerId = spawnCity.countryId;
                  origNation.alive = true;
                  const e1 = ensureEdge(state, insurgentOwnerId, targetId);
                  const e2 = ensureEdge(state, targetId, insurgentOwnerId);
                  e1.stance = "DECLARED_WAR";
                  e2.stance = "DECLARED_WAR";
                }
              } else {
                for (const otherId of nationIds) {
                  if (areAtWar(state, otherId, targetId)) {
                    insurgentOwnerId = otherId;
                    break;
                  }
                }
              }

              if (
                areAtWar(state, insurgentOwnerId, targetId) &&
                canLandUnitEnterPoint(state, insurgentOwnerId, spawnCity.pos, spawnCity.countryId)
              ) {
                const spawnPos = destinationGeo(
                  spawnCity.pos,
                  nextRandom(state.rngState) * Math.PI * 2,
                  22,
                );
                spawnUnitForNation(state, insurgentOwnerId, "MECH_ARMOR", spawnPos, {
                  isInsurgent: true,
                  customName: `${spawnCity.name} Separatist Brigade`,
                  targetCityId: spawnCity.id,
                });
                target.flags.last_separatist_uprising = {
                  value: state.day,
                  setOnDay: state.day,
                };
                pushNewsWire(
                  state,
                  "CONFLICT",
                  `SEPARATIST INSURGENCY ERUPTS NEAR ${spawnCity.name.toUpperCase()} AMID ${target.name.toUpperCase()} INSTABILITY`,
                  insurgentOwnerId,
                  spawnCity.pos,
                );
              } else {
                // Peacetime unrest causes local infrastructure sabotage without breaking interstate peace/truces
                spawnCity.supplyDamage = clamp(spawnCity.supplyDamage + 0.16, 0, 1);
                target.stability = clamp(target.stability - 1.5, 5, 98);
                target.flags.last_separatist_uprising = {
                  value: state.day,
                  setOnDay: state.day,
                };
              }
            }
          }
        }
      }
    }
  }
}

function stepOccupationsResistanceAndCompliance(state: GameState): void {
  const occupiedCitiesByPair = syncOccupationRecords(state);

  for (const nation of Object.values(state.nations)) {
    const occEntries = Object.entries(nation.occupations);
    if (!nation.alive || occEntries.length === 0) {
      nation.garrisonManpowerReqK = 0;
      nation.garrisonUpkeepIC = 0;
      continue;
    }

    const reqMpByOcc: Record<NationId, number> = {};
    const reqIcByOcc: Record<NationId, number> = {};
    let totalReqMP = 0;
    let totalReqIC = 0;

    for (const [occupiedId, occ] of occEntries) {
      const cities = occupiedCitiesByPair.get(`${nation.id}::${occupiedId}`) ?? [];
      const spec = OCCUPATION_LAW_SPECS[occ.law];
      const resistancePressure = 0.7 + 0.75 * (occ.resistance / 100);

      let rawMP = 0;
      let rawIC = 0;
      for (const city of cities) {
        rawMP += 2.2 + city.popM * 0.42 + (city.isCapital ? 3.5 : 0);
        rawIC += 0.08 + city.vp * 0.014;
      }

      const reqMP = rawMP * spec.garrisonMult * resistancePressure;
      const reqIC = rawIC * spec.garrisonMult * resistancePressure;
      reqMpByOcc[occupiedId] = reqMP;
      reqIcByOcc[occupiedId] = reqIC;
      totalReqMP += reqMP;
      totalReqIC += reqIC;
    }

    nation.garrisonManpowerReqK = Math.round(totalReqMP * 100) / 100;
    nation.garrisonUpkeepIC = Math.round(totalReqIC * 100) / 100;

    const fulfillment = clamp(nation.manpowerPoolK / Math.max(1, totalReqMP), 0, 1);

    for (const [occupiedId, occ] of occEntries) {
      const cities = occupiedCitiesByPair.get(`${nation.id}::${occupiedId}`);
      if (!cities || cities.length === 0) continue;

      const spec = OCCUPATION_LAW_SPECS[occ.law];
      const reqMP = reqMpByOcc[occupiedId] ?? 1;
      occ.garrisonFulfillment = fulfillment;

      // Resistance target & daily drift
      const activeWarBonus = areAtWar(state, nation.id, occupiedId)
        ? occ.inExile
          ? 18
          : 12
        : 0;
      let externalSeparatistSupport = 0;
      for (const other of Object.values(state.nations)) {
        if (other.alive && other.id !== nation.id && other.relations[nation.id]?.fundingSeparatists) {
          externalSeparatistSupport += 16;
        }
      }
      const stabilityPenalty = nation.stability < 45 ? (45 - nation.stability) * 0.35 : 0;
      const resTarget = clamp(
        42 +
          activeWarBonus +
          Math.min(32, externalSeparatistSupport) +
          spec.resistanceTargetMod -
          occ.compliance * 0.55 +
          (1 - fulfillment) * 62 +
          stabilityPenalty,
        0,
        100,
      );

      const driftRate = resTarget >= occ.resistance ? 0.1 : 0.06;
      occ.resistance = clamp(occ.resistance + (resTarget - occ.resistance) * driftRate, 0, 100);

      // Compliance daily drift
      const compDelta =
        spec.compliancePerDay >= 0
          ? spec.compliancePerDay * (0.35 + 0.65 * fulfillment) - (occ.resistance > 72 ? 0.015 : 0)
          : spec.compliancePerDay - (occ.resistance > 65 ? 0.015 : 0);
      occ.compliance = clamp(occ.compliance + compDelta, 0, 100);

      // Partisan garrison casualties when resistance > 20
      if (occ.resistance > 20) {
        const casualtyK =
          ((occ.resistance - 20) / 80) * reqMP * 0.011 * (1.85 - 0.85 * fulfillment);
        nation.manpowerPoolK = Math.max(0, nation.manpowerPoolK - casualtyK);
        nation.warExhaustion = clamp(nation.warExhaustion + casualtyK * 0.035, 0, 100);
      }

      // Infrastructure & supply sabotage when resistance >= 40
      if (occ.resistance >= 40) {
        const sabotage = 0.02 + ((occ.resistance - 40) / 60) * 0.09;
        for (const city of cities) {
          city.supplyDamage = clamp(city.supplyDamage + sabotage, 0, 1);
        }
      }

      // Partisan unrest / uprising when resistance >= 88 for >= 6 days
      if (occ.resistance >= 88) {
        occ.highResistanceDays += 1;
        if (occ.highResistanceDays >= 18) {
          const revoltCity =
            cities.find((c) => c.isCapital) ??
            cities.reduce((best, c) => (c.popM > best.popM ? c : best), cities[0]);

          const occupiedNation = state.nations[occupiedId];
          const alreadyFighting = areAtWar(state, occupiedId, nation.id);
          const canIgniteLiberationWar =
            alreadyFighting ||
            (!occupiedNation?.alive && !hasActiveTruce(state, occupiedId, nation.id));

          if (canIgniteLiberationWar) {
            if (occupiedNation && !alreadyFighting) {
              occupiedNation.alive = true;
              const e1 = ensureEdge(state, occupiedId, nation.id);
              const e2 = ensureEdge(state, nation.id, occupiedId);
              e1.stance = "DECLARED_WAR";
              e2.stance = "DECLARED_WAR";
              e1.truceUntilTick = 0;
              e2.truceUntilTick = 0;
            }

            const spawnPos = destinationGeo(
              revoltCity.pos,
              nextRandom(state.rngState) * Math.PI * 2,
              18,
            );
            spawnUnitForNation(state, occupiedId, "MECH_ARMOR", spawnPos, {
              isInsurgent: true,
              customName: `${occupiedNation?.name ?? occupiedId} Liberation Brigade`,
              targetCityId: revoltCity.id,
            });

            occ.resistance = 48;
            occ.highResistanceDays = 0;

            pushNewsWire(
              state,
              "CONFLICT",
              `ARMED UPRISING IN ${revoltCity.name.toUpperCase()}: ${(occupiedNation?.name ?? occupiedId).toUpperCase()} INSURGENT BRIGADE RISES AGAINST ${nation.name.toUpperCase()}`,
              occupiedId,
              revoltCity.pos,
            );
          } else {
            // Never break a peace treaty / truce with a living sovereign state; apply local partisan sabotage instead!
            revoltCity.supplyDamage = clamp(revoltCity.supplyDamage + 0.28, 0, 1);
            revoltCity.nodeHealth = clamp(revoltCity.nodeHealth - 0.08, 0.2, 1);
            nation.manpowerPoolK = Math.max(0, nation.manpowerPoolK - 3);
            nation.stability = clamp(nation.stability - 2, 5, 98);
            occ.resistance = 52;
            occ.highResistanceDays = 0;

            pushNewsWire(
              state,
              "CONFLICT",
              `PARTISAN SABOTAGE IN ${revoltCity.name.toUpperCase()}: GARRISON FORCES SUPPRESS UNREST IN ANNEXED ${revoltCity.name.toUpperCase()}`,
              nation.id,
              revoltCity.pos,
            );
          }
        }
      } else {
        occ.highResistanceDays = Math.max(0, occ.highResistanceDays - 1);
      }
    }
  }
}

function stepChokepointDisruptionReactions(state: GameState): void {
  const navalCountByNation: Record<NationId, number> = {};
  for (const u of Object.values(state.units)) {
    if (u.hp > 0 && (u.type === "CARRIER_GROUP" || u.type === "MISSILE_SUB")) {
      navalCountByNation[u.nationId] = (navalCountByNation[u.nationId] ?? 0) + 1;
    }
  }

  const coreTradePowers: readonly NationId[] = [
    "USA",
    "CHN",
    "RUS",
    "DEU",
    "GBR",
    "FRA",
    "JPN",
    "IND",
  ];

  for (const cp of Object.values(state.chokepoints)) {
    if (cp.disruption < 0.25) continue;
    const rawDisruptors =
      cp.disruptors && cp.disruptors.length > 0
        ? cp.disruptors
        : cp.blockadedBy
          ? [cp.blockadedBy]
          : [];

    for (const disruptorId of rawDisruptors) {
      const disruptor = state.nations[disruptorId];
      if (!disruptor?.alive) continue;
      if (countWarshipsInChokepointAoE(state, cp, disruptorId) < 1) continue;

      const interested = new Set<NationId>([
        ...coreTradePowers,
        ...cp.littorals,
        state.playerNationId,
      ]);

      for (const respId of interested) {
        if (respId === disruptorId) continue;
        const responder = state.nations[respId];
        if (!responder?.alive || responder.puppetOf === disruptorId) continue;
        if (isFormalAlly(state, respId, disruptorId)) continue;
        if (areAtFullWar(state, respId, disruptorId)) continue;

        const cdKey = `cp_react_${cp.id}_${disruptorId}`;
        const cdFlag = responder.flags[cdKey];
        if (cdFlag?.value && (cdFlag.expiresOnDay === undefined || state.day < cdFlag.expiresOnDay)) {
          continue;
        }

        if (respId === state.playerNationId) {
          const alreadyOpen = state.activeEvents.some(
            (ev) =>
              ev.eventId === "CHOKEPOINT_DISRUPTION_RESPONSE" &&
              ev.targetNationId === respId &&
              ev.counterpartyId === disruptorId &&
              ev.context?.["chokepointId"] === cp.id,
          );
          if (alreadyOpen) continue;

          responder.flags[cdKey] = {
            value: true,
            setOnDay: state.day,
            expiresOnDay: state.day + 60,
          };

          state.activeEvents.push({
            uid: `evt_cp_react_${cp.id}_${disruptorId}_${state.tick}`,
            eventId: "CHOKEPOINT_DISRUPTION_RESPONSE",
            targetNationId: respId,
            counterpartyId: disruptorId,
            title: `${cp.name} Shipping Interdicted`,
            description: `${disruptor.name} warships are interdicting commercial shipping through ${cp.name} (${Math.round(cp.disruption * 100)}% disruption), threatening energy and semiconductor supply lines.`,
            category: "MILITARY",
            urgency: "CRISIS_COUNTDOWN",
            createdDay: state.day,
            expiresDay: state.day + 5,
            defaultOptionId: "IMPOSE_SANCTIONS",
            options: [
              {
                id: "AUTHORIZE_NAVAL_HOSTILITIES",
                label: "Authorize Naval Hostilities",
                subtext: `Engage ${disruptor.name} warships inside ${cp.name} without declaring Total War.`,
                badges: [
                  { text: "Chokepoint Hostilities", tone: "warning" },
                  { text: "+Credibility", tone: "positive" },
                ],
              },
              {
                id: "IMPOSE_SANCTIONS",
                label: "Impose Trade Sanctions",
                subtext: `Embargo ${disruptor.name} commerce and sever bilateral trade ties.`,
                badges: [
                  { text: "Sanctions Imposed", tone: "warning" },
                  { text: "-20 Relations", tone: "negative" },
                ],
              },
              {
                id: "TRANSIT_ACCORD",
                label: "Negotiate Transit Accord ($12B)",
                subtext: `Offer a $12B transit settlement to lift ${disruptor.name}'s interdiction of ${cp.name} for 120 days.`,
                badges: [
                  { text: "Lifts Blockade (120d)", tone: "positive" },
                  { text: "-$12B Funds", tone: "neutral" },
                ],
              },
            ],
            context: { chokepointId: cp.id, disruptorId },
          });
          continue;
        }

        // AI interested power: small daily roll so reactions stagger naturally across days
        if (nextRandom(state.rngState) > 0.22) continue;

        responder.flags[cdKey] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 60,
        };

        const eResp = ensureEdge(state, respId, disruptorId);
        const eDis = ensureEdge(state, disruptorId, respId);
        const respShips = navalCountByNation[respId] ?? 0;
        const disShips = Math.max(1, navalCountByNation[disruptorId] ?? 1);

        if (
          !hasActiveTruce(state, respId, disruptorId) &&
          !areInHostilities(state, respId, disruptorId) &&
          respShips >= 1 &&
          (eResp.relation <= -20 || cp.littorals.includes(respId)) &&
          (respShips >= disShips * 0.55 || responder.isMajor)
        ) {
          eResp.stance = "PROXY_HOSTILITY";
          eDis.stance = "PROXY_HOSTILITY";
          eResp.conflictStartedDay ??= state.day;
          eDis.conflictStartedDay ??= state.day;
          snapshotHostilitiesBorderBaseline(state, respId, disruptorId);
          eResp.guarantee = false;
          eDis.guarantee = false;
          eResp.resourcePact = undefined;
          eDis.resourcePact = undefined;
          eResp.relation = clamp(eResp.relation - 22, -100, 100);
          eDis.relation = clamp(eDis.relation - 22, -100, 100);
          pushNewsWire(
            state,
            "CONFLICT",
            `${responder.name} authorizes naval hostilities against ${disruptor.name} to reopen ${cp.name}!`,
            respId,
            cp.pos,
          );
        } else if (eResp.relation <= 15 && eResp.stance !== "SANCTIONED_EMBARGOED") {
          if (!areHostileOrAtWar(state, respId, disruptorId)) {
            eResp.stance = "SANCTIONED_EMBARGOED";
            eDis.stance = "SANCTIONED_EMBARGOED";
          }
          eResp.tariffExtra = 1;
          eResp.resourcePact = undefined;
          eDis.resourcePact = undefined;
          eResp.guarantee = false;
          eDis.guarantee = false;
          eResp.relation = clamp(eResp.relation - 20, -100, 100);
          eDis.relation = clamp(eDis.relation - 20, -100, 100);
          recomputeSwiftSanctionedFlag(state, disruptor);
          pushNewsWire(
            state,
            "MARKET",
            `${responder.name} imposes maritime sanctions on ${disruptor.name} over ${cp.name} disruption.`,
            respId,
            cp.pos,
          );
        } else {
          eResp.relation = clamp(eResp.relation - 14, -100, 100);
          eDis.relation = clamp(eDis.relation - 14, -100, 100);
          eResp.threat = clamp(eResp.threat + 12, 0, 100);
          if (responder.isMajor) {
            pushNewsWire(
              state,
              "WIRE",
              `${responder.name} lodges formal diplomatic protest against ${disruptor.name} over ${cp.name} interdiction.`,
              respId,
              cp.pos,
            );
          }
        }
      }
    }
  }
}

export function stepDailyDiplomacyAndOccupation(state: GameState): void {
  // 1. Sync conflictStartedDay on active hostilities, enforce peacetime-only DEFCON 5, cool GEI & sync DEFCON
  for (const nat of Object.values(state.nations)) {
    if (!nat.alive) continue;
    if (nat.defcon === 5 && isNationInAnyConflict(state, nat.id)) {
      nat.defcon = 4;
    }
    for (const edge of Object.values(nat.relations)) {
      if (edge.stance === "PROXY_HOSTILITY") {
        if (edge.conflictStartedDay === undefined) {
          edge.conflictStartedDay = state.day;
        }
      } else if (edge.frozenBorderChains !== undefined || edge.frozenOccupiedPolygons !== undefined) {
        delete edge.frozenBorderChains;
        delete edge.frozenOccupiedPolygons;
      }
    }
  }
  if (!anyMajorsAtWar(state) && state.globalEscalation > 0) {
    state.globalEscalation = clamp(state.globalEscalation - 0.06, 0, 100);
  }
  state.defcon = computeWorldDefcon(state);

  // 2. Daily NATO cohesion & staggered 5-day diplomatic / alignment drift
  updateDailyNatoCohesion(state);
  const nationIds = Object.keys(state.nations);
  stepStaggeredDiplomaticDrift(state, nationIds);

  // 3. Emergent Defensive Coalitions
  stepEmergentDefensiveCoalitions(state, nationIds);

  // 4. Interested-State Chokepoint Disruption Reactions & AI Ceasefire Proposals to Player
  stepChokepointDisruptionReactions(state);
  stepAICeasefireProposalsToPlayer(state);

  // 5. Proxy Operations (fundingOpposition & fundingSeparatists)
  stepProxyOperations(state, nationIds);

  // 6. HOI4-Style Occupation, Resistance & Compliance
  stepOccupationsResistanceAndCompliance(state);
}

function chargeTreasuryOrDebt(nation: NationState, costB: number, strictCash = false): boolean {
  if (costB <= 0) return true;
  if (strictCash) {
    if (nation.treasuryB < costB) return false;
    nation.treasuryB = Math.round((nation.treasuryB - costB) * 100) / 100;
    return true;
  }
  if (nation.creditRating === "JUNK" && nation.treasuryB < costB) return false;
  if (nation.treasuryB >= costB) {
    nation.treasuryB -= costB;
  } else {
    const remainder = costB - Math.max(0, nation.treasuryB);
    nation.treasuryB = 0;
    nation.debtB += remainder;
  }
  return true;
}

function recomputeSwiftSanctionedFlag(state: GameState, target: NationState): void {
  const westernFinancialHubs: readonly NationId[] = ["USA", "DEU", "FRA", "GBR"];
  let sanctionedByHub = false;
  for (const hubId of westernFinancialHubs) {
    if (hubId === target.id) continue;
    const hub = state.nations[hubId];
    if (!hub || !hub.alive) continue;
    const stance = hub.relations[target.id]?.stance;
    if (stance === "SANCTIONED_EMBARGOED") {
      sanctionedByHub = true;
      break;
    }
  }
  target.swiftSanctioned = sanctionedByHub;
}

function pickBestResourceForPact(target: NationState): ResourceKey {
  const keys: readonly ResourceKey[] = ["ENG", "MIN", "CHIP"];
  let best: ResourceKey = "ENG";
  let bestScore = -Infinity;
  for (const k of keys) {
    const score = (target.resourceSupply[k] ?? 0) - (target.resourceDemand[k] ?? 0) * 0.5;
    if (score > bestScore) {
      bestScore = score;
      best = k;
    }
  }
  return best;
}

export function computeBilateralWarComparison(
  state: GameState,
  aId: NationId,
  bId: NationId,
): { victorId: NationId; loserId: NationId; warScore: number; aPoints: number; bPoints: number } {
  let aOccupiedVp = 0;
  let bOccupiedVp = 0;
  let aTotalCoreVp = 1;
  let bTotalCoreVp = 1;

  for (const city of Object.values(state.cities)) {
    if (city.countryId === bId) {
      bTotalCoreVp += city.vp;
      if (city.controllerId === aId || areAllied(state, aId, city.controllerId)) {
        aOccupiedVp += city.vp;
      }
    } else if (city.countryId === aId) {
      aTotalCoreVp += city.vp;
      if (city.controllerId === bId || areAllied(state, bId, city.controllerId)) {
        bOccupiedVp += city.vp;
      }
    }
  }

  const bLandHeldRatio = getCoreLandHeldRatio(state, bId);
  const aLandHeldRatio = getCoreLandHeldRatio(state, aId);
  const aPaintedShare = clamp(1 - bLandHeldRatio, 0, 1);
  const bPaintedShare = clamp(1 - aLandHeldRatio, 0, 1);

  const a = state.nations[aId];
  const b = state.nations[bId];
  const aVpShare = aOccupiedVp / bTotalCoreVp;
  const bVpShare = bOccupiedVp / aTotalCoreVp;

  // Factor both captured city VPs and painted frontline territory ((1 - landHeldRatio) * 80)
  const aTerrScore = Math.max(aVpShare * 75, aPaintedShare * 80) * 0.65 + (aVpShare * 75 + aPaintedShare * 80) * 0.35;
  const bTerrScore = Math.max(bVpShare * 75, bPaintedShare * 80) * 0.65 + (bVpShare * 75 + bPaintedShare * 80) * 0.35;

  const aPoints =
    aTerrScore + ((b?.warExhaustion ?? 0) - (a?.warExhaustion ?? 0)) * 0.35;
  const bPoints =
    bTerrScore + ((a?.warExhaustion ?? 0) - (b?.warExhaustion ?? 0)) * 0.35;

  if (aPoints >= bPoints) {
    return {
      victorId: aId,
      loserId: bId,
      warScore: Math.round(clamp(50 + (aPoints - bPoints), 15, 100)),
      aPoints,
      bPoints,
    };
  }
  return {
    victorId: bId,
    loserId: aId,
    warScore: Math.round(clamp(50 + (bPoints - aPoints), 15, 100)),
    aPoints,
    bPoints,
  };
}

function openWarBetweenPair(state: GameState, attackerId: NationId, defenderId: NationId): void {
  if (attackerId === defenderId || hasActiveTruce(state, attackerId, defenderId)) return;
  const e1 = ensureEdge(state, attackerId, defenderId);
  const e2 = ensureEdge(state, defenderId, attackerId);
  e1.stance = "DECLARED_WAR";
  e2.stance = "DECLARED_WAR";
  e1.conflictStartedDay = undefined;
  e2.conflictStartedDay = undefined;
  clearHostilitiesBorderBaseline(state, attackerId, defenderId);
  e1.relation = -100;
  e2.relation = -100;
  e1.threat = clamp(e1.threat + 45, 0, 100);
  e2.threat = clamp(e2.threat + 65, 0, 100);
  e1.resourcePact = undefined;
  e2.resourcePact = undefined;
  e1.guarantee = false;
  e2.guarantee = false;
  e1.tariffExtra = 1;
  e2.tariffExtra = 1;
  e1.truceUntilTick = 0;
  e2.truceUntilTick = 0;
}

function computeNationCoercivePower(state: GameState, nation: NationState): number {
  let unitPower = 0;
  for (const u of Object.values(state.units)) {
    if (u.nationId !== nation.id || u.hp <= 0 || u.isInsurgent) continue;
    const bp = UNIT_BLUEPRINTS[u.type];
    if (!bp) continue;
    const hpScale = 0.4 + 0.6 * clamp(u.hp / Math.max(1, u.maxHp), 0, 1);
    unitPower += (bp.costMilIC * 1.8 + (bp.attack + bp.defense) * 0.5) * hpScale;
  }
  const reg = nation.regional;
  const regPower = reg
    ? reg.DRONES * 12 + reg.PLANES * 22 + reg.AIR_DEFENSE * 18 + reg.SRBM * 24
    : 0;
  const econMilPower = nation.gdpB * (0.035 + nation.milSpendShare * 1.4) + nation.dailyMilIC * 8;
  const credScale = clamp(0.75 + nation.credibility * 0.25, 0.6, 1.15);
  const nukeScale = 1 + Math.min(0.45, nation.nuclearWarheads * 0.0005);
  return Math.max(5, (econMilPower + unitPower + regPower) * credScale * nukeScale);
}

export function declareWarWithCallToArms(
  state: GameState,
  actor: NationState,
  target: NationState,
): void {
  if (areAtWar(state, actor.id, target.id)) return;
  // Multi-year peace truces strictly prohibit direct war declarations between signatories
  if (hasActiveTruce(state, actor.id, target.id)) return;

  openWarBetweenPair(state, actor.id, target.id);
  addWorldInfamyAndOpinionShift(state, actor.id, 24, -25, {
    scope: "TOTAL_WAR",
    targetId: target.id,
    partnerNeighborOpinionDelta: -40,
  });

  if (actor.id === "RUS" && target.continent === "Europe") {
    state.natoCohesion = clamp(state.natoCohesion + 14, 0, 100);
  }

  const bothMajors =
    (actor.isMajor || MAJOR_POWERS.has(actor.id)) &&
    (target.isMajor || MAJOR_POWERS.has(target.id));
  const eitherMajor =
    actor.isMajor ||
    MAJOR_POWERS.has(actor.id) ||
    target.isMajor ||
    MAJOR_POWERS.has(target.id);
  const bothNuclear = actor.nuclearWarheads > 0 && target.nuclearWarheads > 0;
  const geiDelta = bothNuclear ? 22 : bothMajors ? 17 : eitherMajor ? 11 : 5.5;

  addGlobalEscalation(
    state,
    geiDelta,
    actor.id,
    getNationFocusPos(state, target.id),
    `[CONFLICT] WAR DECLARED: ${actor.name.toUpperCase()} LAUNCHES MILITARY OFFENSIVE AGAINST ${target.name.toUpperCase()}`,
  );

  // Bring in puppets & evaluate ALLY / GUARANTEE / NATO Article 5 commitments (respecting nato_opted_out & alliance splits)
  const targetInNato = NATO_MEMBERS.has(target.id) && !target.flags.nato_opted_out?.value;
  const actorInNato = NATO_MEMBERS.has(actor.id) && !actor.flags.nato_opted_out?.value;
  const isNatoTarget = targetInNato && !actorInNato;

  for (const third of Object.values(state.nations)) {
    if (!third.alive || third.id === actor.id || third.id === target.id) continue;

    // Actor's puppets join actor (unless bound by an active truce)
    if (
      third.puppetOf === actor.id &&
      !areAtWar(state, third.id, target.id) &&
      !hasActiveTruce(state, third.id, target.id)
    ) {
      openWarBetweenPair(state, third.id, target.id);
      continue;
    }

    // Target's puppets join target (unless bound by an active truce)
    if (
      third.puppetOf === target.id &&
      !areAtWar(state, third.id, actor.id) &&
      !hasActiveTruce(state, third.id, actor.id)
    ) {
      openWarBetweenPair(state, actor.id, third.id);
      continue;
    }

    if (areAtWar(state, third.id, actor.id) || areAllied(state, third.id, actor.id)) continue;

    const edgeToTarget = getEdge(state, third.id, target.id);
    const isGuarantor = edgeToTarget.guarantee;
    const isAlly = areAllied(state, third.id, target.id);
    const thirdInNato =
      NATO_MEMBERS.has(third.id) &&
      !third.flags.nato_opted_out?.value &&
      !hasActiveAllianceSplitFlag(state, third.id, target.id);
    const isNatoAlly = isNatoTarget && thirdInNato;

    if (!isGuarantor && !isAlly && !isNatoAlly) continue;

    const truceBlocking = hasActiveTruce(state, third.id, actor.id);
    let honorsPact = false;

    if (!truceBlocking) {
      if (isNatoAlly) {
        const usaReluctant =
          third.id === "USA" && state.natoCohesion < 40 && third.alignY < -50;
        honorsPact =
          !usaReluctant &&
          (state.natoCohesion >= 42 || third.credibility * 65 + state.natoCohesion * 0.6 >= 58);
      } else {
        honorsPact = third.credibility >= 0.45;
      }
    }

    if (honorsPact) {
      openWarBetweenPair(state, third.id, actor.id);
      third.credibility = clamp(third.credibility + 0.04, 0.2, 1.2);
      addGlobalEscalation(
        state,
        third.isMajor ? 3.5 : 1.0,
        third.id,
        getNationFocusPos(state, target.id),
        `[CONFLICT] ${third.name.toUpperCase()} HONORS DEFENSE COMMITMENT — ENTERS WAR AGAINST ${actor.name.toUpperCase()}`,
      );
    } else {
      third.credibility = clamp(third.credibility - 0.26, 0.2, 1.2);
      if (isNatoAlly) {
        state.natoCohesion = clamp(state.natoCohesion - 16, 0, 100);
      }
      const eA = ensureEdge(state, third.id, target.id);
      const eB = ensureEdge(state, target.id, third.id);
      if (eA.stance === "ALLY") eA.stance = "NEUTRAL";
      if (eB.stance === "ALLY") eB.stance = "NEUTRAL";
      eA.guarantee = false;
      eB.relation = clamp(eB.relation - 35, -100, 100);
      pushNewsWire(
        state,
        "WIRE",
        `ALLIANCE FRACTURE: ${third.name.toUpperCase()} DECLINES MILITARY INTERVENTION FOR ${target.name.toUpperCase()}`,
        third.id,
        getNationFocusPos(state, target.id),
      );
    }
  }
}

function resolvePeaceDealInternal(
  state: GameState,
  deal: PendingPeaceDeal,
  settlement: Extract<GameCommand, { type: "RESOLVE_PEACE_DEAL" }>["settlement"],
): void {
  const victor = state.nations[deal.victorId];
  const loser = state.nations[deal.loserId];
  if (!victor || !loser) return;

  // Allow player to reject premature surrender / ceasefire offers and keep invading!
  if (settlement === "CONTINUE_WAR") {
    const remainingLoserCities = Object.values(state.cities).filter(
      (c) =>
        c.countryId === loser.id &&
        (c.controllerId === loser.id || areAllied(state, loser.id, c.controllerId)),
    ).length;
    loser.flags.peace_rejected_until_day = {
      value: state.day + 45,
      setOnDay: state.day,
    };
    loser.flags.peace_rejected_cities_left = {
      value: remainingLoserCities,
      setOnDay: state.day,
    };
    if (state.playerNationId === loser.id) {
      loser.warExhaustion = clamp(loser.warExhaustion + 6, 0, 100);
      loser.stability = clamp(loser.stability - 5, 5, 98);
      pushNewsWire(
        state,
        "CONFLICT",
        `${loser.name.toUpperCase()} REJECTS SURRENDER TERMS — VOWS TO CONTINUE ARMED RESISTANCE`,
        loser.id,
        getNationFocusPos(state, loser.id),
      );
    } else {
      pushNewsWire(
        state,
        "CONFLICT",
        `${victor.name.toUpperCase()} REJECTS ARMISTICE — PRESSES OFFENSIVE INTO ${loser.name.toUpperCase()}`,
        victor.id,
        getNationFocusPos(state, loser.id),
      );
    }
    return;
  }

  // Multi-year binding truce (4 years = 1,460 days) during which direct war cannot be declared
  const truceTicks = state.tick + PEACE_TRUCE_DAYS * TICKS_PER_DAY;
  const ev = ensureEdge(state, victor.id, loser.id);
  const el = ensureEdge(state, loser.id, victor.id);

  // Clear any duplicate pending peace deals or open war-ultimatum popups between the two belligerents
  state.pendingPeaceDeals = state.pendingPeaceDeals.filter(
    (d) =>
      !(
        (d.victorId === victor.id && d.loserId === loser.id) ||
        (d.victorId === loser.id && d.loserId === victor.id)
      ),
  );
  state.activeEvents = state.activeEvents.filter(
    (e) =>
      !(
        (e.eventId === "DIPLO_ULTIMATUM" || e.eventId === "DIPLO_ULTIMATUM_DEFIED") &&
        ((e.targetNationId === victor.id && e.counterpartyId === loser.id) ||
          (e.targetNationId === loser.id && e.counterpartyId === victor.id))
      ),
  );

  // Scrub all in-flight missiles/strikes (and interceptors chasing them) between victor and loser
  // so no mid-air warhead detonates after peace and re-triggers war!
  const deletedStrikeIds = new Set<string>();
  for (const [sid, stk] of Object.entries(state.strikes)) {
    const betweenPair =
      (stk.actorId === victor.id && stk.targetNationId === loser.id) ||
      (stk.actorId === loser.id && stk.targetNationId === victor.id);
    if (betweenPair) {
      deletedStrikeIds.add(sid);
      delete state.strikes[sid];
    }
  }
  if (deletedStrikeIds.size > 0) {
    for (const [sid, stk] of Object.entries(state.strikes)) {
      if (stk.targetStrikeId && deletedStrikeIds.has(stk.targetStrikeId)) {
        delete state.strikes[sid];
      }
    }
  }

  // Disengage units & clear active city sieges between the belligerents
  for (const city of Object.values(state.cities)) {
    if (
      (city.controllerId === victor.id && city.siegeAttackerId === loser.id) ||
      (city.controllerId === loser.id && city.siegeAttackerId === victor.id) ||
      city.countryId === victor.id ||
      city.countryId === loser.id
    ) {
      if (city.siegeAttackerId === victor.id || city.siegeAttackerId === loser.id) {
        city.siegeProgress = 0;
        city.siegeAttackerId = undefined;
        city.siegeWedgesMask = 0;
      }
    }
  }

  for (const unit of Object.values(state.units)) {
    if (unit.nationId !== victor.id && unit.nationId !== loser.id) continue;
    const otherId = unit.nationId === victor.id ? loser.id : victor.id;
    if (unit.engagedWithId) {
      const enemy = state.units[unit.engagedWithId];
      if (!enemy || enemy.nationId === otherId) {
        unit.engagedWithId = undefined;
      }
    }
    if (unit.targetUnitId && state.units[unit.targetUnitId]?.nationId === otherId) {
      unit.targetUnitId = undefined;
      unit.waypoints = [];
    }
    if (unit.targetCityId) {
      const tgtCity = state.cities[unit.targetCityId];
      if (tgtCity && (tgtCity.controllerId === otherId || tgtCity.countryId === otherId)) {
        unit.targetCityId = undefined;
        unit.waypoints = [];
      }
    }
    if (unit.posture === "ATTACK" || unit.posture === "FRONTLINE") {
      unit.posture = "HOLD";
    }
  }

  switch (settlement) {
    case "ANNEX": {
      // Restore any victor core cities that loser temporarily occupied
      for (const city of Object.values(state.cities)) {
        if (city.countryId === victor.id && city.controllerId === loser.id) {
          city.controllerId = victor.id;
          city.siegeProgress = 0;
          city.siegeAttackerId = undefined;
          city.siegeWedgesMask = 0;
        }
      }
      // Scrub loser's weights off victor's homeland occupationGrid if present
      const victorGrid = state.occupationGrids[victor.id];
      if (victorGrid) {
        if (victorGrid.weights[loser.id]) {
          const totalV = victorGrid.width * victorGrid.height;
          if (!victorGrid.weights[victor.id]) {
            victorGrid.weights[victor.id] = new Array<number>(totalV).fill(0);
          }
          for (let idx = 0; idx < totalV; idx++) {
            if (victorGrid.landMask[idx] === 1) {
              victorGrid.weights[victor.id][idx] += victorGrid.weights[loser.id][idx] ?? 0;
              victorGrid.weights[loser.id][idx] = 0;
            }
          }
        }
        const otherForeignOnVictor = victorGrid.factions.some(
          (fid) =>
            fid !== victor.id &&
            fid !== loser.id &&
            hasControlledCellsInOccupationGrid(state, fid, victor.id),
        );
        if (!otherForeignOnVictor) {
          delete state.occupationGrids[victor.id];
        } else {
          victorGrid.cachedContours = extractSmoothContours(state, victorGrid).map((c) => ({
            ...c,
            intensity: 0,
          }));
          victorGrid.dirty = false;
        }
      }

      ev.stance = "NEUTRAL";
      el.stance = "NEUTRAL";
      ev.conflictStartedDay = undefined;
      el.conflictStartedDay = undefined;
      ev.truceUntilTick = truceTicks;
      el.truceUntilTick = truceTicks;
      ev.tariffExtra = 0;
      el.tariffExtra = 0;
      ev.fundingSeparatists = false;
      el.fundingSeparatists = false;

      // ONLY annex the regions inside `loser` that `victor` actually occupies!
      // Full-country elimination ONLY occurs if `victor` physically occupies every city and >= 92% of `loser`'s land cells.
      const grid = state.occupationGrids[loser.id] ?? ensureOccupationGrid(state, loser.id);
      let capturedCells = 0;

      if (grid) {
        const total = grid.width * grid.height;
        if (!grid.factions.includes(victor.id)) grid.factions.push(victor.id);
        if (!grid.factions.includes(loser.id)) grid.factions.push(loser.id);
        if (!grid.weights[victor.id]) grid.weights[victor.id] = new Array<number>(total).fill(0);
        if (!grid.weights[loser.id]) grid.weights[loser.id] = new Array<number>(total).fill(0);

        const dLon = (grid.maxLon - grid.minLon) / grid.width;
        const dLat = (grid.maxLat - grid.minLat) / grid.height;

        // Ensure cells directly beneath victor ground maneuver units inside loser's borders count as occupied
        for (const u of Object.values(state.units)) {
          if (u.nationId !== victor.id || u.hp <= 0) continue;
          if (u.type !== "MECH_ARMOR" && u.type !== "SPEC_OPS") continue;
          if (
            u.pos.lon < grid.minLon ||
            u.pos.lon > grid.maxLon ||
            u.pos.lat < grid.minLat ||
            u.pos.lat > grid.maxLat
          ) {
            continue;
          }
          for (let y = 0; y < grid.height; y++) {
            const cLat = grid.minLat + (y + 0.5) * dLat;
            for (let x = 0; x < grid.width; x++) {
              const idx = y * grid.width + x;
              if (grid.landMask[idx] !== 1) continue;
              const cLon = grid.minLon + (x + 0.5) * dLon;
              if (haversineKm(u.pos, { lon: cLon, lat: cLat }) <= 48) {
                grid.weights[victor.id][idx] = Math.max(grid.weights[victor.id][idx], 0.55);
              }
            }
          }
        }

        // Ensure cells around loser cities already captured by victor are stamped into the annexed region
        for (const city of Object.values(state.cities)) {
          if (city.countryId !== loser.id || city.controllerId !== victor.id) continue;
          for (let y = 0; y < grid.height; y++) {
            const cLat = grid.minLat + (y + 0.5) * dLat;
            for (let x = 0; x < grid.width; x++) {
              const idx = y * grid.width + x;
              if (grid.landMask[idx] !== 1) continue;
              const cLon = grid.minLon + (x + 0.5) * dLon;
              if (haversineKm(city.pos, { lon: cLon, lat: cLat }) <= 48) {
                grid.weights[victor.id][idx] = Math.max(grid.weights[victor.id][idx], 0.65);
              }
            }
          }
        }

        for (let idx = 0; idx < total; idx++) {
          if (grid.landMask[idx] !== 1) continue;
          const wVictor = grid.weights[victor.id][idx] ?? 0;
          const wLoser = grid.weights[loser.id][idx] ?? 0;
          if (wVictor >= 0.42 && wVictor >= wLoser * 0.85) {
            for (const fid of grid.factions) {
              if (!grid.weights[fid]) grid.weights[fid] = new Array<number>(total).fill(0);
              grid.weights[fid][idx] = fid === victor.id ? 1.0 : 0.0;
            }
            capturedCells++;
          } else if (wVictor > 0) {
            grid.weights[loser.id][idx] = clamp(wLoser + wVictor, 0, 1);
            grid.weights[victor.id][idx] = 0;
          }
        }

        // Flip ONLY loser cities standing inside victor's annexed cells (or >= 55% besieged by victor)
        for (const city of Object.values(state.cities)) {
          if (city.countryId !== loser.id && city.controllerId !== loser.id) continue;
          if (city.controllerId === victor.id) continue;
          const cx = clamp(Math.floor((city.pos.lon - grid.minLon) / dLon), 0, grid.width - 1);
          const cy = clamp(Math.floor((city.pos.lat - grid.minLat) / dLat), 0, grid.height - 1);
          const cellOwnedByVictor = (grid.weights[victor.id][cy * grid.width + cx] ?? 0) >= 0.5;
          if (
            cellOwnedByVictor ||
            (city.siegeAttackerId === victor.id && city.siegeProgress >= 0.55)
          ) {
            city.controllerId = victor.id;
            city.siegeProgress = 0;
            city.siegeAttackerId = undefined;
            city.siegeWedgesMask = 0;
          }
        }
      }

      const remainingLoserCities = Object.values(state.cities).filter(
        (c) => c.controllerId === loser.id,
      ).length;
      // When victor captures 100% of loser's cities and annexes, cleanly annex the entire country
      // so zero 0-city wilderness slivers remain; otherwise annex ONLY the occupied regions!
      const fullAnnex = remainingLoserCities === 0;

      if (fullAnnex) {
        for (const city of Object.values(state.cities)) {
          if (city.countryId === loser.id || city.controllerId === loser.id) {
            city.controllerId = victor.id;
            city.siegeProgress = 0;
            city.siegeAttackerId = undefined;
            city.siegeWedgesMask = 0;
          }
        }
        loser.alive = false;
        for (const [uid, unit] of Object.entries(state.units)) {
          if (unit.nationId === loser.id && !unit.isInsurgent) {
            delete state.units[uid];
          }
        }
        delete state.occupationGrids[loser.id];
      } else if (grid) {
        if (capturedCells > 0) {
          grid.cachedContours = extractSmoothContours(state, grid).map((c) => ({
            ...c,
            intensity: 0,
          }));
          grid.dirty = false;
        } else {
          const anyOtherForeign = grid.factions.some(
            (fid) =>
              fid !== loser.id &&
              fid !== victor.id &&
              hasControlledCellsInOccupationGrid(state, fid, loser.id),
          );
          if (!anyOtherForeign) {
            delete state.occupationGrids[loser.id];
          }
        }
      }

      const holdsAnyTerritory =
        fullAnnex ||
        capturedCells > 0 ||
        Object.values(state.cities).some(
          (c) => c.countryId === loser.id && c.controllerId === victor.id,
        ) ||
        hasControlledCellsInOccupationGrid(state, victor.id, loser.id);

      if (holdsAnyTerritory) {
        const prevOcc: OccupationRecord | undefined = victor.occupations[loser.id];
        victor.occupations[loser.id] = {
          originalOwnerId: loser.id,
          occupierId: victor.id,
          law: prevOcc?.law ?? "LOCAL_AUTONOMY",
          resistance: clamp(Math.min(35, prevOcc?.resistance ?? 24), 0, 100),
          compliance: Math.max(18, prevOcc?.compliance ?? 18),
          garrisonFulfillment: prevOcc?.garrisonFulfillment ?? 1,
          highResistanceDays: 0,
          inExile: false,
        };
      } else {
        delete victor.occupations[loser.id];
      }
      delete loser.occupations[victor.id];

      addWorldInfamyAndOpinionShift(state, victor.id, 18, -18, {
        scope: "ANNEXATION",
        targetId: loser.id,
      });
      addGlobalEscalation(
        state,
        loser.isMajor ? 10 : 5,
        victor.id,
        getNationFocusPos(state, loser.id),
        fullAnnex
          ? `[CONFLICT] ANNEXATION TREATY: ${victor.name.toUpperCase()} FULLY ANNEXES ${loser.name.toUpperCase()}`
          : `[CONFLICT] BORDER TREATY: ${victor.name.toUpperCase()} ANNEXES OCCUPIED ${loser.name.toUpperCase()} REGIONS (4-YEAR TRUCE)`,
      );
      break;
    }

    case "PUPPET": {
      for (const city of Object.values(state.cities)) {
        if (city.countryId === loser.id) {
          city.controllerId = loser.id;
        } else if (city.countryId === victor.id && city.controllerId === loser.id) {
          city.controllerId = victor.id;
        }
      }

      loser.alive = true;
      loser.puppetOf = victor.id;
      loser.bloc = victor.bloc;
      loser.regimeType = victor.regimeType;
      loser.alignX = victor.alignX;
      loser.alignY = victor.alignY;
      loser.warExhaustion = Math.min(loser.warExhaustion, 20);
      loser.stability = Math.max(46, loser.stability);

      delete victor.occupations[loser.id];
      delete loser.occupations[victor.id];
      delete state.occupationGrids[loser.id];
      delete state.occupationGrids[victor.id];

      ev.stance = "ALLY";
      el.stance = "ALLY";
      ev.relation = 78;
      el.relation = 78;
      ev.threat = 0;
      el.threat = 0;
      ev.tariffExtra = 0;
      el.tariffExtra = 0;
      ev.guarantee = true;
      el.guarantee = true;
      ev.fundingOpposition = false;
      el.fundingOpposition = false;
      ev.fundingSeparatists = false;
      el.fundingSeparatists = false;
      ev.truceUntilTick = truceTicks;
      el.truceUntilTick = truceTicks;
      ev.conflictStartedDay = undefined;
      el.conflictStartedDay = undefined;

      addWorldInfamyAndOpinionShift(state, victor.id, 18, -18, {
        scope: "ANNEXATION",
        targetId: loser.id,
      });
      addGlobalEscalation(
        state,
        loser.isMajor ? 8 : 3.5,
        victor.id,
        getNationFocusPos(state, loser.id),
        `[WIRE] CLIENT REGIME INSTALLED: ${loser.name.toUpperCase()} ALIGNED UNDER ${victor.name.toUpperCase()} TUTELAGE`,
      );
      break;
    }

    case "REPARATIONS_DMZ": {
      for (const city of Object.values(state.cities)) {
        if (city.countryId === loser.id && city.controllerId === victor.id) {
          city.controllerId = loser.id;
        } else if (city.countryId === victor.id && city.controllerId === loser.id) {
          city.controllerId = victor.id;
        }
      }
      delete victor.occupations[loser.id];
      delete loser.occupations[victor.id];
      delete state.occupationGrids[loser.id];
      delete state.occupationGrids[victor.id];

      const reparationsB = Math.round(
        clamp(loser.gdpB * 0.08 + Math.max(0, loser.treasuryB * 0.35), 10, 450),
      );
      if (loser.treasuryB >= reparationsB) {
        loser.treasuryB -= reparationsB;
      } else {
        const rem = reparationsB - Math.max(0, loser.treasuryB);
        loser.treasuryB = 0;
        loser.debtB += rem;
      }
      victor.treasuryB += reparationsB;

      const pactResource = pickBestResourceForPact(loser);
      ev.stance = "NEUTRAL";
      el.stance = "NEUTRAL";
      ev.conflictStartedDay = undefined;
      el.conflictStartedDay = undefined;
      ev.resourcePact = pactResource;
      el.resourcePact = pactResource;
      ev.tariffExtra = 0;
      el.tariffExtra = 0;
      ev.truceUntilTick = truceTicks;
      el.truceUntilTick = truceTicks;

      loser.mobilizationTier = 0;
      loser.milSpendShare = Math.min(loser.milSpendShare, 0.025);

      addWorldInfamyAndOpinionShift(state, victor.id, -8, 12, {
        scope: "PEACEFUL_DEESCALATION",
        targetId: loser.id,
      });
      addGlobalEscalation(
        state,
        -3,
        victor.id,
        getNationFocusPos(state, loser.id),
        `[MARKET] PEACE & REPARATIONS: ${loser.name.toUpperCase()} TRANSFERS $${reparationsB}B & ${pactResource} CONCESSIONS TO ${victor.name.toUpperCase()}`,
      );
      break;
    }

    case "CEASEFIRE_FREEZE": {
      ev.stance = "NEUTRAL";
      el.stance = "NEUTRAL";
      ev.conflictStartedDay = undefined;
      el.conflictStartedDay = undefined;
      clearHostilitiesBorderBaseline(state, victor.id, loser.id);
      ev.truceUntilTick = truceTicks;
      el.truceUntilTick = truceTicks;

      freezeBilateralFrontlineBorders(state, victor.id, loser.id);

      addWorldInfamyAndOpinionShift(state, victor.id, -8, 12, {
        scope: "PEACEFUL_DEESCALATION",
        targetId: loser.id,
      });
      addGlobalEscalation(
        state,
        -5,
        victor.id,
        getNationFocusPos(state, loser.id),
        `[WIRE] ARMISTICE SIGNED: FRONTLINES FROZEN BETWEEN ${victor.name.toUpperCase()} AND ${loser.name.toUpperCase()}`,
      );
      break;
    }
  }

  syncOccupationRecords(state);
  repatriateStrandedUnits(state);
}

/**
 * Crystallizes and settles any territory physically held along the frontline between `aId` and `bId`
 * when a Border Ceasefire or Armistice Freeze takes effect, shifting the map border to the new
 * line of control (`cachedContours` with `intensity: 0`) and updating city & occupation records.
 */
function freezeBilateralFrontlineBorders(state: GameState, aId: NationId, bId: NationId): void {
  const pairs: ReadonlyArray<readonly [NationId, NationId]> = [
    [aId, bId],
    [bId, aId],
  ];

  for (const [hostCid, occCid] of pairs) {
    const occupierUnitsInHost = Object.values(state.units).filter(
      (u) =>
        u.hp > 0 &&
        !u.atSea &&
        u.nationId === occCid &&
        (u.type === "MECH_ARMOR" || u.type === "SPEC_OPS") &&
        getCountryAtPoint(u.pos) === hostCid,
    );
    const occupierCitiesInHost = Object.values(state.cities).filter(
      (c) => c.countryId === hostCid && c.controllerId === occCid,
    );

    if (
      !state.occupationGrids[hostCid] &&
      occupierUnitsInHost.length === 0 &&
      occupierCitiesInHost.length === 0
    ) {
      continue;
    }

    const grid = state.occupationGrids[hostCid] ?? ensureOccupationGrid(state, hostCid);
    if (!grid) continue;

    const total = grid.width * grid.height;
    if (!grid.factions.includes(hostCid)) grid.factions.push(hostCid);
    if (!grid.factions.includes(occCid)) grid.factions.push(occCid);
    if (!grid.weights[hostCid]) grid.weights[hostCid] = new Array<number>(total).fill(0);
    if (!grid.weights[occCid]) grid.weights[occCid] = new Array<number>(total).fill(0);

    const dLon = (grid.maxLon - grid.minLon) / grid.width;
    const dLat = (grid.maxLat - grid.minLat) / grid.height;

    // Stamp cells directly beneath occupier's ground maneuver units standing inside `hostCid`
    for (const u of occupierUnitsInHost) {
      for (let y = 0; y < grid.height; y++) {
        const cLat = grid.minLat + (y + 0.5) * dLat;
        if (Math.abs(cLat - u.pos.lat) > 0.55) continue;
        for (let x = 0; x < grid.width; x++) {
          const idx = y * grid.width + x;
          if (grid.landMask[idx] !== 1) continue;
          const cLon = grid.minLon + (x + 0.5) * dLon;
          if (haversineKm(u.pos, { lon: cLon, lat: cLat }) <= 46) {
            grid.weights[occCid][idx] = Math.max(grid.weights[occCid][idx], 0.55);
          }
        }
      }
    }

    // Stamp cells around any `hostCid` cities already controlled by `occCid`
    for (const city of occupierCitiesInHost) {
      for (let y = 0; y < grid.height; y++) {
        const cLat = grid.minLat + (y + 0.5) * dLat;
        if (Math.abs(cLat - city.pos.lat) > 0.55) continue;
        for (let x = 0; x < grid.width; x++) {
          const idx = y * grid.width + x;
          if (grid.landMask[idx] !== 1) continue;
          const cLon = grid.minLon + (x + 0.5) * dLon;
          if (haversineKm(city.pos, { lon: cLon, lat: cLat }) <= 46) {
            grid.weights[occCid][idx] = Math.max(grid.weights[occCid][idx], 0.65);
          }
        }
      }
    }

    let capturedCells = 0;
    for (let idx = 0; idx < total; idx++) {
      if (grid.landMask[idx] !== 1) continue;
      const wOcc = grid.weights[occCid][idx] ?? 0;
      const wHost = grid.weights[hostCid][idx] ?? 0;

      // Leave cells dominated by an unrelated third faction untouched
      let thirdDominates = false;
      for (const fid of grid.factions) {
        if (fid === hostCid || fid === occCid) continue;
        if ((grid.weights[fid]?.[idx] ?? 0) > Math.max(wOcc, wHost)) {
          thirdDominates = true;
          break;
        }
      }
      if (thirdDominates) continue;

      if (wOcc >= 0.42 && wOcc >= wHost * 0.85) {
        for (const fid of grid.factions) {
          if (!grid.weights[fid]) grid.weights[fid] = new Array<number>(total).fill(0);
          grid.weights[fid][idx] = fid === occCid ? 1.0 : 0.0;
        }
        capturedCells += 1;
      } else if (wOcc > 0) {
        grid.weights[hostCid][idx] = clamp(wHost + wOcc, 0, 1);
        grid.weights[occCid][idx] = 0;
      }
    }

    // Flip `hostCid` cities standing inside cells now settled for `occCid`
    for (const city of Object.values(state.cities)) {
      if (city.countryId !== hostCid || city.controllerId === occCid) continue;
      if (city.controllerId !== hostCid) continue;
      const cx = clamp(Math.floor((city.pos.lon - grid.minLon) / dLon), 0, grid.width - 1);
      const cy = clamp(Math.floor((city.pos.lat - grid.minLat) / dLat), 0, grid.height - 1);
      if ((grid.weights[occCid][cy * grid.width + cx] ?? 0) >= 0.5) {
        city.controllerId = occCid;
        city.siegeProgress = 0;
        city.siegeAttackerId = undefined;
        city.siegeWedgesMask = 0;
      }
    }

    const anyForeignHeld =
      capturedCells > 0 ||
      grid.factions.some(
        (fid) => fid !== hostCid && hasControlledCellsInOccupationGrid(state, fid, hostCid),
      );
    if (anyForeignHeld) {
      grid.cachedContours = extractSmoothContours(state, grid).map((c) =>
        !areHostileOrAtWar(state, hostCid, c.occupierId) ? { ...c, intensity: 0 } : c,
      );
      grid.dirty = false;
    } else {
      delete state.occupationGrids[hostCid];
    }
  }

  syncOccupationRecords(state);
}

/**
 * Restores pre-war sovereign borders between `aId` and `bId`: returns any mutually occupied cities
 * and occupationGrid cells to their original sovereign owners and withdraws forces behind home borders.
 */
export function restoreOriginalSovereignBorders(
  state: GameState,
  aId: NationId,
  bId: NationId,
): void {
  const pairs: ReadonlyArray<readonly [NationId, NationId]> = [
    [aId, bId],
    [bId, aId],
  ];

  for (const [hostCid, occCid] of pairs) {
    for (const city of Object.values(state.cities)) {
      if (city.countryId === hostCid && city.controllerId === occCid) {
        city.controllerId = hostCid;
        city.siegeProgress = 0;
        city.siegeAttackerId = undefined;
        city.siegeWedgesMask = 0;
      }
    }

    const grid = state.occupationGrids[hostCid];
    if (grid) {
      const total = grid.width * grid.height;
      if (grid.weights[occCid]) {
        if (!grid.weights[hostCid]) {
          grid.weights[hostCid] = new Array<number>(total).fill(0);
        }
        for (let idx = 0; idx < total; idx++) {
          if (grid.landMask[idx] === 1) {
            grid.weights[hostCid][idx] = clamp(
              (grid.weights[hostCid][idx] ?? 0) + (grid.weights[occCid][idx] ?? 0),
              0,
              1,
            );
            grid.weights[occCid][idx] = 0;
          }
        }
      }

      const otherForeignRemains = grid.factions.some(
        (fid) =>
          fid !== hostCid &&
          fid !== occCid &&
          hasControlledCellsInOccupationGrid(state, fid, hostCid),
      );
      if (otherForeignRemains) {
        grid.cachedContours = extractSmoothContours(state, grid).map((c) =>
          !areHostileOrAtWar(state, hostCid, c.occupierId) ? { ...c, intensity: 0 } : c,
        );
        grid.dirty = false;
      } else {
        delete state.occupationGrids[hostCid];
      }
    }

    if (state.nations[occCid]?.occupations[hostCid]) {
      delete state.nations[occCid].occupations[hostCid];
    }
  }

  syncOccupationRecords(state);
}

/**
 * Applies an accepted bilateral ceasefire (either shifting/retaining occupied frontline territory
 * or withdrawing to restore original sovereign borders) and sets the bilateral truce period.
 */
export function applyAcceptedCeasefire(
  state: GameState,
  proposerId: NationId,
  receiverId: NationId,
  terms: CeasefireTerms,
): void {
  const proposer = state.nations[proposerId];
  const receiver = state.nations[receiverId];
  if (!proposer || !receiver || !areHostileOrAtWar(state, proposerId, receiverId)) return;

  const wasFullWar = areAtFullWar(state, proposerId, receiverId);
  const e1 = ensureEdge(state, proposerId, receiverId);
  const e2 = ensureEdge(state, receiverId, proposerId);
  const nextStance: DiploStance =
    e1.tariffExtra > 0 || e2.tariffExtra > 0 ? "RIVAL_TARIFFED" : "NEUTRAL";
  const truceDays = wasFullWar ? PEACE_TRUCE_DAYS : 180;
  const truceTick = state.tick + truceDays * TICKS_PER_DAY;

  e1.stance = nextStance;
  e2.stance = nextStance;
  e1.conflictStartedDay = undefined;
  e2.conflictStartedDay = undefined;
  clearHostilitiesBorderBaseline(state, proposerId, receiverId);
  e1.truceUntilTick = Math.max(e1.truceUntilTick, truceTick);
  e2.truceUntilTick = Math.max(e2.truceUntilTick, truceTick);
  e1.threat = clamp(e1.threat - 10, 0, 100);
  e2.threat = clamp(e2.threat - 12, 0, 100);

  // Remove any pending peace deal between this pair
  state.pendingPeaceDeals = state.pendingPeaceDeals.filter(
    (d) =>
      !(
        (d.victorId === proposerId && d.loserId === receiverId) ||
        (d.victorId === receiverId && d.loserId === proposerId)
      ),
  );

  if (terms === "RESTORE_BORDERS") {
    restoreOriginalSovereignBorders(state, proposerId, receiverId);
    disengageBilateralForces(state, proposerId, receiverId);
  } else {
    freezeBilateralFrontlineBorders(state, proposerId, receiverId);
    disengageBilateralForces(state, proposerId, receiverId);
  }

  addWorldInfamyAndOpinionShift(state, proposerId, -8, 12, {
    scope: "PEACEFUL_DEESCALATION",
    targetId: receiverId,
  });
  const truceLabel = wasFullWar ? "4-YEAR TRUCE" : "180-DAY TRUCE";
  const headline =
    terms === "RESTORE_BORDERS"
      ? `[WIRE] CEASEFIRE & WITHDRAWAL: ${proposer.name.toUpperCase()} AND ${receiver.name.toUpperCase()} RESTORE ORIGINAL BORDERS (${truceLabel})`
      : `[WIRE] CEASEFIRE AGREED: ${proposer.name.toUpperCase()} AND ${receiver.name.toUpperCase()} FREEZE SHIFTED BORDERS (${truceLabel})`;
  addGlobalEscalation(
    state,
    -6,
    proposerId,
    getNationFocusPos(state, receiverId),
    headline,
  );
}

/**
 * Daily check allowing AI nations that are losing ground or suffering heavy war exhaustion against
 * the player (e.g. Russia pushed back by Ukraine) to offer a ceasefire (typically Restore Original Borders),
 * gated by a strict 75-day per-nation anti-spam cooldown!
 */
function stepAICeasefireProposalsToPlayer(state: GameState): void {
  const playerId = state.playerNationId;
  const player = state.nations[playerId];
  if (!player?.alive) return;

  // Never stack on top of an open peace deal or another ceasefire proposal popup
  if (
    state.pendingPeaceDeals.some((d) => d.victorId === playerId || d.loserId === playerId) ||
    state.activeEvents.some(
      (ev) =>
        ev.targetNationId === playerId &&
        (ev.eventId === "DIPLO_PROPOSAL_CEASEFIRE" || ev.eventId === "CEASEFIRE_REJECTED_RESPONSE"),
    )
  ) {
    return;
  }

  const lastGlobalDay = Number(state.worldFlags.last_ai_ceasefire_offer_day ?? -999);
  if (state.day - lastGlobalDay < 30) return;

  for (const aiNat of Object.values(state.nations)) {
    if (!aiNat.alive || aiNat.id === playerId) continue;
    if (!areHostileOrAtWar(state, aiNat.id, playerId)) continue;

    const cdKey = `ceasefire_offered_${playerId}`;
    const cdFlag = aiNat.flags[cdKey];
    if (cdFlag?.value && (cdFlag.expiresOnDay === undefined || state.day < cdFlag.expiresOnDay)) {
      continue;
    }

    const eAi = aiNat.relations[playerId];
    const ePl = player.relations[aiNat.id];
    const isFullWar = areAtFullWar(state, aiNat.id, playerId);
    const startedDay = Math.min(
      eAi?.conflictStartedDay ?? state.day,
      ePl?.conflictStartedDay ?? state.day,
    );
    const conflictDays = isFullWar
      ? Math.max(16, state.day - startedDay)
      : Math.max(0, state.day - startedDay);
    if (conflictDays < 14) continue;

    const aiPower = computeCeasefireMilitaryPower(state, aiNat.id, playerId);
    const playerPower = computeCeasefireMilitaryPower(state, playerId, aiNat.id);
    const playerHoldsOfAi = computeOccupiedTerritoryShare(state, aiNat.id, playerId);
    const aiHoldsOfPlayer = computeOccupiedTerritoryShare(state, playerId, aiNat.id);

    // Detect when AI is losing ground, losing its occupation (e.g. Russia pushed back in Donbas), or exhausted
    const russiaLosingInUkraine =
      aiNat.id === "RUS" &&
      playerId === "UKR" &&
      (aiHoldsOfPlayer <= 0.11 || playerHoldsOfAi >= 0.018 || aiNat.warExhaustion >= 32);
    const losingHomeland =
      playerHoldsOfAi >= 0.018 && (aiPower <= playerPower * 1.25 || aiNat.warExhaustion >= 24);
    const highFatigue = aiNat.warExhaustion >= 36 || aiNat.stability < 35;
    const boggedDownOccupation =
      aiHoldsOfPlayer > 0.008 && playerPower >= aiPower * 0.9 && aiNat.warExhaustion >= 22;

    if (!russiaLosingInUkraine && !losingHomeland && !highFatigue && !boggedDownOccupation) {
      continue;
    }

    // Lock 75-day anti-spam cooldown immediately upon sending offer
    aiNat.flags[cdKey] = {
      value: true,
      setOnDay: state.day,
      expiresOnDay: state.day + 75,
    };
    state.worldFlags.last_ai_ceasefire_offer_day = state.day;

    const truceBadge = isFullWar ? "4-Year Truce" : "180-Day Truce";
    state.activeEvents.push({
      uid: `evt_ai_cf_${aiNat.id}_${state.tick}`,
      eventId: "DIPLO_PROPOSAL_CEASEFIRE",
      targetNationId: playerId,
      counterpartyId: aiNat.id,
      title: `${aiNat.name} Offers Ceasefire — Restore Borders`,
      description: `Facing mounting losses on the front, ${aiNat.name} proposes an immediate ceasefire and mutual withdrawal restoring original sovereign borders.`,
      category: "GEOPOLITICS",
      urgency: "MAJOR",
      createdDay: state.day,
      expiresDay: state.day + 6,
      defaultOptionId: "DECLINE_CEASEFIRE",
      options: [
        {
          id: "ACCEPT_CEASEFIRE",
          label: "Accept — Restore Original Borders",
          subtext: `End hostilities with ${aiNat.name} and restore pre-war sovereign borders.`,
          badges: [
            { text: "Original Borders Restored", tone: "positive" },
            { text: truceBadge, tone: "neutral" },
          ],
        },
        {
          id: "DECLINE_CEASEFIRE",
          label: "Reject — Press the Offensive",
          subtext: `Refuse ${aiNat.name}'s ceasefire offer and continue military operations.`,
          badges: [{ text: "Continue Conflict", tone: "warning" }],
        },
      ],
      context: { senderId: aiNat.id, terms: "RESTORE_BORDERS" },
    });
    break;
  }
}

function disengageBilateralForces(state: GameState, aId: NationId, bId: NationId): void {
  for (const city of Object.values(state.cities)) {
    if (
      (city.controllerId === aId && city.siegeAttackerId === bId) ||
      (city.controllerId === bId && city.siegeAttackerId === aId)
    ) {
      city.siegeProgress = 0;
      city.siegeAttackerId = undefined;
      city.siegeWedgesMask = 0;
    }
  }
  for (const unit of Object.values(state.units)) {
    if (unit.nationId !== aId && unit.nationId !== bId) continue;
    const otherId = unit.nationId === aId ? bId : aId;
    if (unit.engagedWithId && state.units[unit.engagedWithId]?.nationId === otherId) {
      unit.engagedWithId = undefined;
    }
    if (unit.targetUnitId && state.units[unit.targetUnitId]?.nationId === otherId) {
      unit.targetUnitId = undefined;
      unit.waypoints = [];
    }
    if (unit.targetCityId) {
      const tc = state.cities[unit.targetCityId];
      if (tc && (tc.controllerId === otherId || tc.countryId === otherId)) {
        unit.targetCityId = undefined;
        unit.waypoints = [];
      }
    }
    if (unit.posture === "ATTACK" && !isNationInAnyConflict(state, unit.nationId)) {
      unit.posture = "HOLD";
    }
  }
  repatriateStrandedUnits(state);
}

function pickVolunteerFrontlineDeployPos(
  state: GameState,
  targetId: NationId,
  domain: UnitDomain,
): GeoPoint {
  if (!isNationInAnyConflict(state, targetId)) {
    return pickUnitDeployPosition(state, targetId, undefined, domain);
  }

  const hostilePoints: GeoPoint[] = [];
  const frontlinePoints: GeoPoint[] = [];

  for (const u of Object.values(state.units)) {
    if (u.hp <= 0) continue;
    if (areHostileOrAtWar(state, targetId, u.nationId)) {
      hostilePoints.push(u.pos);
    }
  }

  for (const grid of Object.values(state.occupationGrids)) {
    for (const snap of grid.cachedContours) {
      const targetIsOwner =
        grid.countryId === targetId && areHostileOrAtWar(state, targetId, snap.occupierId);
      const targetIsOccupier =
        snap.occupierId === targetId && areHostileOrAtWar(state, targetId, grid.countryId);
      if (!targetIsOwner && !targetIsOccupier) continue;
      for (const fl of snap.frontlines) {
        if (fl.length === 0) continue;
        const mid = fl[Math.floor(fl.length / 2)];
        frontlinePoints.push(mid);
        hostilePoints.push(mid);
        if (fl.length >= 3) {
          frontlinePoints.push(fl[0], fl[fl.length - 1]);
        }
      }
    }
  }

  if (hostilePoints.length === 0) {
    for (const other of Object.values(state.nations)) {
      if (!other.alive || other.id === targetId) continue;
      if (!areHostileOrAtWar(state, targetId, other.id)) continue;
      const chains = computeLiveBilateralBorderChains(state, targetId, other.id);
      if (chains.length > 0 && chains[0].length > 0) {
        for (const ch of chains) {
          const mid = ch[Math.floor(ch.length / 2)];
          frontlinePoints.push(mid);
          hostilePoints.push(mid);
        }
      } else {
        hostilePoints.push(getNationFocusPos(state, other.id));
      }
    }
  }

  if (hostilePoints.length === 0) {
    return pickUnitDeployPosition(state, targetId, undefined, domain);
  }

  const friendlyCities = Object.values(state.cities).filter((c) => c.controllerId === targetId);

  if (domain === "NAVAL") {
    let bestOcean: GeoPoint | undefined;
    let bestDist = Infinity;
    for (const city of friendlyCities) {
      const oceanPt = snapToNearestOcean(city.pos, 28);
      if (!oceanPt) continue;
      let minD = Infinity;
      for (const hp of hostilePoints) {
        const d = haversineKm(oceanPt, hp);
        if (d < minD) minD = d;
      }
      if (minD < bestDist) {
        bestDist = minD;
        bestOcean = oceanPt;
      }
    }
    return bestOcean ?? pickUnitDeployPosition(state, targetId, undefined, domain);
  }

  let bestCity: CityState | undefined;
  let bestThreatScore = Infinity;
  let nearestThreatToBestCity: GeoPoint | undefined;

  for (const city of friendlyCities) {
    if (!canLandUnitEnterPoint(state, targetId, city.pos, city.countryId)) continue;
    let minD = Infinity;
    let closestPt: GeoPoint | undefined;
    for (const hp of hostilePoints) {
      const d = haversineKm(city.pos, hp);
      if (d < minD) {
        minD = d;
        closestPt = hp;
      }
    }
    const threatScore = minD - city.siegeProgress * 500;
    if (threatScore < bestThreatScore) {
      bestThreatScore = threatScore;
      bestCity = city;
      nearestThreatToBestCity = closestPt;
    }
  }

  if (!bestCity) {
    return pickUnitDeployPosition(state, targetId, undefined, domain);
  }

  // If there is an active frontline near bestCity, try deploying just behind the friendly side of the frontline
  if (domain === "GROUND" && frontlinePoints.length > 0) {
    let closestFront: GeoPoint | undefined;
    let closestFrontDist = Infinity;
    for (const fp of frontlinePoints) {
      const d = haversineKm(bestCity.pos, fp);
      if (d < closestFrontDist) {
        closestFrontDist = d;
        closestFront = fp;
      }
    }
    if (closestFront && closestFrontDist <= 650 && closestFrontDist > 20) {
      const backBrng = bearingRad(closestFront, bestCity.pos);
      const jitterRad = (nextRandom(state.rngState) - 0.5) * 0.9;
      const frontCand = destinationGeo(
        closestFront,
        backBrng + jitterRad,
        24 + nextRandom(state.rngState) * 18,
      );
      const snappedFront = snapToNearestPermittedLand(state, targetId, frontCand, 16);
      if (snappedFront) {
        const ctrl =
          getTerritoryControllerAt(state, snappedFront.point) ??
          getCountryAtPoint(snappedFront.point);
        if (ctrl === targetId || (ctrl && state.nations[ctrl]?.puppetOf === targetId)) {
          return snappedFront.point;
        }
      }
    }
  }

  const baseAngle = nearestThreatToBestCity
    ? bearingRad(bestCity.pos, nearestThreatToBestCity) + (nextRandom(state.rngState) - 0.5) * 1.1
    : nextRandom(state.rngState) * Math.PI * 2;
  const cand = destinationGeo(bestCity.pos, baseAngle, 14 + nextRandom(state.rngState) * 14);
  const snapped =
    snapToNearestPermittedLand(state, targetId, cand, 14) ??
    snapToNearestPermittedLand(state, targetId, bestCity.pos, 16);
  return snapped ? snapped.point : bestCity.pos;
}

export function executeDiploCommand(
  state: GameState,
  actorId: NationId,
  cmd: Extract<
    GameCommand,
    {
      type:
        | "DIPLO_ACTION"
        | "SET_OCCUPATION_LAW"
        | "RESOLVE_PEACE_DEAL"
        | "SET_DEFCON"
        | "TOGGLE_CHOKEPOINT_DISRUPTION";
    }
  >,
): void {
  const actor = state.nations[actorId];
  if (!actor || !actor.alive) return;
  const isHuman = actorId === state.playerNationId;

  if (cmd.type === "SET_DEFCON") {
    const elig = checkNationDefconEligibility(state, actorId, cmd.level);
    if (!elig.ok) return;
    if (getNationDefcon(actor) === cmd.level && actor.defcon === cmd.level) return;

    const prevWorldDefcon = getWorldHighestNuclearDefcon(state);
    actor.defcon = cmd.level;
    if (cmd.level > 1) {
      actor.nuclearAuthorized = false;
    }
    state.defcon = getWorldHighestNuclearDefcon(state);

    pushNewsWire(
      state,
      "DEFCON",
      `${actor.name} sets nuclear readiness to DEFCON ${cmd.level}.`,
      actorId,
      getNationFocusPos(state, actorId),
    );

    if (cmd.level <= 2 && cmd.level < prevWorldDefcon) {
      const player = state.nations[state.playerNationId];
      const playerDefcon = getNationDefcon(player);
      if (
        actorId !== state.playerNationId &&
        hasNuclearArsenal(player) &&
        playerDefcon > cmd.level
      ) {
        // Keep at most ONE clean DEFCON_PEER_ESCALATION popup active (replacing any milder level)
        const existingIdx = state.activeEvents.findIndex(
          (ev) => ev.eventId === "DEFCON_PEER_ESCALATION",
        );
        if (existingIdx !== -1) {
          const existingLv = Number(state.activeEvents[existingIdx].context?.["level"] ?? 5);
          if (existingLv <= cmd.level) return;
          state.activeEvents.splice(existingIdx, 1);
        }

        state.activeEvents.push({
          uid: `evt_defcon_peer_${actorId}_${cmd.level}_${state.tick}`,
          eventId: "DEFCON_PEER_ESCALATION",
          targetNationId: state.playerNationId,
          counterpartyId: actorId,
          title: `${actor.name} Elevates to DEFCON ${cmd.level}`,
          description: `${actor.name} has placed its strategic nuclear arsenal on DEFCON ${cmd.level} readiness. Strategic Command requests immediate posture orders.`,
          category: "NUCLEAR",
          urgency: "CRISIS_COUNTDOWN",
          createdDay: state.day,
          expiresDay: state.day + 3,
          defaultOptionId: "HOLD_DEFCON",
          options: [
            {
              id: "MATCH_DEFCON",
              label: `Match DEFCON ${cmd.level}`,
              subtext:
                cmd.level === 1
                  ? "Elevate strategic nuclear triad to DEFCON 1 and unlock nuclear release authority."
                  : "Elevate strategic nuclear forces to DEFCON 2 high readiness.",
              badges: [
                {
                  text: cmd.level === 1 ? "DEFCON 1 · Nukes Unlocked" : "DEFCON 2 Readiness",
                  tone: cmd.level === 1 ? "negative" : "warning",
                },
              ],
            },
            {
              id: "HOLD_DEFCON",
              label: `Hold DEFCON ${playerDefcon}`,
              subtext: "Maintain current strategic nuclear readiness and avoid escalatory mirroring.",
              badges: [{ text: `Stay at DEFCON ${playerDefcon}`, tone: "neutral" }],
            },
          ],
          context: { level: cmd.level, actorId },
        });
      }
    }
    return;
  }

  if (cmd.type === "TOGGLE_CHOKEPOINT_DISRUPTION") {
    const cp = state.chokepoints[cmd.chokepointId];
    if (!cp) return;

    cp.disruptors ??= [];
    if (cp.blockadedBy && !cp.disruptors.includes(cp.blockadedBy)) {
      cp.disruptors.push(cp.blockadedBy);
    }

    const currentlyActive = cp.disruptors.includes(actorId);
    const wantActive = cmd.active !== undefined ? cmd.active : !currentlyActive;
    if (wantActive === currentlyActive) {
      cp.blockadedBy = cp.disruptors[0];
      return;
    }

    if (!wantActive) {
      cp.disruptors = cp.disruptors.filter((id) => id !== actorId);
      cp.blockadedBy = cp.disruptors[0];
      if (cp.disruptors.length === 0) {
        const remainingShips = Object.values(state.units).some(
          (u) =>
            u.hp > 0 &&
            (u.type === "CARRIER_GROUP" || u.type === "MISSILE_SUB") &&
            cp.littorals.some((lit) => areHostileOrAtWar(state, u.nationId, lit)) &&
            haversineKm(u.pos, cp.pos) <= Math.max(460, Math.round(cp.radiusKm * 1.75)),
        );
        if (!remainingShips) {
          cp.disruption = Math.round(cp.disruption * 0.45 * 1000) / 1000;
          if (cp.disruption < 0.02) cp.disruption = 0;
        }
        if (cp.id === "HORMUZ") state.worldFlags.hormuz_closed = false;
        if (cp.id === "TAIWAN_STRAIT") state.worldFlags.taiwan_quarantine = false;
        if (cp.id === "BAB_EL_MANDEB") state.worldFlags.red_sea_crisis = false;
      }

      addWorldInfamyAndOpinionShift(state, actorId, -8, 12, {
        scope: "PEACEFUL_DEESCALATION",
      });
      addGlobalEscalation(
        state,
        -3,
        actorId,
        cp.pos,
        `[MARKET] ${actor.name} lifts maritime interdiction of ${cp.name} — commercial shipping resumes.`,
      );
      return;
    }

    // Turning disruption ON
    if (!isHuman) {
      const lifted = actor.flags[`cp_lifted_${cp.id}`];
      if (lifted?.value && (lifted.expiresOnDay === undefined || state.day < lifted.expiresOnDay)) {
        return;
      }
      if (countWarshipsInChokepointAoE(state, cp, actorId) < 1) {
        return;
      }
    } else {
      delete actor.flags[`cp_lifted_${cp.id}`];
    }

    cp.disruptors.push(actorId);
    cp.blockadedBy = cp.disruptors[0];

    const shipsInAoE = countWarshipsInChokepointAoE(state, cp, actorId);
    const shipDisruption =
      shipsInAoE >= 3 ? 0.9 : shipsInAoE === 2 ? 0.68 : shipsInAoE === 1 ? 0.38 : 0;
    cp.disruption = clamp(Math.max(cp.disruption, shipDisruption), 0, 0.95);

    for (const litId of cp.littorals) {
      if (litId === actorId || !state.nations[litId]?.alive || areAllied(state, actorId, litId)) {
        continue;
      }
      const litEdge = ensureEdge(state, litId, actorId);
      litEdge.threat = clamp(litEdge.threat + 16, 0, 100);
    }

    addWorldInfamyAndOpinionShift(state, actorId, 12, -16, {
      scope: "CHOKEPOINT_DISRUPTION",
      littorals: cp.littorals,
    });
    addGlobalEscalation(
      state,
      shipsInAoE > 0 ? 5 : 2,
      actorId,
      cp.pos,
      shipsInAoE > 0
        ? `[MARKET] ${actor.name} warships interdict shipping in ${cp.name} (${shipsInAoE} naval group${shipsInAoE > 1 ? "s" : ""} on station)!`
        : `[MARKET] ${actor.name} declares maritime interdiction zone in ${cp.name} (deploy warships to AoE to enforce blockade).`,
    );
    return;
  }

  if (cmd.type === "SET_OCCUPATION_LAW") {
    const existing = actor.occupations[cmd.occupiedNationId];
    if (existing) {
      existing.law = cmd.law;
      return;
    }
    const holdsAnyCity = Object.values(state.cities).some(
      (c) => c.controllerId === actorId && c.countryId === cmd.occupiedNationId,
    );
    if (holdsAnyCity && cmd.occupiedNationId !== actorId) {
      actor.occupations[cmd.occupiedNationId] = {
        originalOwnerId: cmd.occupiedNationId,
        occupierId: actorId,
        law: cmd.law,
        resistance: 25,
        compliance: 8,
        garrisonFulfillment: 1,
        highResistanceDays: 0,
        inExile: !Object.values(state.cities).some(
          (c) => c.controllerId === cmd.occupiedNationId,
        ),
      };
    }
    return;
  }

  if (cmd.type === "RESOLVE_PEACE_DEAL") {
    const idx = state.pendingPeaceDeals.findIndex((d) => d.id === cmd.peaceDealId);
    if (idx === -1) return;
    const deal = state.pendingPeaceDeals[idx];
    if (
      actorId !== deal.victorId &&
      actorId !== deal.loserId &&
      actorId !== state.playerNationId
    ) {
      return;
    }
    state.pendingPeaceDeals.splice(idx, 1);
    resolvePeaceDealInternal(state, deal, cmd.settlement);
    return;
  }

  // cmd.type === "DIPLO_ACTION"
  // Delegate DISRUPT_CHOKEPOINT directly to TOGGLE_CHOKEPOINT_DISRUPTION
  if (cmd.action === "DISRUPT_CHOKEPOINT") {
    let cp = cmd.chokepointId ? state.chokepoints[cmd.chokepointId] : undefined;
    if (!cp) {
      const refTarget =
        cmd.targetNationId && cmd.targetNationId !== actorId
          ? state.nations[cmd.targetNationId]
          : undefined;
      const refPos = getNationFocusPos(state, refTarget ? refTarget.id : actorId);
      let bestScore = Infinity;
      for (const cand of Object.values(state.chokepoints)) {
        const actorDisrupting =
          (cand.disruptors?.includes(actorId) ?? false) || cand.blockadedBy === actorId;
        const actorLit = cand.littorals.includes(actorId);
        const actorShipNear = countWarshipsInChokepointAoE(state, cand, actorId) > 0;
        const targetLitBonus = refTarget && cand.littorals.includes(refTarget.id) ? -2500 : 0;
        const score =
          haversineKm(refPos, cand.pos) +
          (actorDisrupting ? -3500 : 0) +
          (actorShipNear ? -2200 : 0) +
          (actorLit ? -1400 : 0) +
          targetLitBonus;
        if (score < bestScore) {
          bestScore = score;
          cp = cand;
        }
      }
    }
    if (!cp) return;
    executeDiploCommand(state, actorId, {
      type: "TOGGLE_CHOKEPOINT_DISRUPTION",
      chokepointId: cp.id,
    });
    return;
  }

  const targetId = cmd.targetNationId;
  if (targetId === actorId) return;
  const target = state.nations[targetId];
  if (!target || !target.alive) return;

  // Allow toggling off active proxy funding, security guarantees, or resource pacts for 0 PP
  const curEdge = getEdge(state, actorId, targetId);
  const targetCurEdge = getEdge(state, targetId, actorId);
  if (cmd.action === "FUND_OPPOSITION" && curEdge.fundingOpposition) {
    ensureEdge(state, actorId, targetId).fundingOpposition = false;
    return;
  }
  if (cmd.action === "FUND_SEPARATISTS" && curEdge.fundingSeparatists) {
    ensureEdge(state, actorId, targetId).fundingSeparatists = false;
    return;
  }
  if (cmd.action === "GUARANTEE_INDEPENDENCE" && curEdge.guarantee) {
    ensureEdge(state, actorId, targetId).guarantee = false;
    pushNewsWire(
      state,
      "WIRE",
      `${actor.name} withdraws formal security guarantee from ${target.name}.`,
      actorId,
      getNationFocusPos(state, targetId),
    );
    return;
  }
  if (cmd.action === "SIGN_RESOURCE_PACT" && (curEdge.resourcePact || targetCurEdge.resourcePact)) {
    const prevPact = curEdge.resourcePact ?? targetCurEdge.resourcePact;
    ensureEdge(state, actorId, targetId).resourcePact = undefined;
    ensureEdge(state, targetId, actorId).resourcePact = undefined;
    pushNewsWire(
      state,
      "MARKET",
      `${actor.name} terminates ${prevPact} resource supply pact with ${target.name}.`,
      actorId,
      getNationFocusPos(state, targetId),
    );
    return;
  }

  // Enforce bilateral diplomatic cooldown on AI donors / actors so they cannot spam aid or pacts
  if (
    !isHuman &&
    curEdge.cooldownUntilTick > state.tick &&
    cmd.action !== "CALL_TO_ARMS" &&
    cmd.action !== "OFFER_CEASEFIRE" &&
    cmd.action !== "DEESCALATE_HOSTILITIES" &&
    cmd.action !== "DECLARE_WAR"
  ) {
    return;
  }

  const baseCost = DIPLO_PP_COST[cmd.action];
  const rawCost =
    cmd.action === "DECLARE_WAR" && actor.regimeType === "AUTOCRACY"
      ? Math.round(baseCost * 0.7)
      : baseCost;

  if (!isHuman && actor.politicalPower < rawCost) return;
  const ppCost = isHuman ? Math.min(actor.politicalPower, rawCost) : rawCost;
  const stdCooldownTicks = state.tick + TICKS_PER_DAY * 24;

  switch (cmd.action) {
    case "PROPOSE_ALLY": {
      if (areHostileOrAtWar(state, actorId, targetId) || areAllied(state, actorId, targetId)) return;

      // AI proposing alliance to the human player -> always ask via explicit Accept/Decline popup!
      if (targetId === state.playerNationId) {
        if (hasActiveAllianceSplitFlag(state, actorId, targetId)) return;
        const propCdKey = `ally_prop_to_${targetId}`;
        const propCd = actor.flags[propCdKey];
        if (propCd?.value && (propCd.expiresOnDay === undefined || state.day < propCd.expiresOnDay)) {
          return;
        }
        const alreadyOpen = state.activeEvents.some(
          (ev) =>
            ev.eventId === "DIPLO_PROPOSAL_ALLY" &&
            ev.targetNationId === targetId &&
            ev.counterpartyId === actorId,
        );
        if (alreadyOpen) return;

        actor.politicalPower -= ppCost;
        ensureEdge(state, actorId, targetId).cooldownUntilTick = stdCooldownTicks;
        actor.flags[propCdKey] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 90,
        };
        state.activeEvents.push({
          uid: `evt_ally_prop_${actorId}_${state.tick}`,
          eventId: "DIPLO_PROPOSAL_ALLY",
          targetNationId: targetId,
          counterpartyId: actorId,
          title: `Alliance Proposal from ${actor.name}`,
          description: `${actor.name} formally proposes a mutual defense treaty and security guarantee with ${target.name}.`,
          category: "GEOPOLITICS",
          urgency: "MAJOR",
          createdDay: state.day,
          expiresDay: state.day + 6,
          defaultOptionId: "DECLINE_ALLY",
          options: [
            {
              id: "ACCEPT_ALLY",
              label: "Accept Mutual Defense Alliance",
              subtext: `Ratify formal alliance and mutual security guarantees with ${actor.name}.`,
              badges: [
                { text: `Allied w/ ${actor.name}`, tone: "positive" },
                { text: "+25 Relations", tone: "positive" },
              ],
            },
            {
              id: "DECLINE_ALLY",
              label: "Decline Proposal",
              subtext: "Politely decline binding military obligations.",
              badges: [{ text: "Remain Independent", tone: "neutral" }],
            },
          ],
          context: { senderId: actorId },
        });
        break;
      }

      const isPuppet = target.puppetOf === actorId || actor.puppetOf === targetId;
      const occupyingCity =
        !isPuppet &&
        Object.values(state.cities).some(
          (c) =>
            (c.countryId === targetId && c.controllerId === actorId) ||
            (c.countryId === actorId && c.controllerId === targetId),
        );
      const evalRes = occupyingCity
        ? { accept: false, score: -75, reason: "Occupied Land" }
        : evaluateDiploProposalAcceptance(state, actorId, targetId, "ALLY");

      if (!evalRes.accept) {
        const e1 = ensureEdge(state, actorId, targetId);
        if (isHuman) {
          const halfPp = Math.min(actor.politicalPower, Math.ceil(rawCost * 0.5));
          if (e1.cooldownUntilTick <= state.tick) {
            actor.politicalPower -= halfPp;
          }
          e1.cooldownUntilTick = state.tick + TICKS_PER_DAY * 15;
          pushNewsWire(
            state,
            "WIRE",
            `[DIPLOMACY] ${target.name} DECLINES alliance proposal from ${actor.name} (${evalRes.reason}).`,
            targetId,
            getNationFocusPos(state, targetId),
          );
        } else {
          e1.cooldownUntilTick = stdCooldownTicks;
        }
        break;
      }

      actor.politicalPower -= ppCost;
      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.stance = "ALLY";
      e2.stance = "ALLY";
      e1.guarantee = true;
      e2.guarantee = true;
      e1.tariffExtra = 0;
      e2.tariffExtra = 0;
      e1.fundingOpposition = false;
      e2.fundingOpposition = false;
      e1.fundingSeparatists = false;
      e2.fundingSeparatists = false;
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation + 25, -100, 100);
      e2.relation = clamp(e2.relation + 25, -100, 100);

      if (isHuman) {
        pushNewsWire(
          state,
          "WIRE",
          `[DIPLOMACY] ${target.name} ACCEPTS mutual defense alliance with ${actor.name}.`,
          actorId,
          getNationFocusPos(state, targetId),
        );
      } else if (actor.isMajor || target.isMajor) {
        pushNewsWire(
          state,
          "WIRE",
          `${actor.name.toUpperCase()} AND ${target.name.toUpperCase()} RATIFY MUTUAL DEFENSE ALLIANCE`,
          actorId,
          getNationFocusPos(state, targetId),
        );
      }
      break;
    }

    case "PROPOSE_PARTNER": {
      if (areHostileOrAtWar(state, actorId, targetId) || areAllied(state, actorId, targetId)) return;
      if (getEdge(state, targetId, actorId).relation < -30) return;

      actor.politicalPower -= ppCost;
      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.stance = "STRATEGIC_PARTNER";
      if (e2.stance !== "ALLY") e2.stance = "STRATEGIC_PARTNER";
      e1.tariffExtra = 0;
      e2.tariffExtra = 0;
      e1.fundingOpposition = false;
      e1.fundingSeparatists = false;
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation + 18, -100, 100);
      e2.relation = clamp(e2.relation + 18, -100, 100);
      break;
    }

    case "NORMALIZE": {
      if (areAtWar(state, actorId, targetId)) return;
      actor.politicalPower -= ppCost;

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      const wasAlly = e1.stance === "ALLY" || e2.stance === "ALLY";
      const wasHostile = e1.stance === "PROXY_HOSTILITY" || e2.stance === "PROXY_HOSTILITY";
      const wasSanctioned =
        e1.stance === "SANCTIONED_EMBARGOED" || e2.stance === "SANCTIONED_EMBARGOED";

      e1.stance = "NEUTRAL";
      if (wasAlly || wasSanctioned || e2.stance === "RIVAL_TARIFFED" || wasHostile) {
        e2.stance = "NEUTRAL";
      }
      e1.conflictStartedDay = undefined;
      if (wasHostile) {
        e2.conflictStartedDay = undefined;
        clearHostilitiesBorderBaseline(state, actorId, targetId);
        disengageBilateralForces(state, actorId, targetId);
      }
      e1.guarantee = false;
      if (wasAlly) {
        e2.guarantee = false;
        actor.flags[`left_ally_${targetId}`] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 180,
        };
        target.flags[`left_ally_${actorId}`] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 180,
        };
        if (NATO_MEMBERS.has(targetId)) {
          actor.flags.nato_opted_out = {
            value: true,
            setOnDay: state.day,
          };
        }
        repatriateStrandedUnits(state);
      }
      e1.tariffExtra = 0;
      if (wasSanctioned) e2.tariffExtra = 0;
      e1.fundingOpposition = false;
      e1.fundingSeparatists = false;
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation + (wasAlly ? -20 : 16), -100, 100);
      e2.relation = clamp(e2.relation + (wasAlly ? -20 : 14), -100, 100);
      e2.threat = clamp(e2.threat - 10, 0, 100);

      recomputeSwiftSanctionedFlag(state, target);
      if (wasAlly) {
        if (isHuman || actor.isMajor || target.isMajor) {
          pushNewsWire(
            state,
            "WIRE",
            `[DIPLOMACY] ${actor.name} withdraws from mutual defense alliance with ${target.name}.`,
            actorId,
            getNationFocusPos(state, targetId),
          );
        }
      } else if (actor.isMajor && target.isMajor) {
        addGlobalEscalation(
          state,
          -1.5,
          actorId,
          getNationFocusPos(state, targetId),
          `[WIRE] DIPLOMATIC THAW: ${actor.name.toUpperCase()} NORMALIZES RELATIONS WITH ${target.name.toUpperCase()}`,
        );
      }
      break;
    }

    case "IMPOSE_TARIFF": {
      if (areAtWar(state, actorId, targetId)) return;
      actor.politicalPower -= ppCost;

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      const wasAlly = e1.stance === "ALLY" || e2.stance === "ALLY";
      e1.tariffExtra = clamp(Math.round((e1.tariffExtra + 0.25) * 100) / 100, 0.25, 1.0);
      if (
        e1.stance === "ALLY" ||
        e1.stance === "STRATEGIC_PARTNER" ||
        e1.stance === "NEUTRAL"
      ) {
        e1.stance = "RIVAL_TARIFFED";
        e1.guarantee = false;
      }
      if (e2.stance === "ALLY" || e2.stance === "STRATEGIC_PARTNER") {
        e2.stance = "RIVAL_TARIFFED";
        e2.guarantee = false;
      }
      if (wasAlly) {
        actor.flags[`left_ally_${targetId}`] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 180,
        };
        target.flags[`left_ally_${actorId}`] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 180,
        };
        repatriateStrandedUnits(state);
      }
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation - 12, -100, 100);
      e2.relation = clamp(e2.relation - 20, -100, 100);

      if (actorId === "USA" && NATO_MEMBERS.has(targetId)) {
        state.natoCohesion = clamp(state.natoCohesion - 4.5, 0, 100);
      }

      if (actor.isMajor || target.isMajor) {
        pushNewsWire(
          state,
          "MARKET",
          `TRADE WAR: ${actor.name.toUpperCase()} SLAPS +${Math.round(e1.tariffExtra * 100)}% PUNITIVE TARIFFS ON ${target.name.toUpperCase()}`,
          actorId,
          getNationFocusPos(state, targetId),
        );
      }
      break;
    }

    case "SANCTION_SWIFT": {
      actor.politicalPower -= ppCost;

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);

      const freezeKey = `swift_frozen_by_${actorId}`;
      let frozenB = 0;
      if (!target.flags[freezeKey] && target.treasuryB > 0) {
        const unprotectedShare = 1 - clamp(target.protectedReserveRatio, 0, 1);
        frozenB = Math.round(target.treasuryB * unprotectedShare * 0.45 * 10) / 10;
        target.treasuryB = Math.max(0, target.treasuryB - frozenB);
        target.flags[freezeKey] = { value: frozenB, setOnDay: state.day };
      }
      target.swiftSanctioned = true;

      if (!areHostileOrAtWar(state, actorId, targetId)) {
        e1.stance = "SANCTIONED_EMBARGOED";
        e2.stance = "SANCTIONED_EMBARGOED";
      }
      e1.tariffExtra = 1.0;
      e1.resourcePact = undefined;
      e2.resourcePact = undefined;
      e1.guarantee = false;
      e2.guarantee = false;
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation - 28, -100, 100);
      e2.relation = clamp(e2.relation - 35, -100, 100);

      addGlobalEscalation(
        state,
        target.isMajor ? 4.0 : 1.8,
        actorId,
        getNationFocusPos(state, targetId),
        `[MARKET] SWIFT CUTOFF: ${actor.name.toUpperCase()} FREEZES $${frozenB.toFixed(1)}B OF ${target.name.toUpperCase()} RESERVES`,
      );
      break;
    }

    case "ENTER_PROXY_HOSTILITY": {
      if (
        areAtWar(state, actorId, targetId) ||
        areInHostilities(state, actorId, targetId) ||
        hasActiveTruce(state, actorId, targetId)
      ) {
        return;
      }
      actor.politicalPower -= ppCost;

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      const wasAlly = e1.stance === "ALLY" || e2.stance === "ALLY";
      e1.stance = "PROXY_HOSTILITY";
      e2.stance = "PROXY_HOSTILITY";
      e1.conflictStartedDay = state.day;
      e2.conflictStartedDay = state.day;
      snapshotHostilitiesBorderBaseline(state, actorId, targetId);
      e1.guarantee = false;
      e2.guarantee = false;
      e1.resourcePact = undefined;
      e2.resourcePact = undefined;
      if (wasAlly) {
        actor.flags[`left_ally_${targetId}`] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 180,
        };
        target.flags[`left_ally_${actorId}`] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 180,
        };
        repatriateStrandedUnits(state);
      }
      e1.relation = clamp(e1.relation - 25, -100, 100);
      e2.relation = clamp(e2.relation - 28, -100, 100);
      e2.threat = clamp(e2.threat + 22, 0, 100);

      addWorldInfamyAndOpinionShift(state, actorId, 10, -12, {
        scope: "HOSTILITIES",
        targetId,
      });
      addGlobalEscalation(
        state,
        actor.isMajor && target.isMajor ? 5 : 2.5,
        actorId,
        getNationFocusPos(state, targetId),
        `[CONFLICT] BORDER HOSTILITIES: ${actor.name.toUpperCase()} INITIATES LOCALIZED ARMED HOSTILITIES AGAINST ${target.name.toUpperCase()}`,
      );
      break;
    }

    case "DEESCALATE_HOSTILITIES":
    case "OFFER_CEASEFIRE": {
      if (!areHostileOrAtWar(state, actorId, targetId)) return;
      const terms: CeasefireTerms = cmd.ceasefireTerms ?? "RETAIN_GAINS";
      const isFullWar = areAtFullWar(state, actorId, targetId);

      // AI offering ceasefire to human player -> show Accept / Reject popup (with 75-day anti-spam cooldown)
      if (targetId === state.playerNationId) {
        const cdKey = `ceasefire_offered_${targetId}`;
        const cdFlag = actor.flags[cdKey];
        if (cdFlag?.value && (cdFlag.expiresOnDay === undefined || state.day < cdFlag.expiresOnDay)) {
          return;
        }
        actor.politicalPower = Math.max(0, actor.politicalPower - ppCost);
        actor.flags[cdKey] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 75,
        };
        state.worldFlags.last_ai_ceasefire_offer_day = state.day;

        const truceBadge = isFullWar ? "4-Year Truce" : "180-Day Truce";
        const isRestore = terms === "RESTORE_BORDERS";
        state.activeEvents.push({
          uid: `evt_cf_prop_${actorId}_${state.tick}`,
          eventId: "DIPLO_PROPOSAL_CEASEFIRE",
          targetNationId: targetId,
          counterpartyId: actorId,
          title: isRestore
            ? `${actor.name} Offers Ceasefire — Restore Borders`
            : `${actor.name} Proposes Frontline Ceasefire`,
          description: isRestore
            ? `${actor.name} proposes ending hostilities and withdrawing forces to restore original sovereign borders.`
            : `${actor.name} proposes freezing the conflict along the current frontline under a bilateral truce.`,
          category: "GEOPOLITICS",
          urgency: "MAJOR",
          createdDay: state.day,
          expiresDay: state.day + 6,
          defaultOptionId: "DECLINE_CEASEFIRE",
          options: [
            {
              id: "ACCEPT_CEASEFIRE",
              label: isRestore ? "Accept — Restore Original Borders" : "Accept — Freeze Frontlines",
              subtext: isRestore
                ? "Restore pre-war sovereign borders and stand down forces."
                : "Shift borders to the current frontline and sign truce.",
              badges: [
                {
                  text: isRestore ? "Original Borders Restored" : "Current Line Frozen",
                  tone: "positive",
                },
                { text: truceBadge, tone: "neutral" },
              ],
            },
            {
              id: "DECLINE_CEASEFIRE",
              label: "Reject Ceasefire",
              subtext: "Refuse terms and continue active military operations.",
              badges: [{ text: "Continue Conflict", tone: "warning" }],
            },
          ],
          context: { senderId: actorId, terms },
        });
        break;
      }

      // Evaluate whether counterparty `target` accepts or rejects `terms`!
      const evalRes = evaluateCeasefireAcceptance(state, actorId, targetId, terms);
      if (evalRes.accept) {
        actor.politicalPower = Math.max(0, actor.politicalPower - ppCost);
        applyAcceptedCeasefire(state, actorId, targetId, terms);
        break;
      }

      // REJECTED by counterparty!
      const halfPp = Math.min(actor.politicalPower, Math.ceil(ppCost * 0.4));
      actor.politicalPower = Math.max(0, actor.politicalPower - halfPp);
      actor.flags[`cf_rej_${targetId}_${terms}`] = {
        value: true,
        setOnDay: state.day,
        expiresOnDay: state.day + 12,
      };
      pushNewsWire(
        state,
        "CONFLICT",
        `[DIPLOMACY] ${target.name.toUpperCase()} REJECTS CEASEFIRE OFFER FROM ${actor.name.toUpperCase()} (${evalRes.reason.toUpperCase()})`,
        targetId,
        getNationFocusPos(state, targetId),
      );

      if (actorId === state.playerNationId) {
        // Replace any older ceasefire rejection modal so popups never stack
        state.activeEvents = state.activeEvents.filter(
          (ev) => ev.eventId !== "CEASEFIRE_REJECTED_RESPONSE",
        );

        const restoreEval =
          terms === "RETAIN_GAINS"
            ? evaluateCeasefireAcceptance(state, actorId, targetId, "RESTORE_BORDERS")
            : null;

        const options: ActivePopupEvent["options"] = [];
        if (terms === "RETAIN_GAINS" && restoreEval) {
          options.push({
            id: "OFFER_RESTORE_BORDERS",
            label: "Offer Original Borders Instead",
            subtext: `Propose withdrawing to restore original sovereign borders with ${target.name}.`,
            badges: [
              {
                text: restoreEval.accept
                  ? "Will Accept · Restore Borders"
                  : `Unlikely · ${restoreEval.reason}`,
                tone: restoreEval.accept ? "positive" : "warning",
              },
            ],
          });
        }
        options.push({
          id: "CONTINUE_CONFLICT",
          label: "Continue Fighting",
          subtext: "Hold our positions — build up forces, withdraw manually, or escalate to Total War.",
          badges: [{ text: "Hostilities Continue", tone: "negative" }],
        });

        state.activeEvents.push({
          uid: `evt_cf_rej_${targetId}_${state.tick}`,
          eventId: "CEASEFIRE_REJECTED_RESPONSE",
          targetNationId: actorId,
          counterpartyId: targetId,
          title:
            terms === "RETAIN_GAINS"
              ? `${target.name} Refuses to Cede Land`
              : `${target.name} Rejects Ceasefire`,
          description: evalRes.rejectionDetail,
          category: "GEOPOLITICS",
          urgency: "MAJOR",
          createdDay: state.day,
          expiresDay: state.day + 4,
          defaultOptionId: "CONTINUE_CONFLICT",
          options,
          context: { targetId, rejectedTerms: terms },
        });
      }
      break;
    }

    case "DECLARE_WAR": {
      if (!checkEscalateToTotalWar(state, actorId, targetId).ok) return;
      actor.politicalPower -= ppCost;
      declareWarWithCallToArms(state, actor, target);
      break;
    }

    case "CALL_TO_ARMS": {
      // `targetId` is the Ally being called into `actorId`'s active war(s) (specifically `cmd.warEnemyId` if set)
      const candidateEnemies: NationId[] = cmd.warEnemyId
        ? [cmd.warEnemyId]
        : Object.keys(state.nations).filter(
            (nid) => state.nations[nid]?.alive && areAtWar(state, actorId, nid),
          );

      const eligibleEnemies = candidateEnemies.filter(
        (enemyId) => checkCallAllyToWar(state, actorId, targetId, enemyId).ok,
      );
      if (eligibleEnemies.length === 0) return;

      actor.politicalPower -= ppCost;

      const eActorToAlly = ensureEdge(state, actorId, targetId);
      const eAllyToActor = ensureEdge(state, targetId, actorId);
      eActorToAlly.relation = clamp(eActorToAlly.relation + 10, -100, 100);
      eAllyToActor.relation = clamp(eAllyToActor.relation + 10, -100, 100);
      target.credibility = clamp(target.credibility + 0.04, 0.2, 1.2);

      for (const enemyId of eligibleEnemies) {
        const enemy = state.nations[enemyId];
        if (!enemy || !enemy.alive) continue;

        openWarBetweenPair(state, targetId, enemyId);

        // Also bring in any puppets of the joining ally
        for (const sub of Object.values(state.nations)) {
          if (
            sub.alive &&
            sub.puppetOf === targetId &&
            sub.id !== enemyId &&
            !areAtWar(state, sub.id, enemyId) &&
            !hasActiveTruce(state, sub.id, enemyId)
          ) {
            openWarBetweenPair(state, sub.id, enemyId);
          }
        }

        const bothNuclear = target.nuclearWarheads > 0 && enemy.nuclearWarheads > 0;
        const eitherMajor =
          target.isMajor ||
          MAJOR_POWERS.has(targetId) ||
          enemy.isMajor ||
          MAJOR_POWERS.has(enemyId);
        const geiDelta = bothNuclear ? 9 : eitherMajor ? 4.5 : 2.0;

        addGlobalEscalation(
          state,
          geiDelta,
          targetId,
          getNationFocusPos(state, enemyId),
          `[CONFLICT] CALL TO ARMS: ${target.name.toUpperCase()} JOINS ${actor.name.toUpperCase()} IN WAR AGAINST ${enemy.name.toUpperCase()}!`,
        );
      }
      break;
    }

    case "SEND_ARMS_T1": {
      if (areHostileOrAtWar(state, actorId, targetId)) return;
      if (!chargeTreasuryOrDebt(actor, 4, actorId === state.playerNationId)) return;
      actor.politicalPower -= ppCost;

      target.treasuryB += 4;
      target.stockpile.ENG = clamp(target.stockpile.ENG + 4, 0, target.stockpileCap.ENG);
      target.stockpile.MIN = clamp(target.stockpile.MIN + 4, 0, target.stockpileCap.MIN);
      let refilled = 0;
      for (const unit of Object.values(state.units)) {
        if (unit.nationId !== targetId) continue;
        unit.supplyStock = clamp(unit.supplyStock + 0.4, 0, 1);
        if (unit.magazineMax > 0 && unit.magazine < unit.magazineMax && refilled < 5) {
          unit.magazine = unit.magazineMax;
          refilled++;
        }
      }

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.advisorTier = Math.max(e1.advisorTier, 1) as 0 | 1 | 2 | 3;
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation + 8, -100, 100);
      e2.relation = clamp(e2.relation + 12, -100, 100);
      addWorldInfamyAndOpinionShift(state, actorId, -8, 0);
      if (!target.puppetOf) {
        const alignNudge = clamp(actor.alignX - target.alignX, -3, 3);
        target.alignX = clamp(target.alignX + alignNudge, -100, 100);
      }
      break;
    }

    case "SEND_ARMS_T2": {
      if (areHostileOrAtWar(state, actorId, targetId)) return;
      if (!chargeTreasuryOrDebt(actor, 10, actorId === state.playerNationId)) return;
      actor.politicalPower -= ppCost;

      target.treasuryB += 8;
      target.stockpile.ENG = clamp(target.stockpile.ENG + 10, 0, target.stockpileCap.ENG);
      target.stockpile.MIN = clamp(target.stockpile.MIN + 10, 0, target.stockpileCap.MIN);
      target.stockpile.CHIP = clamp(target.stockpile.CHIP + 5, 0, target.stockpileCap.CHIP);

      for (const unit of Object.values(state.units)) {
        if (unit.nationId !== targetId) continue;
        unit.supplyStock = clamp(unit.supplyStock + 0.6, 0, 1);
        if (unit.magazineMax > 0) {
          unit.magazine = Math.min(
            unit.magazineMax,
            unit.magazine + Math.max(1, Math.ceil(unit.magazineMax * 0.6)),
          );
        }
      }

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.advisorTier = Math.max(e1.advisorTier, 2) as 0 | 1 | 2 | 3;
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation + 12, -100, 100);
      e2.relation = clamp(e2.relation + 18, -100, 100);
      addWorldInfamyAndOpinionShift(state, actorId, -8, 12, {
        scope: "PEACEFUL_DEESCALATION",
      });
      if (!target.puppetOf) {
        const alignNudge = clamp(actor.alignX - target.alignX, -6, 6);
        target.alignX = clamp(target.alignX + alignNudge, -100, 100);
      }

      for (const other of Object.values(state.nations)) {
        if (other.alive && areHostileOrAtWar(state, other.id, targetId)) {
          const enemyEdge = ensureEdge(state, other.id, actorId);
          enemyEdge.relation = clamp(enemyEdge.relation - 14, -100, 100);
        }
      }

      addGlobalEscalation(
        state,
        1.2,
        actorId,
        getNationFocusPos(state, targetId),
        `[WIRE] ${actor.name.toUpperCase()} TRANSFERS MUNITIONS & STRATEGIC RESERVES TO ${target.name.toUpperCase()}`,
      );
      break;
    }

    case "SEND_ARMS_T3": {
      if (areHostileOrAtWar(state, actorId, targetId)) return;
      if (!chargeTreasuryOrDebt(actor, 22, actorId === state.playerNationId)) return;
      actor.politicalPower -= ppCost;

      target.treasuryB += 15;
      target.stockpile.ENG = clamp(target.stockpile.ENG + 14, 0, target.stockpileCap.ENG);
      target.stockpile.MIN = clamp(target.stockpile.MIN + 14, 0, target.stockpileCap.MIN);
      target.stockpile.CHIP = clamp(target.stockpile.CHIP + 14, 0, target.stockpileCap.CHIP);

      for (const unit of Object.values(state.units)) {
        if (unit.nationId !== targetId) continue;
        unit.supplyStock = 1;
        unit.magazine = unit.magazineMax;
        unit.reloadProgress = 1;
      }

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.advisorTier = 3;
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation + 18, -100, 100);
      e2.relation = clamp(e2.relation + 28, -100, 100);
      addWorldInfamyAndOpinionShift(state, actorId, -8, 12, {
        scope: "PEACEFUL_DEESCALATION",
      });

      for (const other of Object.values(state.nations)) {
        if (other.alive && areHostileOrAtWar(state, other.id, targetId)) {
          const enemyEdge = ensureEdge(state, other.id, actorId);
          enemyEdge.relation = clamp(enemyEdge.relation - 24, -100, 100);
          enemyEdge.threat = clamp(enemyEdge.threat + 12, 0, 100);
        }
      }

      addGlobalEscalation(
        state,
        2.5,
        actorId,
        getNationFocusPos(state, targetId),
        `[CONFLICT] STRATEGIC LEND-LEASE: ${actor.name.toUpperCase()} SURGES PRECISION MUNITIONS & STOCKPILES TO ${target.name.toUpperCase()}`,
      );
      break;
    }

    case "SEND_VOLUNTEERS": {
      if (areHostileOrAtWar(state, actorId, targetId)) return;

      const targetCoastal = isNationCoastal(targetId);
      const isUnitEligibleForVolunteers = (u: UnitState | undefined): u is UnitState => {
        if (!u || u.nationId !== actorId || u.hp <= 0 || u.isInsurgent) return false;
        const dom = UNIT_BLUEPRINTS[u.type]?.domain;
        if (!dom) return false;
        if (dom === "NAVAL" && !targetCoastal) return false;
        return true;
      };

      let volunteerUnit: UnitState | undefined = cmd.volunteerUnitId
        ? state.units[cmd.volunteerUnitId]
        : undefined;
      if (!isUnitEligibleForVolunteers(volunteerUnit)) {
        if (cmd.volunteerUnitId) return;

        // Fallback for AI / unspecified calls: prefer unengaged land maneuver divisions
        const ownDivisions = Object.values(state.units).filter(
          (u) =>
            isUnitEligibleForVolunteers(u) &&
            (u.type === "MECH_ARMOR" || u.type === "SPEC_OPS"),
        );
        if (ownDivisions.length === 0) return;
        ownDivisions.sort((a, b) => {
          const aEng = a.engagedWithId ? 1 : 0;
          const bEng = b.engagedWithId ? 1 : 0;
          if (aEng !== bEng) return aEng - bEng;
          const aTank = a.type === "MECH_ARMOR" ? 0 : 1;
          const bTank = b.type === "MECH_ARMOR" ? 0 : 1;
          return aTank - bTank || b.hp - a.hp;
        });
        volunteerUnit = ownDivisions[0];
      }

      const volBp = UNIT_BLUEPRINTS[volunteerUnit.type];
      const inConflict = isNationInAnyConflict(state, targetId);
      const deployPos = pickVolunteerFrontlineDeployPos(state, targetId, volBp.domain);

      actor.politicalPower -= ppCost;

      if (state.occupationGrids[actorId]) {
        state.occupationGrids[actorId].dirty = true;
      }
      if (volunteerUnit.engagedWithId && state.units[volunteerUnit.engagedWithId]) {
        state.units[volunteerUnit.engagedWithId].engagedWithId = undefined;
      }

      const origName = volunteerUnit.name;
      volunteerUnit.nationId = targetId;
      volunteerUnit.name = origName.includes("Volunteer")
        ? origName
        : `${origName} (${actor.id} Volunteers)`;
      volunteerUnit.pos = deployPos;
      volunteerUnit.org = volunteerUnit.maxOrg;
      volunteerUnit.supplyStock = 1;
      volunteerUnit.waypoints = [];
      volunteerUnit.posture = inConflict ? "FRONTLINE" : "HOLD";
      volunteerUnit.atSea = volBp.domain === "NAVAL" ? undefined : false;
      volunteerUnit.amphibiousLandingTicks = 0;
      volunteerUnit.targetCityId = undefined;
      volunteerUnit.targetUnitId = undefined;
      volunteerUnit.engagedWithId = undefined;
      volunteerUnit.encircled = false;

      target.flags[`volunteers_from_${actorId}`] = {
        value: true,
        setOnDay: state.day,
      };

      if (state.occupationGrids[targetId]) {
        state.occupationGrids[targetId].dirty = true;
      }

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.advisorTier = Math.max(e1.advisorTier, 2) as 0 | 1 | 2 | 3;
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation + 12, -100, 100);
      e2.relation = clamp(e2.relation + 18, -100, 100);
      if (!target.puppetOf) {
        const alignNudge = clamp(actor.alignX - target.alignX, -4, 4);
        target.alignX = clamp(target.alignX + alignNudge, -100, 100);
      }

      for (const other of Object.values(state.nations)) {
        if (other.alive && other.id !== actorId && areHostileOrAtWar(state, other.id, targetId)) {
          const foeEdge = ensureEdge(state, other.id, actorId);
          foeEdge.relation = clamp(foeEdge.relation - 18, -100, 100);
          foeEdge.threat = clamp(foeEdge.threat + 8, 0, 100);
        }
      }

      pushNewsWire(
        state,
        "CONFLICT",
        `${actor.name} dispatches ${origName} as volunteer forces to ${target.name}.`,
        actorId,
        deployPos,
      );
      break;
    }

    case "FUND_OPPOSITION": {
      if (areAllied(state, actorId, targetId)) return;
      if (!chargeTreasuryOrDebt(actor, 3)) return;
      actor.politicalPower -= ppCost;

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.fundingOpposition = true;
      e1.cooldownUntilTick = stdCooldownTicks;
      if (e1.stance === "NEUTRAL" || e1.stance === "STRATEGIC_PARTNER") {
        e1.stance = "RIVAL_TARIFFED";
      }
      e2.relation = clamp(e2.relation - 16, -100, 100);
      break;
    }

    case "FUND_SEPARATISTS": {
      if (areAllied(state, actorId, targetId)) return;
      if (!chargeTreasuryOrDebt(actor, 5)) return;
      actor.politicalPower -= ppCost;

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.fundingSeparatists = true;
      e1.cooldownUntilTick = stdCooldownTicks;
      if (!areHostileOrAtWar(state, actorId, targetId) && e1.stance !== "SANCTIONED_EMBARGOED") {
        e1.stance = "RIVAL_TARIFFED";
      }
      e2.relation = clamp(e2.relation - 24, -100, 100);
      addGlobalEscalation(state, 2.2, actorId, getNationFocusPos(state, targetId));
      break;
    }

    case "SIGN_RESOURCE_PACT": {
      if (areHostileOrAtWar(state, actorId, targetId)) return;
      const chosenRes = cmd.resource ?? pickBestResourceForPact(target);

      // AI proposing trade pact to player -> push explicit Accept/Decline popup!
      if (targetId === state.playerNationId) {
        const propCdKey = `pact_prop_to_${targetId}`;
        const propCd = actor.flags[propCdKey];
        if (propCd?.value && (propCd.expiresOnDay === undefined || state.day < propCd.expiresOnDay)) {
          return;
        }
        const alreadyOpen = state.activeEvents.some(
          (ev) =>
            ev.eventId === "DIPLO_PROPOSAL_PACT" &&
            ev.targetNationId === targetId &&
            ev.counterpartyId === actorId,
        );
        if (alreadyOpen) return;

        actor.politicalPower -= ppCost;
        ensureEdge(state, actorId, targetId).cooldownUntilTick = stdCooldownTicks;
        actor.flags[propCdKey] = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 60,
        };
        state.activeEvents.push({
          uid: `evt_pact_prop_${actorId}_${state.tick}`,
          eventId: "DIPLO_PROPOSAL_PACT",
          targetNationId: targetId,
          counterpartyId: actorId,
          title: `${chosenRes} Trade Pact Proposal from ${actor.name}`,
          description: `${actor.name} proposes a bilateral ${chosenRes} strategic supply pact and mutual tariff waiver with ${target.name}.`,
          category: "ECONOMY",
          urgency: "ROUTINE",
          createdDay: state.day,
          expiresDay: state.day + 6,
          defaultOptionId: "DECLINE_PACT",
          options: [
            {
              id: "ACCEPT_PACT",
              label: `Sign ${chosenRes} Trade Pact`,
              subtext: `Open privileged ${chosenRes} supply flows and bilateral trade dividend with ${actor.name}.`,
              badges: [
                { text: `${chosenRes} Supply Pact`, tone: "positive" },
                { text: "+14 Relations", tone: "positive" },
              ],
            },
            {
              id: "DECLINE_PACT",
              label: "Decline Trade Pact",
              subtext: "Decline bilateral resource supply commitments.",
              badges: [{ text: "No Change", tone: "neutral" }],
            },
          ],
          context: { senderId: actorId, resource: chosenRes },
        });
        break;
      }

      const evalRes = evaluateDiploProposalAcceptance(state, actorId, targetId, "TRADE_PACT");
      if (!evalRes.accept) {
        const e1 = ensureEdge(state, actorId, targetId);
        if (isHuman) {
          const halfPp = Math.min(actor.politicalPower, Math.ceil(rawCost * 0.5));
          if (e1.cooldownUntilTick <= state.tick) {
            actor.politicalPower -= halfPp;
          }
          e1.cooldownUntilTick = state.tick + TICKS_PER_DAY * 15;
          pushNewsWire(
            state,
            "MARKET",
            `[DIPLOMACY] ${target.name} DECLINES ${chosenRes} trade pact with ${actor.name} (${evalRes.reason}).`,
            targetId,
            getNationFocusPos(state, targetId),
          );
        } else {
          e1.cooldownUntilTick = stdCooldownTicks;
        }
        break;
      }

      actor.politicalPower -= ppCost;
      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.resourcePact = chosenRes;
      e2.resourcePact = chosenRes;
      e1.tariffExtra = 0;
      e2.tariffExtra = 0;
      e1.cooldownUntilTick = stdCooldownTicks;
      e1.relation = clamp(e1.relation + 14, -100, 100);
      e2.relation = clamp(e2.relation + 14, -100, 100);
      if (e1.stance === "NEUTRAL" && e1.relation >= 22) e1.stance = "STRATEGIC_PARTNER";
      if (e2.stance === "NEUTRAL" && e2.relation >= 22) e2.stance = "STRATEGIC_PARTNER";

      if (isHuman) {
        pushNewsWire(
          state,
          "MARKET",
          `[DIPLOMACY] ${target.name} ACCEPTS strategic ${chosenRes} trade pact with ${actor.name}.`,
          actorId,
          getNationFocusPos(state, targetId),
        );
      } else if (actor.isMajor || target.isMajor) {
        pushNewsWire(
          state,
          "MARKET",
          `${actor.name} and ${target.name} sign strategic ${chosenRes} supply pact.`,
          actorId,
          getNationFocusPos(state, targetId),
        );
      }
      break;
    }

    case "ISSUE_ULTIMATUM": {
      if (
        areAtWar(state, actorId, targetId) ||
        areAllied(state, actorId, targetId) ||
        hasActiveTruce(state, actorId, targetId)
      ) {
        return;
      }
      actor.politicalPower -= ppCost;

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.cooldownUntilTick = stdCooldownTicks;

      if (targetId === state.playerNationId) {
        e1.stance = "PROXY_HOSTILITY";
        if (e2.stance !== "DECLARED_WAR") e2.stance = "PROXY_HOSTILITY";
        e1.conflictStartedDay ??= state.day;
        e2.conflictStartedDay ??= state.day;
        snapshotHostilitiesBorderBaseline(state, actorId, targetId);
        e2.threat = clamp(e2.threat + 35, 0, 100);
        e2.relation = clamp(e2.relation - 40, -100, 100);

        const alreadyQueued = state.activeEvents.some(
          (ev) => ev.eventId === "DIPLO_ULTIMATUM" && ev.counterpartyId === actorId,
        );
        if (!alreadyQueued) {
          const popup: ActivePopupEvent = {
            uid: `evt_ult_${actorId}_${state.tick}`,
            eventId: "DIPLO_ULTIMATUM",
            targetNationId: targetId,
            counterpartyId: actorId,
            title: `Coercive Ultimatum from ${actor.name}`,
            description: `${actor.name} demands immediate strategic concessions and alignment guarantees, threatening military escalation if rejected.`,
            category: "GEOPOLITICS",
            urgency: "CRISIS_COUNTDOWN",
            createdDay: state.day,
            expiresDay: state.day + 5,
            defaultOptionId: "DEFY",
            options: [
              {
                id: "DEFY",
                label: "Reject Ultimatum & Mobilize",
                subtext: "Stand firm and place regional forces on high alert.",
                badges: [
                  { text: "+6 GEI", tone: "warning" },
                  { text: "+Credibility", tone: "positive" },
                ],
              },
              {
                id: "CONCEDE",
                label: "Offer Economic Concessions",
                subtext: "Defuse immediate invasion risk at domestic political cost.",
                badges: [
                  { text: "-10 Stability · -$25B", tone: "negative" },
                  { text: "180d Truce", tone: "neutral" },
                ],
              },
            ],
            context: { aggressorId: actorId },
          };
          state.activeEvents.push(popup);
        }
        addWorldInfamyAndOpinionShift(state, actorId, 10, -12, {
          scope: "HOSTILITIES",
          targetId,
        });
        addGlobalEscalation(
          state,
          8,
          actorId,
          getNationFocusPos(state, targetId),
          `[CONFLICT] CRISIS ULTIMATUM: ${actor.name.toUpperCase()} DELIVERS COERCIVE RED LINE TO ${target.name.toUpperCase()}`,
        );
        break;
      }

      // Compare actor vs target military + GDP power (including target's allies & guarantors)
      const actorPower = computeNationCoercivePower(state, actor);
      let targetAllyPower = 0;
      const isNatoProtected =
        NATO_MEMBERS.has(targetId) &&
        !target.flags.nato_opted_out?.value &&
        !(NATO_MEMBERS.has(actorId) && !actor.flags.nato_opted_out?.value) &&
        state.natoCohesion >= 42;

      for (const third of Object.values(state.nations)) {
        if (!third.alive || third.id === targetId || third.id === actorId) continue;
        if (areAllied(state, third.id, actorId) || areAtWar(state, third.id, targetId)) continue;
        const hasPact =
          areAllied(state, third.id, targetId) ||
          getEdge(state, third.id, targetId).guarantee ||
          (isNatoProtected &&
            NATO_MEMBERS.has(third.id) &&
            !third.flags.nato_opted_out?.value &&
            !hasActiveAllianceSplitFlag(state, third.id, targetId));
        if (!hasPact) continue;
        targetAllyPower +=
          computeNationCoercivePower(state, third) * clamp(third.credibility, 0.35, 1.0) * 0.75;
      }
      const targetEffectivePower =
        (computeNationCoercivePower(state, target) + targetAllyPower) *
        clamp(0.7 + target.stability / 200, 0.65, 1.15);

      const targetIsMajor = target.isMajor || MAJOR_POWERS.has(target.id);

      if (!targetIsMajor && actorPower >= targetEffectivePower * 1.45) {
        // Target Folds Under Coercion!
        const transferB = Math.round(
          Math.max(30, target.treasuryB * 0.25 + Math.min(40, target.gdpB * 0.035)),
        );
        if (target.treasuryB >= transferB) {
          target.treasuryB = Math.round((target.treasuryB - transferB) * 100) / 100;
        } else {
          const rem = transferB - Math.max(0, target.treasuryB);
          target.treasuryB = 0;
          target.debtB = Math.round((target.debtB + rem) * 100) / 100;
        }
        actor.treasuryB = Math.round((actor.treasuryB + transferB) * 100) / 100;

        const forcedRes = cmd.resource ?? pickBestResourceForPact(target);
        e1.resourcePact = forcedRes;
        e2.resourcePact = forcedRes;
        e1.tariffExtra = 0;
        e2.tariffExtra = 0;
        e1.truceUntilTick = state.tick + 90 * TICKS_PER_DAY;
        e2.truceUntilTick = state.tick + 90 * TICKS_PER_DAY;
        e2.relation = clamp(e2.relation - 30, -100, 100);
        e2.threat = clamp(e2.threat + 35, 0, 100);

        target.stability = clamp(target.stability - 18, 5, 98);
        target.approval = clamp(target.approval - 10, 5, 98);
        if (!target.puppetOf) {
          target.alignX = clamp(target.alignX + (actor.alignX - target.alignX) * 0.3, -100, 100);
        }
        actor.credibility = clamp(actor.credibility + 0.06, 0.2, 1.2);

        const regionalNeighbors = new Set<NationId>([
          ...getNationDynamicNeighbors(state, targetId),
          ...getNationDynamicNeighbors(state, actorId),
        ]);
        for (const nbId of regionalNeighbors) {
          if (nbId === actorId || nbId === targetId) continue;
          const nb = state.nations[nbId];
          if (!nb || !nb.alive || nb.puppetOf === actorId || areAllied(state, nbId, actorId)) {
            continue;
          }
          const nbEdge = ensureEdge(state, nbId, actorId);
          nbEdge.threat = clamp(nbEdge.threat + 14, 0, 100);
        }

        addWorldInfamyAndOpinionShift(state, actorId, 10, -12, {
          scope: "HOSTILITIES",
          targetId,
        });
        addGlobalEscalation(
          state,
          14,
          actorId,
          getNationFocusPos(state, targetId),
          `[CONFLICT] ${target.name.toUpperCase()} FOLDS TO ${actor.name.toUpperCase()} ULTIMATUM — TRANSFERS $${transferB}B & FORCED ${forcedRes} PACT!`,
        );
      } else {
        // Target Defies Ultimatum!
        e1.stance = "PROXY_HOSTILITY";
        if (e2.stance !== "DECLARED_WAR") e2.stance = "PROXY_HOSTILITY";
        e1.conflictStartedDay ??= state.day;
        e2.conflictStartedDay ??= state.day;
        snapshotHostilitiesBorderBaseline(state, actorId, targetId);
        e1.relation = clamp(e1.relation - 40, -100, 100);
        e2.relation = clamp(e2.relation - 40, -100, 100);
        e2.threat = clamp(e2.threat + 35, 0, 100);
        target.mobilizationTier = Math.min(3, target.mobilizationTier + 1) as MobilizationTier;

        addWorldInfamyAndOpinionShift(state, actorId, 10, -12, {
          scope: "HOSTILITIES",
          targetId,
        });
        addGlobalEscalation(
          state,
          6,
          actorId,
          getNationFocusPos(state, targetId),
          `[CONFLICT] ${target.name.toUpperCase()} DEFIES ${actor.name.toUpperCase()} ULTIMATUM — ARMED FORCES MOBILIZE!`,
        );

        if (isHuman) {
          const alreadyOpen = state.activeEvents.some(
            (ev) => ev.eventId === "DIPLO_ULTIMATUM_DEFIED" && ev.counterpartyId === targetId,
          );
          if (!alreadyOpen) {
            const defiedPopup: ActivePopupEvent = {
              uid: `evt_ult_defied_${targetId}_${state.tick}`,
              eventId: "DIPLO_ULTIMATUM_DEFIED",
              targetNationId: actorId,
              counterpartyId: targetId,
              title: `Ultimatum Defied by ${target.name}`,
              description: `${target.name} has rejected our coercive demands and mobilized its armed forces along the border. All capitals watch whether we strike or blink.`,
              category: "MILITARY",
              urgency: "CRISIS_COUNTDOWN",
              createdDay: state.day,
              expiresDay: state.day + 4,
              defaultOptionId: "BACK_DOWN",
              options: [
                {
                  id: "LAUNCH_INVASION",
                  label: "Launch Invasion Now",
                  subtext: `Order an immediate military offensive against ${target.name}.`,
                  badges: [
                    { text: `Declare War on ${target.name}`, tone: "negative" },
                    { text: "+Credibility", tone: "positive" },
                  ],
                },
                {
                  id: "BACK_DOWN",
                  label: "Back Down",
                  subtext: "Stand down strike packages and absorb the domestic political blow.",
                  badges: [
                    { text: "-8% Approval", tone: "negative" },
                    { text: "-Credibility", tone: "warning" },
                  ],
                },
              ],
              context: { targetId },
            };
            state.activeEvents.push(defiedPopup);
          }
        }
      }
      break;
    }

    case "GUARANTEE_INDEPENDENCE": {
      if (areHostileOrAtWar(state, actorId, targetId)) return;
      actor.politicalPower -= ppCost;

      const e1 = ensureEdge(state, actorId, targetId);
      const e2 = ensureEdge(state, targetId, actorId);
      e1.guarantee = true;
      e1.cooldownUntilTick = stdCooldownTicks;
      e2.relation = clamp(e2.relation + 22, -100, 100);

      addGlobalEscalation(
        state,
        target.isMajor ? 2.5 : 1.2,
        actorId,
        getNationFocusPos(state, targetId),
        `[WIRE] DETERRENCE PLEDGE: ${actor.name.toUpperCase()} GUARANTEES ${target.name.toUpperCase()} INDEPENDENCE`,
      );
      break;
    }
  }
}
