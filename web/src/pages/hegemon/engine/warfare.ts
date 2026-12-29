import {
  COUNTRY_GEOM_BY_ID,
  CYBER_ABILITIES,
  isRegionalSupportUnitType,
  NUCLEAR_ARSENALS_2024,
  SATELLITE_COST_B,
  SATELLITE_COST_BW,
  SATELLITE_COST_CHIP,
  SATELLITE_MAX_PER_KIND,
  TECH_BY_ID,
  UNIT_BLUEPRINTS,
  WARHEAD_BUILD_CHIP,
  WARHEAD_BUILD_COST_B,
  WARHEAD_BUILD_MIL_IC,
  WARHEAD_BUILD_MIN,
  WORLD_CITIES,
} from "../data/scenario-2024";
import {
  closeConflictsOfEliminatedNation,
  areAtFullWar,
  areHostileOrAtWar,
  canActorLaunchNuclear,
  canEngageAtPoint,
  canEnterHostileLandAtPoint,
  canLaunchAttackFromHost,
  canLaunchAttackFromPoint,
  canUnitsFight,
  checkStrategicCyberOpEligibility,
  getWorldHighestNuclearDefcon,
  isInConflictZoneAoE,
  isPartisanFoe,
} from "./conflict";
import { transferGridControl } from "./frontline";
import {
  bearingRad,
  clamp,
  clampLat,
  destinationGeo,
  fastTangentKm,
  haversineKm,
  normalizeLon,
  slerpGeo,
  stepTowardGeo,
} from "./geo";
import { getGridLines } from "./grid-lines";
import {
  canCrossLandTransition,
  canLandUnitEnterPoint,
  computeAmphibiousPath,
  computeLandPath,
  computeOceanPath,
  getCountryAtPoint,
  getEffectiveLandOwnerAtPoint,
  getOceanBasinAt,
  isNationCoastal,
  isLandSegmentClear,
  isNavigableWaterPoint,
  isWaterSegmentClear,
  isPointOnLand,
  snapToNearestOcean,
  snapToNearestPermittedLand,
} from "./nav";
import { ensureOccupationRecord } from "./occupation";
import { nextRandom } from "./prng";
import { withStableBorders } from "./stable-borders";
import {
  digIn,
  getAttackShare,
  getExposure,
  getFireShare,
  getStrikeExposure,
  getTrenchLevel,
  MAX_ENTRENCHMENT,
} from "./trenches";
import type {
  ActivePopupEvent,
  CityId,
  CityState,
  DiploStance,
  GameCommand,
  GameState,
  GeoPoint,
  ImpactMarker,
  NationId,
  NationRegionalArsenal,
  NationState,
  NewsWireItem,
  StrikeState,
  UnitId,
  UnitState,
  UnitType,
} from "./types";

const TACTICAL_STRIKE_TIME_SCALE = 0.12;
const ZOC_GROUND_KM = 115;
const ZOC_NAVAL_KM = 260;
const NAVAL_ENGAGE_KM = 380;

export function ensureNationRegional(nation: NationState): NationRegionalArsenal {
  if (!nation.regional) {
    nation.regional = {
      DRONES: 0,
      PLANES: 0,
      AIR_DEFENSE: 0,
      SRBM: 0,
      srbmAutoFire: true,
    };
  }
  return nation.regional;
}

export function addRegionalSupportForUnitType(
  nation: NationState | undefined,
  type: UnitType,
  count = 1,
): boolean {
  if (!nation || !isRegionalSupportUnitType(type)) return false;
  const reg = ensureNationRegional(nation);
  if (type === "DRONE_SWARM") {
    reg.DRONES += count;
  } else if (type === "STRIKE_WING") {
    reg.PLANES += count;
  } else if (type === "SAM_ABM" || type === "OTH_RADAR") {
    reg.AIR_DEFENSE += count;
  } else if (type === "MISSILE_COMPLEX" || type === "MISSILE_SUB") {
    reg.SRBM += count;
  }
  return true;
}

function hasTech(nation: NationState | undefined, techId: string): boolean {
  return Boolean(nation && nation.researchedTechs.includes(techId));
}

function countAiTechs(nation: NationState): number {
  let count = 0;
  for (const t of nation.researchedTechs) {
    if (t.startsWith("AI_CHIPS_")) count += 1;
  }
  return count;
}

export function getBilateralStance(state: GameState, a: NationId, b: NationId): DiploStance {
  if (a === b) return "ALLY";
  const edgeAB = state.nations[a]?.relations[b];
  if (edgeAB) return edgeAB.stance;
  const edgeBA = state.nations[b]?.relations[a];
  if (edgeBA) return edgeBA.stance;
  return "NEUTRAL";
}

export function areAllied(state: GameState, a: NationId, b: NationId): boolean {
  if (a === b) return true;
  const na = state.nations[a];
  const nb = state.nations[b];
  if (na?.puppetOf === b || nb?.puppetOf === a) return true;
  if (na?.puppetOf && na.puppetOf === nb?.puppetOf) return true;
  const stance = getBilateralStance(state, a, b);
  return stance === "ALLY" || stance === "STRATEGIC_PARTNER";
}

export function areAtWar(state: GameState, a: NationId, b: NationId): boolean {
  return areAtFullWar(state, a, b);
}

/** Puts two countries at war. If they weren't yet, `aggressorId` is the one who started it. */
function ensureDeclaredWar(state: GameState, a: NationId, b: NationId, aggressorId: NationId): void {
  if (a === b || areAllied(state, a, b)) return;
  const na = state.nations[a];
  const nb = state.nations[b];
  if (!na || !nb || !na.alive || !nb.alive) return;

  const prevAB = na.relations[b];
  const warStartedBy = areAtFullWar(state, a, b) ? prevAB?.warStartedBy : aggressorId;
  na.relations[b] = {
    stance: "DECLARED_WAR",
    warStartedBy,
    relation: -100,
    threat: 100,
    tariffExtra: prevAB?.tariffExtra ?? 0.5,
    guarantee: false,
    advisorTier: 0,
    fundingOpposition: prevAB?.fundingOpposition ?? false,
    fundingSeparatists: prevAB?.fundingSeparatists ?? false,
    truceUntilTick: 0,
    cooldownUntilTick: state.tick + 48,
  };

  const prevBA = nb.relations[a];
  nb.relations[a] = {
    stance: "DECLARED_WAR",
    warStartedBy,
    relation: -100,
    threat: 100,
    tariffExtra: prevBA?.tariffExtra ?? 0.5,
    guarantee: false,
    advisorTier: 0,
    fundingOpposition: prevBA?.fundingOpposition ?? false,
    fundingSeparatists: prevBA?.fundingSeparatists ?? false,
    truceUntilTick: 0,
    cooldownUntilTick: state.tick + 48,
  };
}

export function endWarWithStance(
  state: GameState,
  a: NationId,
  b: NationId,
  stance: DiploStance,
  relation: number,
  truceDays: number,
): void {
  const na = state.nations[a];
  const nb = state.nations[b];
  const truceUntilTick = state.tick + truceDays * 8;
  if (na) {
    const prev = na.relations[b];
    na.relations[b] = {
      stance,
      relation,
      threat: Math.min(35, prev?.threat ?? 25),
      tariffExtra: 0,
      guarantee: stance === "STRATEGIC_PARTNER" || stance === "ALLY",
      advisorTier: 0,
      fundingOpposition: false,
      fundingSeparatists: false,
      truceUntilTick,
      cooldownUntilTick: state.tick + 24,
    };
  }
  if (nb) {
    const prev = nb.relations[a];
    nb.relations[a] = {
      stance,
      relation,
      threat: Math.min(35, prev?.threat ?? 25),
      tariffExtra: 0,
      guarantee: false,
      advisorTier: 0,
      fundingOpposition: false,
      fundingSeparatists: false,
      truceUntilTick,
      cooldownUntilTick: state.tick + 24,
    };
  }
}

function formatSimDate(state: GameState): string {
  const ms = state.simTimestampUtcMs || state.startDateUtcMs + state.day * 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function pushNews(
  state: GameState,
  severity: NewsWireItem["severity"],
  headline: string,
  focusPos?: GeoPoint,
  actorId?: NationId,
): void {
  let seq = state.newsWire.length + 1;
  let id = `nw_${state.tick}_${seq}`;
  while (state.newsWire.some((n) => n.id === id)) {
    seq += 1;
    id = `nw_${state.tick}_${seq}`;
  }
  state.newsWire.unshift({
    id,
    day: state.day,
    dateStr: formatSimDate(state),
    severity,
    headline,
    focusPos,
    actorId,
  });
  if (state.newsWire.length > 100) {
    state.newsWire.length = 100;
  }
}

function nextUnitId(state: GameState, nationId: NationId): UnitId {
  let seq = 1;
  for (const id of Object.keys(state.units)) {
    if (id.startsWith(`u_${nationId}_`)) seq += 1;
  }
  let candidate = `u_${nationId}_${seq}`;
  while (state.units[candidate]) {
    seq += 1;
    candidate = `u_${nationId}_${seq}`;
  }
  return candidate;
}

function nextStrikeId(state: GameState): string {
  let seq = Object.keys(state.strikes).length + 1;
  let candidate = `stk_${state.tick}_${seq}`;
  while (state.strikes[candidate]) {
    seq += 1;
    candidate = `stk_${state.tick}_${seq}`;
  }
  return candidate;
}

function nextImpactId(state: GameState): string {
  let seq = state.impacts.length + 1;
  let candidate = `imp_${state.tick}_${seq}`;
  while (state.impacts.some((m) => m.id === candidate)) {
    seq += 1;
    candidate = `imp_${state.tick}_${seq}`;
  }
  return candidate;
}

function ordinalSuffix(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  const mod10 = n % 10;
  if (mod10 === 1) return `${n}st`;
  if (mod10 === 2) return `${n}nd`;
  if (mod10 === 3) return `${n}rd`;
  return `${n}th`;
}

function markGridDirtyAt(state: GameState, pos: GeoPoint): void {
  for (const grid of Object.values(state.occupationGrids)) {
    if (
      pos.lon >= grid.minLon - 2.0 &&
      pos.lon <= grid.maxLon + 2.0 &&
      pos.lat >= grid.minLat - 2.0 &&
      pos.lat <= grid.maxLat + 2.0
    ) {
      grid.dirty = true;
    }
  }
}

function isAirDestinationPermitted(state: GameState, actorId: NationId, dest: GeoPoint): boolean {
  const destCountry = getCountryAtPoint(dest);
  if (destCountry !== null) {
    return canLandUnitEnterPoint(state, actorId, dest, destCountry);
  }
  if (isPointOnLand(dest)) {
    return false;
  }
  // At sea: AIR units may only rebase within 60 km of a friendly CARRIER_GROUP
  for (const u of Object.values(state.units)) {
    if (u.type !== "CARRIER_GROUP" || u.hp <= 0) continue;
    if (u.nationId !== actorId && !areAllied(state, actorId, u.nationId)) continue;
    if (haversineKm(dest, u.pos) <= 60) {
      return true;
    }
  }
  return false;
}

export function getTerritoryControllerAt(state: GameState, pos: GeoPoint): NationId | undefined {
  return getEffectiveLandOwnerAtPoint(state, pos) ?? undefined;
}

function resolveTargetNationAt(state: GameState, actorId: NationId, target: GeoPoint): NationId | undefined {
  const landCountry = getCountryAtPoint(target);
  const landController = landCountry ? (getTerritoryControllerAt(state, target) ?? landCountry) : undefined;

  // If aiming onto neutral peacetime sovereign land that neither actorId nor an engageable conflict foe holds, block targeting across borders
  if (
    landCountry &&
    !canLandUnitEnterPoint(state, actorId, target, landCountry) &&
    (!landController ||
      (!canEnterHostileLandAtPoint(state, actorId, landController, target) &&
        !canEngageAtPoint(state, actorId, landController, target)))
  ) {
    return landController ?? landCountry;
  }

  // 1. Direct active conflict enemy unit near target
  let bestUnitNation: NationId | undefined;
  let bestUnitDist = 180;
  for (const u of Object.values(state.units)) {
    if (u.nationId === actorId || areAllied(state, actorId, u.nationId)) continue;
    const d = haversineKm(target, u.pos);
    const weightedDist = areHostileOrAtWar(state, actorId, u.nationId) ? d * 0.5 : d;
    if (d <= 180 && weightedDist < bestUnitDist) {
      bestUnitDist = weightedDist;
      bestUnitNation = u.nationId;
    }
  }
  if (bestUnitNation && areHostileOrAtWar(state, actorId, bestUnitNation)) {
    return bestUnitNation;
  }

  // 2. City near target
  let bestCity: CityState | undefined;
  let bestCityDist = 160;
  for (const city of Object.values(state.cities)) {
    if (city.controllerId === actorId || areAllied(state, actorId, city.controllerId)) continue;
    const d = haversineKm(target, city.pos);
    if (d < bestCityDist) {
      bestCityDist = d;
      bestCity = city;
    }
  }
  if (bestCity) return bestCity.controllerId;

  if (bestUnitNation) return bestUnitNation;

  // 3. Territory polygon controller
  if (landController && landController !== actorId && !areAllied(state, actorId, landController)) {
    return landController;
  }
  return undefined;
}

function isPointBlackedOutForNation(
  state: GameState,
  nationId: NationId,
  pos: GeoPoint,
): boolean {
  for (const eff of state.cyberEffects) {
    if (eff.ability !== "CYBER_BLACKOUT" || eff.expiresAtTick < state.tick) continue;
    if (!areHostileOrAtWar(state, eff.actorId, nationId)) continue;
    if (haversineKm(eff.center, pos) <= eff.radiusKm) {
      return true;
    }
  }
  return false;
}

interface RegionalAnchor {
  readonly id: string;
  readonly pos: GeoPoint;
  readonly isShip: boolean;
  readonly blackedOut: boolean;
}

interface NationRegionalAnchorSet {
  readonly cityAndShip: RegionalAnchor[];
  readonly droneAnchors: RegionalAnchor[];
}

function buildRegionalAnchorsIndex(
  state: GameState,
  relevantNations?: ReadonlySet<NationId>,
): Map<NationId, NationRegionalAnchorSet> {
  const index = new Map<NationId, NationRegionalAnchorSet>();
  const warringGroundUnits: UnitState[] = [];

  const allUnits = Object.values(state.units);
  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i];
    if (u.hp <= 0) continue;
    if (relevantNations && !relevantNations.has(u.nationId)) continue;
    if (UNIT_BLUEPRINTS[u.type].domain === "GROUND" && u.org >= 12 && u.posture !== "RETREAT") {
      warringGroundUnits.push(u);
    }
  }

  const ensureSet = (nationId: NationId): NationRegionalAnchorSet => {
    let set = index.get(nationId);
    if (!set) {
      set = { cityAndShip: [], droneAnchors: [] };
      index.set(nationId, set);
    }
    return set;
  };

  const hasActiveBlackouts = state.cyberEffects.some(
    (e) => e.ability === "CYBER_BLACKOUT" && e.expiresAtTick >= state.tick,
  );

  for (const city of Object.values(state.cities)) {
    if (relevantNations && !relevantNations.has(city.controllerId)) continue;
    if (city.nodeHealth < 0.2) continue;
    const ctrl = state.nations[city.controllerId];
    if (!ctrl || !ctrl.alive) continue;

    // Suppress/disable city as a regional Air Defense / SRBM / Air anchor when hostile Tanks/Infantry are within 115 km!
    let overrunByHostileGround = false;
    for (let i = 0; i < warringGroundUnits.length; i++) {
      const gu = warringGroundUnits[i];
      if (gu.nationId === city.controllerId) continue;
      if (fastTangentKm(city.pos.lon, city.pos.lat, gu.pos.lon, gu.pos.lat) > 135) continue;
      if (!canEngageAtPoint(state, gu.nationId, city.controllerId, gu.pos, city.pos)) continue;
      if (haversineKm(city.pos, gu.pos) <= ZOC_GROUND_KM) {
        overrunByHostileGround = true;
        break;
      }
    }
    if (overrunByHostileGround) continue;

    const anchor: RegionalAnchor = {
      id: city.id,
      pos: city.pos,
      isShip: false,
      blackedOut: hasActiveBlackouts
        ? isPointBlackedOutForNation(state, city.controllerId, city.pos)
        : false,
    };
    const set = ensureSet(city.controllerId);
    set.cityAndShip.push(anchor);
    set.droneAnchors.push(anchor);
  }

  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i];
    if (u.hp <= 0) continue;
    if (relevantNations && !relevantNations.has(u.nationId)) continue;
    const nat = state.nations[u.nationId];
    if (!nat || !nat.alive) continue;
    const set = ensureSet(u.nationId);

    if (u.type === "CARRIER_GROUP") {
      const shipAnchor: RegionalAnchor = {
        id: u.id,
        pos: u.pos,
        isShip: true,
        blackedOut: hasActiveBlackouts
          ? isPointBlackedOutForNation(state, u.nationId, u.pos)
          : false,
      };
      set.cityAndShip.push(shipAnchor);
      set.droneAnchors.push(shipAnchor);
    } else if ((u.type === "MECH_ARMOR" || u.type === "SPEC_OPS") && u.org >= 14 && u.posture !== "RETREAT") {
      set.droneAnchors.push({
        id: u.id,
        pos: u.pos,
        isShip: false,
        blackedOut: false,
      });
    }
  }

  return index;
}

function findNearestRegionalAnchor(
  anchors: readonly RegionalAnchor[] | undefined,
  targetPos: GeoPoint,
  maxRangeKm: number,
  skipBlackedOut = false,
): { anchor: RegionalAnchor; distKm: number } | null {
  if (!anchors || anchors.length === 0) return null;
  let bestAnchor: RegionalAnchor | undefined;
  let bestDist = maxRangeKm;
  for (let i = 0; i < anchors.length; i++) {
    const a = anchors[i];
    if (skipBlackedOut && a.blackedOut) continue;
    if (fastTangentKm(a.pos.lon, a.pos.lat, targetPos.lon, targetPos.lat) > maxRangeKm * 1.25) {
      continue;
    }
    const d = haversineKm(a.pos, targetPos);
    if (d <= bestDist) {
      bestDist = d;
      bestAnchor = a;
    }
  }
  return bestAnchor ? { anchor: bestAnchor, distKm: bestDist } : null;
}

function evaluateRegionalDefenderIntercept(
  _state: GameState,
  defNation: NationState,
  point: GeoPoint,
  profile: "CRUISE" | "BALLISTIC" | "HYPERSONIC",
  anchorSet: NationRegionalAnchorSet | undefined,
  midcourseOnly = false,
): { eligible: boolean; pk: number; anchor?: RegionalAnchor } {
  if (!defNation.alive || !anchorSet || midcourseOnly) {
    return { eligible: false, pk: 0 };
  }
  const reg = ensureNationRegional(defNation);
  // Regional fighter CAP intercepts low-altitude CRUISE drones & air sorties;
  // ballistic & hypersonic missile defense relies on physical SAM_ABM + stationary OTH_RADAR combos (and Aegis Ships)!
  if (reg.AIR_DEFENSE <= 0 && (profile !== "CRUISE" || reg.PLANES <= 0)) {
    return { eligible: false, pk: 0 };
  }

  const domeKm = profile === "CRUISE" && reg.PLANES > 0 ? 620 : 540;
  const found = findNearestRegionalAnchor(anchorSet.cityAndShip, point, domeKm, true);
  if (!found) {
    return { eligible: false, pk: 0 };
  }

  let pk = 0.08 + reg.AIR_DEFENSE * 0.08 + (profile === "CRUISE" ? reg.PLANES * 0.045 : 0);
  if (hasTech(defNation, "AI_CHIPS_T3")) pk += 0.08;
  if (profile === "HYPERSONIC") pk -= 0.22;
  else if (profile === "BALLISTIC") pk -= 0.14;

  pk = clamp(pk, 0.06, reg.AIR_DEFENSE > 0 ? 0.78 : 0.44);
  return { eligible: true, pk, anchor: found.anchor };
}

function isOthRadarOnline(state: GameState, radar: UnitState): boolean {
  if (radar.type !== "OTH_RADAR" || radar.hp <= 0) return false;
  // Mobile Radar Station is OFFLINE while moving / redeploying in transit!
  if (radar.waypoints.length > 0) return false;
  if (isUnitBlackedOut(state, radar)) return false;
  return true;
}

/** Beyond this, roughly measured, a unit cannot affect a battle whatever its technology. */
const SUPPORT_REACH_KM: Partial<Record<UnitType, number>> = {
  DRONE_SWARM: 780,
  STRIKE_WING: 1800,
  SAM_ABM: 744,
  CARRIER_GROUP: 620,
};

function computeRegionalBattleMultipliers(
  state: GameState,
  nationId: NationId,
  battlePos: GeoPoint,
  anchorsIndex: ReadonlyMap<NationId, NationRegionalAnchorSet>,
  nationsAtWar: ReadonlySet<NationId>,
  supportUnitsPool?: readonly UnitState[],
): { droneMult: number; airMult: number; enemyAirShield: number } {
  const nat = state.nations[nationId];
  if (!nat || !nat.alive) {
    return { droneMult: 1, airMult: 1, enemyAirShield: 1 };
  }
  const reg = ensureNationRegional(nat);
  const ownAnchors = anchorsIndex.get(nationId);

  let enemyPlanesCovering = 0;
  let enemyAirDefCovering = 0;
  let enemyDronesCovering = 0;

  for (const enemyId of nationsAtWar) {
    if (enemyId === nationId || !canEngageAtPoint(state, nationId, enemyId, battlePos)) continue;
    const enemy = state.nations[enemyId];
    if (!enemy || !enemy.alive) continue;
    const eReg = ensureNationRegional(enemy);
    const eAnchors = anchorsIndex.get(enemyId);
    if (!eAnchors) continue;

    if (eReg.PLANES > 0) {
      const eAirRange = 1200 + (hasTech(enemy, "DRONES_T3") ? 350 : 0);
      if (findNearestRegionalAnchor(eAnchors.cityAndShip, battlePos, eAirRange, false)) {
        enemyPlanesCovering += eReg.PLANES;
      }
    }
    if (eReg.AIR_DEFENSE > 0) {
      const eSamRange = hasTech(enemy, "HYPERSONICS_T3") ? 950 : 540;
      if (findNearestRegionalAnchor(eAnchors.cityAndShip, battlePos, eSamRange, true)) {
        enemyAirDefCovering += eReg.AIR_DEFENSE;
      }
    }
    if (eReg.DRONES > 0) {
      if (findNearestRegionalAnchor(eAnchors.droneAnchors, battlePos, 650, false)) {
        enemyDronesCovering += eReg.DRONES;
      }
    }
  }

  // Include physical friendly/enemy DRONE_SWARM, STRIKE_WING, SAM_ABM (+ stationary OTH_RADAR), & CARRIER_GROUP units
  let ownMapDronesCovering = 0;
  let ownMapPlanesCovering = 0;
  const candidateUnits = supportUnitsPool ?? Object.values(state.units);

  const battleHost = getEffectiveLandOwnerAtPoint(state, battlePos);
  for (let ui = 0; ui < candidateUnits.length; ui++) {
    const u = candidateUnits[ui];
    if (u.hp <= 0) continue;
    const reachKm = SUPPORT_REACH_KM[u.type];
    if (!reachKm || fastTangentKm(u.pos.lon, u.pos.lat, battlePos.lon, battlePos.lat) > reachKm) continue;
    let isFriendly = u.nationId === nationId || areAllied(state, nationId, u.nationId);
    if (isFriendly && battleHost && areHostileOrAtWar(state, nationId, battleHost)) {
      if (
        !areHostileOrAtWar(state, u.nationId, battleHost) ||
        !canLaunchAttackFromPoint(state, u.nationId, u.pos, battleHost)
      ) {
        isFriendly = false;
      }
    }
    const isEnemy = canEngageAtPoint(state, nationId, u.nationId, battlePos, u.pos);
    if (!isFriendly && !isEnemy) continue;

    if (u.type === "DRONE_SWARM" && u.org >= 18) {
      if (fastTangentKm(u.pos.lon, u.pos.lat, battlePos.lon, battlePos.lat) <= 780) {
        if (haversineKm(u.pos, battlePos) <= 650) {
          if (isFriendly) ownMapDronesCovering += 1;
          else enemyDronesCovering += 1;
        }
      }
    } else if (u.type === "STRIKE_WING" && u.org >= 22) {
      const uNat = state.nations[u.nationId];
      const wingRange = 1150 + (hasTech(uNat, "DRONES_T3") ? 350 : 0);
      if (fastTangentKm(u.pos.lon, u.pos.lat, battlePos.lon, battlePos.lat) <= wingRange * 1.2) {
        if (haversineKm(u.pos, battlePos) <= wingRange) {
          if (isFriendly) ownMapPlanesCovering += 1;
          else enemyPlanesCovering += 1;
        }
      }
    } else if (isEnemy && u.type === "SAM_ABM" && u.magazine > 0 && !isUnitBlackedOut(state, u)) {
      const linked = u.waypoints.length === 0 && hasStationaryRadarSupportForIntercept(state, u, battlePos);
      const samRange = u.waypoints.length > 0 ? 130 : linked ? 620 : 260;
      if (fastTangentKm(u.pos.lon, u.pos.lat, battlePos.lon, battlePos.lat) <= samRange * 1.2) {
        if (haversineKm(u.pos, battlePos) <= samRange) {
          enemyAirDefCovering += linked ? 1.8 : 0.85;
        }
      }
    } else if (isEnemy && u.type === "CARRIER_GROUP" && u.magazine > 0) {
      if (fastTangentKm(u.pos.lon, u.pos.lat, battlePos.lon, battlePos.lat) <= 620) {
        if (haversineKm(u.pos, battlePos) <= 520) {
          enemyAirDefCovering += 1.2;
        }
      }
    }
  }

  let droneMult = 1.0;
  const totalOwnDrones =
    ownMapDronesCovering +
    (reg.DRONES > 0 && ownAnchors && findNearestRegionalAnchor(ownAnchors.droneAnchors, battlePos, 650, false)
      ? reg.DRONES
      : 0);
  if (totalOwnDrones > 0) {
    const maxDroneBonus = hasTech(nat, "DRONES_T2") ? 0.36 : 0.26;
    const enemyCounter = enemyAirDefCovering * 0.45 + enemyDronesCovering * 0.3;
    let share = clamp(totalOwnDrones / (totalOwnDrones + enemyCounter + 1.0), 0.2, 1.0);
    if (isInEnemyGpsJam(state, nationId, battlePos)) {
      share *= hasTech(nat, "DRONES_T2") ? 0.8 : 0.55;
    }
    droneMult = 1 + maxDroneBonus * share;
  }

  let airMult = 1.0;
  const ownAirRange = 1200 + (hasTech(nat, "DRONES_T3") ? 350 : 0);
  const totalOwnPlanes =
    ownMapPlanesCovering +
    (reg.PLANES > 0 && ownAnchors && findNearestRegionalAnchor(ownAnchors.cityAndShip, battlePos, ownAirRange, false)
      ? reg.PLANES
      : 0);
  if (totalOwnPlanes > 0) {
    const enemyAirContest = enemyPlanesCovering + enemyAirDefCovering * 0.85;
    const airSuperiority = clamp(
      (totalOwnPlanes * 1.15) / (totalOwnPlanes * 1.15 + enemyAirContest + 0.9),
      0.16,
      1.0,
    );
    airMult = 1 + 0.32 * airSuperiority;
  }

  const enemyAirShield = 1 + clamp(enemyAirDefCovering * 0.035 + enemyPlanesCovering * 0.025, 0, 0.25);
  return { droneMult, airMult, enemyAirShield };
}

function isUnitBlackedOut(state: GameState, unit: UnitState): boolean {
  if (unit.type !== "SAM_ABM" && unit.type !== "OTH_RADAR") return false;
  for (const eff of state.cyberEffects) {
    if (eff.ability !== "CYBER_BLACKOUT" || eff.expiresAtTick < state.tick) continue;
    if (!areHostileOrAtWar(state, eff.actorId, unit.nationId)) continue;
    if (haversineKm(eff.center, unit.pos) <= eff.radiusKm) {
      return true;
    }
  }
  return false;
}

function isInEnemyGpsJam(state: GameState, nationId: NationId, pos: GeoPoint): boolean {
  for (const eff of state.cyberEffects) {
    if (
      (eff.ability !== "GPS_JAM" && eff.ability !== "CYBER_BLACKOUT") ||
      eff.expiresAtTick < state.tick
    ) {
      continue;
    }
    if (!areHostileOrAtWar(state, eff.actorId, nationId)) continue;
    if (haversineKm(eff.center, pos) <= eff.radiusKm) {
      return true;
    }
  }
  return false;
}

function distanceToSegmentGeoKm(p: GeoPoint, a: GeoPoint, b: GeoPoint): number {
  const ab = haversineKm(a, b);
  if (ab < 1) return haversineKm(p, a);
  const steps = Math.min(12, Math.max(3, Math.ceil(ab / 350)));
  let best = Infinity;
  for (let i = 0; i <= steps; i++) {
    const sample = slerpGeo(a, b, i / steps);
    const d = haversineKm(p, sample);
    if (d < best) best = d;
  }
  return best;
}

function hasStationaryRadarSupportForIntercept(
  state: GameState,
  defender: UnitState,
  missilePoint: GeoPoint,
  onlineRadarsPool?: readonly UnitState[],
): boolean {
  const pool = onlineRadarsPool ?? Object.values(state.units);
  for (let i = 0; i < pool.length; i++) {
    const u = pool[i];
    if (!onlineRadarsPool && !isOthRadarOnline(state, u)) continue;
    if (!areAllied(state, defender.nationId, u.nationId)) continue;
    const nat = state.nations[u.nationId];
    const linkKm = 850 + (hasTech(nat, "CYBER_T1") ? 150 : 0);
    if (fastTangentKm(defender.pos.lon, defender.pos.lat, u.pos.lon, u.pos.lat) <= linkKm * 1.2) {
      if (haversineKm(defender.pos, u.pos) <= linkKm) return true;
    }
    const trackKm = UNIT_BLUEPRINTS.OTH_RADAR.sensorKm + (hasTech(nat, "CYBER_T1") ? 350 : 0);
    if (fastTangentKm(missilePoint.lon, missilePoint.lat, u.pos.lon, u.pos.lat) <= trackKm * 1.2) {
      if (haversineKm(missilePoint, u.pos) <= trackKm) return true;
    }
  }
  return false;
}

function hasAlliedRemoteSensorOnPoint(
  state: GameState,
  defender: UnitState,
  targetPos: GeoPoint,
): boolean {
  for (const u of Object.values(state.units)) {
    if (u.id === defender.id || u.hp <= 0) continue;
    if (!areAllied(state, defender.nationId, u.nationId)) continue;
    if (u.type === "OTH_RADAR" && !isOthRadarOnline(state, u)) continue;
    if (u.type === "SAM_ABM" && (u.emcon || u.waypoints.length > 0)) continue;
    if (isUnitBlackedOut(state, u)) continue;
    if (
      u.type !== "OTH_RADAR" &&
      u.type !== "STRIKE_WING" &&
      u.type !== "CARRIER_GROUP" &&
      u.type !== "SAM_ABM" &&
      u.type !== "DRONE_SWARM"
    ) {
      continue;
    }
    const nat = state.nations[u.nationId];
    let sensorKm = UNIT_BLUEPRINTS[u.type].sensorKm;
    if (u.type === "OTH_RADAR" && hasTech(nat, "CYBER_T1")) sensorKm += 350;
    if (haversineKm(u.pos, targetPos) <= sensorKm) return true;
  }
  return false;
}

function evaluateShooterIntercept(
  state: GameState,
  shooter: UnitState,
  point: GeoPoint,
  profile: "CRUISE" | "BALLISTIC" | "HYPERSONIC",
  midcourseOnly = false,
  onlineRadarsPool?: readonly UnitState[],
): { eligible: boolean; domeKm: number; pk: number } {
  if (shooter.magazine <= 0 || shooter.hp <= 0) {
    return { eligible: false, domeKm: 0, pk: 0 };
  }
  if (
    shooter.type !== "SAM_ABM" &&
    shooter.type !== "CARRIER_GROUP" &&
    shooter.type !== "STRIKE_WING"
  ) {
    return { eligible: false, domeKm: 0, pk: 0 };
  }
  // Fast tangent bounding reject before radar link checks!
  if (fastTangentKm(shooter.pos.lon, shooter.pos.lat, point.lon, point.lat) > 1600) {
    return { eligible: false, domeKm: 0, pk: 0 };
  }
  if (isUnitBlackedOut(state, shooter)) {
    return { eligible: false, domeKm: 0, pk: 0 };
  }

  const defNation = state.nations[shooter.nationId];
  const hasT1 = hasTech(defNation, "HYPERSONICS_T1");
  const hasT3 = hasTech(defNation, "HYPERSONICS_T3");
  const isMoving = shooter.waypoints.length > 0;
  const radarLinked =
    !isMoving &&
    hasStationaryRadarSupportForIntercept(state, shooter, point, onlineRadarsPool);

  let domeKm = 0;
  let basePk = 0;

  if (shooter.type === "SAM_ABM") {
    if (isMoving) {
      // Mobile SAM battery in transit has severely degraded short-range local self-defense only
      if (midcourseOnly || profile !== "CRUISE") {
        return { eligible: false, domeKm: 0, pk: 0 };
      }
      domeKm = 130;
      basePk = 0.2;
    } else if (radarLinked) {
      // SAM + Stationary OTH_RADAR Combo: Long-Range Integrated Missile Defense!
      if (midcourseOnly && !hasT3) {
        return { eligible: false, domeKm: 0, pk: 0 };
      }
      domeKm = hasT3 ? 950 : 620;
      if (profile === "CRUISE") {
        basePk = 0.42 + 0.32;
      } else if (profile === "BALLISTIC") {
        basePk = (hasT1 || hasT3 ? 0.46 : 0.38) + 0.32;
      } else {
        // HYPERSONIC
        basePk = (hasT1 || hasT3 ? 0.46 : 0.36) + 0.32;
      }
    } else {
      // Standalone SAM_ABM without Radar Station: small 260 km local radar & weak against ballistic warheads!
      if (midcourseOnly) {
        return { eligible: false, domeKm: 0, pk: 0 };
      }
      domeKm = 260;
      if (profile === "CRUISE") {
        basePk = 0.42;
      } else if (profile === "BALLISTIC") {
        basePk = hasT1 || hasT3 ? 0.28 : 0.22;
      } else {
        basePk = 0.14;
      }
    }
  } else if (shooter.type === "CARRIER_GROUP") {
    if (profile === "CRUISE") {
      domeKm = 550;
      basePk = 0.5;
    } else {
      if (midcourseOnly && !hasT3) {
        return { eligible: false, domeKm: 0, pk: 0 };
      }
      domeKm = hasT3 ? 950 : 550;
      basePk = hasT3 ? 0.48 : 0.36;
    }
    if (radarLinked) {
      domeKm = Math.max(domeKm, hasT3 ? 1050 : 650);
      basePk += 0.14;
    }
  } else if (shooter.type === "STRIKE_WING") {
    // Multi-role Fighter / Strike Wings automatically intercept incoming aircraft & CRUISE missiles within 900 km!
    if (profile !== "CRUISE" || shooter.emcon) {
      return { eligible: false, domeKm: 0, pk: 0 };
    }
    domeKm = UNIT_BLUEPRINTS.STRIKE_WING.combatRadiusKm + (hasTech(defNation, "DRONES_T3") ? 350 : 0);
    basePk = shooter.airStance === "CAP" ? 0.42 : 0.32;
    if (radarLinked) basePk += 0.12;
  } else {
    return { eligible: false, domeKm: 0, pk: 0 };
  }

  const dist = haversineKm(shooter.pos, point);
  if (dist > domeKm) {
    return { eligible: false, domeKm, pk: 0 };
  }

  let pk = basePk;
  if (hasTech(defNation, "AI_CHIPS_T3")) pk += 0.14;
  const sbirsSats = defNation?.satellites?.SBIRS ?? 0;
  if (sbirsSats > 0) pk += sbirsSats * 0.09;
  if (profile === "HYPERSONIC") pk -= 0.2;
  if (shooter.type === "SAM_ABM" && shooter.emcon && !hasTech(defNation, "AI_CHIPS_T2")) {
    pk -= 0.06;
  }

  const readiness = 0.65 + 0.35 * clamp(shooter.org / Math.max(1, shooter.maxOrg), 0, 1);
  pk = clamp(pk * readiness, 0.04, 0.88);
  return { eligible: true, domeKm, pk };
}

function computeCoreHeldRatio(state: GameState, nationId: NationId): { vpRatio: number; landRatio: number; heldRatio: number } {
  let totalVp = 0;
  let heldVp = 0;

  // Use WORLD_CITIES matched with state.cities for core ownership
  for (const seed of WORLD_CITIES) {
    if (seed.countryId !== nationId) continue;
    const live = state.cities[seed.id];
    const vp = live ? live.vp : seed.vp;
    totalVp += vp;
    const ctrl = live ? live.controllerId : seed.countryId;
    if (ctrl === nationId || areAllied(state, nationId, ctrl)) {
      heldVp += vp;
    }
  }
  const vpRatio = totalVp > 0 ? heldVp / totalVp : 1.0;

  let landRatio = vpRatio;
  const grid = state.occupationGrids[nationId];
  if (grid && grid.landMask.length > 0) {
    const { cellShare } = getGridLines(grid);
    let totalLand = 0;
    let heldLand = 0;
    for (let i = 0; i < grid.landMask.length; i++) {
      if (grid.landMask[i] !== 1) continue;
      const share = cellShare?.[i] ?? 1;
      totalLand += share;
      let bestFaction: NationId = nationId;
      let bestW = -1;
      for (const f of grid.factions) {
        const w = grid.weights[f]?.[i] ?? 0;
        if (w > bestW) {
          bestW = w;
          bestFaction = f;
        }
      }
      const controller = bestW > 0 ? bestFaction : nationId;
      if (controller === nationId || areAllied(state, nationId, controller)) {
        heldLand += share;
      }
    }
    if (totalLand > 0) {
      landRatio = heldLand / totalLand;
    }
  }

  return {
    vpRatio,
    landRatio,
    heldRatio: 0.6 * vpRatio + 0.4 * landRatio,
  };
}

function computeStrikeTotalDistKm(
  strike: Pick<StrikeState, "origin" | "waypoint" | "target">,
): number {
  return strike.waypoint
    ? Math.max(40, haversineKm(strike.origin, strike.waypoint) + haversineKm(strike.waypoint, strike.target))
    : Math.max(40, haversineKm(strike.origin, strike.target));
}

function computeStrikeProgressPerHour(
  strike: Pick<StrikeState, "origin" | "waypoint" | "target" | "speedKmh" | "profile">,
): number {
  const totalKm = computeStrikeTotalDistKm(strike);
  const maxRatePerHour =
    (strike.profile === "HYPERSONIC" ? 0.36 : strike.profile === "BALLISTIC" ? 0.25 : 0.2) / 3;
  const minRatePerHour = 0.055 / 3;
  const rawRatePerHour = (strike.speedKmh * TACTICAL_STRIKE_TIME_SCALE) / totalKm;
  return clamp(rawRatePerHour, minRatePerHour, maxRatePerHour);
}

function computeStrikeStepProgress(
  strike: Pick<StrikeState, "origin" | "waypoint" | "target" | "speedKmh" | "profile">,
  dtHours: number,
): number {
  return computeStrikeProgressPerHour(strike) * Math.max(0, dtHours);
}

function updateStrikeCurrentPos(strike: StrikeState): void {
  if (strike.waypoint) {
    const d1 = haversineKm(strike.origin, strike.waypoint);
    const d2 = haversineKm(strike.waypoint, strike.target);
    const total = Math.max(40, d1 + d2);
    const splitT = clamp(d1 / total, 0.08, 0.92);
    if (strike.progress <= splitT) {
      strike.currentPos = slerpGeo(
        strike.origin,
        strike.waypoint,
        strike.progress / splitT,
        strike.apogeeKm * 0.5,
      );
    } else {
      strike.currentPos = slerpGeo(
        strike.waypoint,
        strike.target,
        (strike.progress - splitT) / (1 - splitT),
        strike.apogeeKm,
      );
    }
  } else {
    strike.currentPos = slerpGeo(
      strike.origin,
      strike.target,
      strike.progress,
      strike.apogeeKm,
    );
  }
}

function resolveValidUnitPlacement(
  state: GameState,
  nationId: NationId,
  type: UnitType,
  rawPos: GeoPoint,
): GeoPoint {
  const bp = UNIT_BLUEPRINTS[type];
  const norm: GeoPoint = {
    lon: normalizeLon(rawPos.lon),
    lat: clampLat(rawPos.lat),
    altKm: rawPos.altKm ?? 0,
  };

  if (bp.domain === "NAVAL") {
    const ocean = snapToNearestOcean(norm, 20) ?? snapToNearestOcean(norm, 48);
    return ocean ? { lon: ocean.lon, lat: ocean.lat, altKm: 0 } : norm;
  }

  if (bp.domain === "AIR") {
    if (isAirDestinationPermitted(state, nationId, norm)) {
      return norm;
    }
  }

  const landSnap = snapToNearestPermittedLand(state, nationId, norm, 16);
  if (landSnap) {
    return { lon: landSnap.point.lon, lat: landSnap.point.lat, altKm: 0 };
  }

  // Fallback to nation's nearest controlled city or homeland anchor snapped onto permitted land
  let bestCity: CityState | undefined;
  let bestDist = Infinity;
  for (const city of Object.values(state.cities)) {
    if (city.controllerId !== nationId) continue;
    if (!canLandUnitEnterPoint(state, nationId, city.pos, city.countryId)) continue;
    const d = haversineKm(norm, city.pos);
    if (d < bestDist) {
      bestDist = d;
      bestCity = city;
    }
  }
  const fallbackAnchor =
    bestCity?.pos ??
    (COUNTRY_GEOM_BY_ID[nationId]
      ? { lon: COUNTRY_GEOM_BY_ID[nationId].labelPos[0], lat: COUNTRY_GEOM_BY_ID[nationId].labelPos[1] }
      : norm);
  const fallbackSnap = snapToNearestPermittedLand(state, nationId, fallbackAnchor, 28);
  if (fallbackSnap) {
    return { lon: fallbackSnap.point.lon, lat: fallbackSnap.point.lat, altKm: 0 };
  }
  return norm;
}

export interface UnitTechBonuses {
  readonly maxHp: number;
  readonly magazineMax: number;
  readonly atkBonus: number;
  readonly defBonus: number;
  readonly sigMult: number;
  readonly upgradeTier: number;
}

export function computeUnitTechBonuses(
  nation: NationState | undefined,
  type: UnitType,
): UnitTechBonuses {
  const bp = UNIT_BLUEPRINTS[type];
  let hpBonus = 0;
  let magBonus = 0;
  let atkBonus = 0;
  let defBonus = 0;
  let sigMult = 1.0;
  let upgradeTier = 1;

  switch (type) {
    case "MECH_ARMOR": {
      if (hasTech(nation, "LOGISTICS_T1")) {
        hpBonus += 25;
        atkBonus += 6;
        defBonus += 4;
        upgradeTier = 2;
      }
      if (hasTech(nation, "LOGISTICS_T2")) {
        hpBonus += 20;
        defBonus += 6;
        upgradeTier = Math.max(upgradeTier, 3);
      }
      if (hasTech(nation, "LOGISTICS_T4")) {
        hpBonus += 35;
        atkBonus += 10;
        upgradeTier = 4;
      }
      break;
    }
    case "SPEC_OPS": {
      if (hasTech(nation, "LOGISTICS_T1")) {
        hpBonus += 10;
        atkBonus += 2;
        upgradeTier = 2;
      }
      if (hasTech(nation, "LOGISTICS_T2")) {
        hpBonus += 20;
        defBonus += 6;
        upgradeTier = Math.max(upgradeTier, 3);
      }
      if (hasTech(nation, "LOGISTICS_T3")) {
        hpBonus += 25;
        atkBonus += 4;
        upgradeTier = Math.max(upgradeTier, 4);
      }
      break;
    }
    case "DRONE_SWARM": {
      if (hasTech(nation, "DRONES_T1")) {
        hpBonus += 15;
        magBonus += 2;
        atkBonus += 4;
        upgradeTier = 2;
      }
      if (hasTech(nation, "DRONES_T2")) {
        atkBonus += 5;
        upgradeTier = Math.max(upgradeTier, 3);
      }
      break;
    }
    case "STRIKE_WING": {
      if (hasTech(nation, "DRONES_T2")) {
        hpBonus += 20;
        atkBonus += 7;
        sigMult *= 0.65;
        upgradeTier = 2;
      }
      if (hasTech(nation, "DRONES_T3")) {
        magBonus += 2;
        upgradeTier = Math.max(upgradeTier, 3);
      }
      if (hasTech(nation, "DRONES_T4")) {
        hpBonus += 25;
        atkBonus += 10;
        upgradeTier = 4;
      }
      break;
    }
    case "MISSILE_SUB": {
      if (hasTech(nation, "AI_CHIPS_T2")) {
        hpBonus += 25;
        magBonus += 2;
        atkBonus += 6;
        sigMult *= 0.6;
        upgradeTier = 2;
      }
      if (hasTech(nation, "AI_CHIPS_T4")) {
        hpBonus += 35;
        magBonus += 2;
        atkBonus += 10;
        upgradeTier = Math.max(upgradeTier + 1, 3);
      }
      break;
    }
    case "CARRIER_GROUP": {
      if (hasTech(nation, "AI_CHIPS_T3")) {
        hpBonus += 60;
        magBonus += 4;
        atkBonus += 8;
        defBonus += 8;
        upgradeTier = 2;
      }
      if (hasTech(nation, "HYPERSONICS_T3")) {
        hpBonus += 25;
        defBonus += 5;
        upgradeTier = Math.max(upgradeTier + 1, 3);
      }
      break;
    }
    case "SAM_ABM": {
      if (hasTech(nation, "HYPERSONICS_T1")) {
        hpBonus += 20;
        magBonus += 2;
        upgradeTier = 2;
      }
      if (hasTech(nation, "HYPERSONICS_T3")) {
        hpBonus += 25;
        magBonus += 2;
        upgradeTier = 3;
      }
      break;
    }
    case "OTH_RADAR": {
      if (hasTech(nation, "CYBER_T1")) {
        hpBonus += 20;
        upgradeTier = 2;
      }
      break;
    }
    case "MISSILE_COMPLEX": {
      if (hasTech(nation, "LOGISTICS_T4")) {
        hpBonus += Math.round(bp.maxHp * 0.4);
        sigMult *= 0.72;
        upgradeTier = 2;
      }
      if (hasTech(nation, "HYPERSONICS_T4")) {
        upgradeTier = Math.max(upgradeTier + 1, 3);
      }
      break;
    }
  }

  return {
    maxHp: bp.maxHp + hpBonus,
    magazineMax: bp.magazineMax + magBonus,
    atkBonus,
    defBonus,
    sigMult,
    upgradeTier,
  };
}

export function syncUnitTechStats(nation: NationState | undefined, unit: UnitState): void {
  const bonuses = computeUnitTechBonuses(nation, unit.type);
  unit.upgradeTier = bonuses.upgradeTier;

  if (bonuses.maxHp > unit.maxHp) {
    const delta = bonuses.maxHp - unit.maxHp;
    unit.maxHp = bonuses.maxHp;
    unit.hp = Math.min(unit.maxHp, unit.hp + delta);
  }

  if (bonuses.magazineMax > unit.magazineMax) {
    const delta = bonuses.magazineMax - unit.magazineMax;
    unit.magazineMax = bonuses.magazineMax;
    unit.magazine = Math.min(unit.magazineMax, unit.magazine + delta);
  }
}

export function upgradeNationUnits(state: GameState, nationId: NationId): void {
  const nation = state.nations[nationId];
  if (!nation) return;
  for (const unit of Object.values(state.units)) {
    if (unit.nationId === nationId && unit.hp > 0) {
      syncUnitTechStats(nation, unit);
    }
  }
}

export function canNationBuildNuclearWarheads(nation: NationState | undefined): boolean {
  if (!nation) return false;
  return (
    (NUCLEAR_ARSENALS_2024[nation.id] ?? 0) > 0 ||
    nation.nuclearWarheads > 0 ||
    (nation.warheadQueue?.length ?? 0) > 0 ||
    nation.researchedTechs.includes("HYPERSONICS_T2")
  );
}

/** Extra advantage an attacker needs before a fully dug-in unit gives any ground. */
const TRENCH_HOLD = 0.4;
/** Trenches lost per tick of being driven back, times how lopsided the fight is. */
const TRENCH_LOSS_PER_PUSH = 0.01;
/** War exhaustion (0..100) each fighting unit adds per tick. A long front takes most of a year to wear a country out. */
const EXHAUSTION_PER_FIGHT = 0.014;
/** Losses per tick for a unit in the open against an equal attacker. */
const ORG_LOSS_PER_TICK = 1.7;
const HP_LOSS_PER_TICK = 0.75;
/** Replacements reach units in contact at this share of the normal recovery rate. */
const CONTACT_REPLACEMENT_RATE = 0.35;
/** A unit under assault gets almost no rest, so a concentrated attack can wear it down. */
const ASSAULTED_REPLACEMENT_RATE = 0.05;

export function spawnUnit(
  state: GameState,
  nationId: NationId,
  type: UnitType,
  pos: GeoPoint,
  customName?: string,
): UnitState {
  const bp = UNIT_BLUEPRINTS[type];
  const nation = state.nations[nationId];
  const bonuses = computeUnitTechBonuses(nation, type);
  const maxHp = bonuses.maxHp;
  const magazineMax = bonuses.magazineMax;

  if (isRegionalSupportUnitType(type)) {
    addRegionalSupportForUnitType(nation, type, 1);
    const normPos: GeoPoint = {
      lon: normalizeLon(pos.lon),
      lat: clampLat(pos.lat),
      altKm: pos.altKm ?? 0,
    };
    return {
      id: `reg_unit_${nationId}_${type}_${state.tick}`,
      nationId,
      type,
      name: customName ?? `${nationId} Regional ${bp.name}`,
      pos: normPos,
      headingRad: 0,
      hp: maxHp,
      maxHp,
      org: bp.maxOrg,
      maxOrg: bp.maxOrg,
      supplyStock: 1.0,
      entrenchment: 0,
      magazine: magazineMax,
      magazineMax,
      reloadProgress: 0,
      emcon: false,
      airStance: type === "STRIKE_WING" ? "CAP" : "STRIKE",
      revealUntilTick: state.tick + 12,
      waypoints: [],
      posture: "HOLD",
      encircled: false,
    };
  }

  let sameTypeCount = 1;
  for (const existing of Object.values(state.units)) {
    if (existing.nationId === nationId && existing.type === type) {
      sameTypeCount += 1;
    }
  }

  const placedPos = resolveValidUnitPlacement(state, nationId, type, pos);
  const id = nextUnitId(state, nationId);
  const unit: UnitState = {
    id,
    nationId,
    type,
    name: customName ?? `${nationId} ${ordinalSuffix(sameTypeCount)} ${bp.name}`,
    pos: placedPos,
    headingRad: 0,
    hp: maxHp,
    maxHp,
    org: bp.maxOrg,
    maxOrg: bp.maxOrg,
    supplyStock: 1.0,
    entrenchment: bp.domain === "GROUND" ? 0.18 : 0,
    magazine: magazineMax,
    magazineMax,
    reloadProgress: 0,
    emcon: false,
    airStance: "STRIKE",
    revealUntilTick: -1,
    waypoints: [],
    posture: "HOLD",
    encircled: false,
    upgradeTier: bonuses.upgradeTier,
  };

  state.units[unit.id] = unit;
  return unit;
}

interface OobEntry {
  readonly type: UnitType;
  readonly lon: number;
  readonly lat: number;
  readonly name: string;
  readonly posture?: UnitState["posture"];
  readonly emcon?: boolean;
  readonly airStance?: UnitState["airStance"];
}

// Unified Physical Map OOB: All 9 Unit Types Spawn on the Map & Auto-Engage Detected War Enemies Within Range!
const INITIAL_OOB_2024: Readonly<Record<NationId, readonly OobEntry[]>> = {
  USA: [
    { type: "CARRIER_GROUP", lon: 132.0, lat: 24.0, name: "CVN-73 George Washington (7th Fleet)" },
    { type: "CARRIER_GROUP", lon: 26.0, lat: 34.5, name: "CVN-75 Harry S. Truman (6th Fleet)" },
    { type: "CARRIER_GROUP", lon: -72.0, lat: 36.0, name: "CVN-78 Gerald R. Ford (2nd Fleet)" },
    { type: "MISSILE_SUB", lon: 146.5, lat: 27.5, name: "USS Ohio SSGN Pacific Patrol" },
    { type: "MISSILE_SUB", lon: -34.0, lat: 53.5, name: "USS Virginia SSGN Atlantic Patrol" },
    { type: "MISSILE_SUB", lon: 61.5, lat: 20.5, name: "USS Georgia SSGN Arabian Sea" },
    { type: "MECH_ARMOR", lon: -77.2, lat: 38.8, name: "3rd Infantry Division (East)" },
    { type: "MECH_ARMOR", lon: -97.7, lat: 31.1, name: "1st Cavalry Division (Fort Cavazos)" },
    { type: "MECH_ARMOR", lon: -117.4, lat: 33.3, name: "1st Marine Expeditionary Force" },
    { type: "SPEC_OPS", lon: -80.2, lat: 35.1, name: "82nd Airborne / JSOC Task Force" },
    { type: "STRIKE_WING", lon: -75.8, lat: 37.0, name: "1st Fighter Wing (F-22 Raptor)", airStance: "CAP" },
    { type: "STRIKE_WING", lon: -112.0, lat: 41.1, name: "388th Fighter Wing (F-35A)", airStance: "STRIKE" },
    { type: "STRIKE_WING", lon: -147.1, lat: 64.7, name: "354th Indo-Pac Strike Wing", airStance: "CAP" },
    { type: "DRONE_SWARM", lon: -115.6, lat: 36.6, name: "432nd Autonomous Reaper Wing" },
    { type: "SAM_ABM", lon: -76.7, lat: 39.6, name: "NCR Patriot / THAAD Shield" },
    { type: "SAM_ABM", lon: -120.5, lat: 34.7, name: "Vandenberg GMD ABM Complex" },
    { type: "OTH_RADAR", lon: -70.5, lat: 41.8, name: "Cape Cod PAVE PAWS Radar" },
    { type: "OTH_RADAR", lon: -121.4, lat: 39.1, name: "Beale PAVE PAWS Radar" },
    { type: "OTH_RADAR", lon: -149.2, lat: 64.3, name: "Clear Space Force OTH Radar" },
    { type: "MISSILE_COMPLEX", lon: -104.8, lat: 41.1, name: "90th Missile Wing (Strategic / PrSM)" },
    { type: "MISSILE_COMPLEX", lon: -111.2, lat: 47.5, name: "341st Missile Wing (Strategic)" },
  ],
  CHN: [
    { type: "CARRIER_GROUP", lon: 115.0, lat: 19.0, name: "CNS Shandong CSG (South China Sea)" },
    { type: "CARRIER_GROUP", lon: 123.5, lat: 26.8, name: "CNS Fujian CSG (East China Sea)" },
    { type: "MISSILE_SUB", lon: 113.0, lat: 16.5, name: "Type 094A Jin SSBN Bastion" },
    { type: "MISSILE_SUB", lon: 128.5, lat: 21.5, name: "Type 093B Shang SSGN Patrol" },
    { type: "MECH_ARMOR", lon: 118.1, lat: 24.7, name: "73rd Group Army (Fujian Front)" },
    { type: "MECH_ARMOR", lon: 120.1, lat: 30.3, name: "72nd Amphibious Group Army" },
    { type: "MECH_ARMOR", lon: 115.6, lat: 39.0, name: "82nd Central Guard Group Army" },
    { type: "MECH_ARMOR", lon: 113.3, lat: 23.2, name: "74th Southern Group Army" },
    { type: "SPEC_OPS", lon: 114.3, lat: 30.6, name: "PLAAF 15th Airborne Corps" },
    { type: "STRIKE_WING", lon: 119.3, lat: 26.4, name: "Eastern Theater J-20 Stealth Wing", airStance: "STRIKE" },
    { type: "STRIKE_WING", lon: 117.6, lat: 39.4, name: "Northern Theater J-20 Wing", airStance: "CAP" },
    { type: "DRONE_SWARM", lon: 117.2, lat: 24.2, name: "Xiamen GJ-11 / Loitering Swarm" },
    { type: "DRONE_SWARM", lon: 119.4, lat: 27.6, name: "Strait Autonomous Swarm Regt" },
    { type: "SAM_ABM", lon: 116.4, lat: 40.3, name: "Beijing HQ-9B / HQ-19 ABM Ring" },
    { type: "SAM_ABM", lon: 121.4, lat: 31.2, name: "Shanghai East Coast IADS" },
    { type: "SAM_ABM", lon: 118.8, lat: 25.3, name: "Fujian Strait S-400 Umbrella" },
    { type: "OTH_RADAR", lon: 117.5, lat: 26.1, name: "Huian Large Phased-Array Radar" },
    { type: "OTH_RADAR", lon: 121.2, lat: 37.4, name: "Shandong Bohai OTH Radar" },
    { type: "MISSILE_COMPLEX", lon: 117.3, lat: 30.5, name: "PLARF 61st Base (DF-17 / DF-16 SRBM)" },
    { type: "MISSILE_COMPLEX", lon: 115.2, lat: 27.2, name: "PLARF Eastern Theater SRBM Brigade" },
  ],
  RUS: [
    { type: "MECH_ARMOR", lon: 37.75, lat: 49.75, name: "1st Guards Tank Army (Kupiansk)", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 37.9, lat: 48.2, name: "Center Grouping (Pokrovsk Axis)", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 38.25, lat: 49.0, name: "8th Combined Arms Army (Donbas)", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 35.85, lat: 47.2, name: "58th Combined Arms Army (Zaporizhzhia)", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 34.2, lat: 46.65, name: "Dnepr Army Grouping (Kherson)", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 38.7, lat: 47.95, name: "51st Combined Arms Army (Donetsk)", posture: "HOLD" },
    { type: "MECH_ARMOR", lon: 37.2, lat: 47.2, name: "36th Combined Arms Army (Mariupol)", posture: "HOLD" },
    { type: "MECH_ARMOR", lon: 35.7, lat: 51.45, name: "44th Army Corps (Kursk)", posture: "HOLD" },
    { type: "MECH_ARMOR", lon: 37.5, lat: 55.5, name: "2nd Taman Guards Motor Rifle Div" },
    { type: "MECH_ARMOR", lon: 68.5, lat: 55.1, name: "90th Guards Tank Div (Central MD / Urals)" },
    { type: "SPEC_OPS", lon: 39.2, lat: 51.7, name: "VDV 76th Guards Air Assault" },
    { type: "DRONE_SWARM", lon: 39.2, lat: 48.2, name: "Lancet / Geran-2 Frontline Regt" },
    { type: "DRONE_SWARM", lon: 38.2, lat: 50.9, name: "Belgorod Autonomous UAV Wing" },
    { type: "STRIKE_WING", lon: 40.9, lat: 47.5, name: "4th Air Army Su-34/Su-35S Wing", airStance: "STRIKE" },
    { type: "STRIKE_WING", lon: 30.4, lat: 59.8, name: "6th Air Defense Fighter Wing", airStance: "CAP" },
    { type: "MISSILE_SUB", lon: 33.8, lat: 71.8, name: "K-560 Severodvinsk (Barents Patrol)" },
    { type: "MISSILE_SUB", lon: 152.5, lat: 51.5, name: "K-552 Knyaz Oleg (Pacific Bastion)" },
    { type: "SAM_ABM", lon: 34.3, lat: 45.2, name: "Crimea S-400 Triumf Shield" },
    { type: "SAM_ABM", lon: 39.7, lat: 47.1, name: "Rostov Southern MD S-400" },
    { type: "SAM_ABM", lon: 38.4, lat: 56.1, name: "Moscow A-235 Nudol ABM Ring" },
    { type: "OTH_RADAR", lon: 41.0, lat: 44.9, name: "Armavir Voronezh-DM OTH Radar" },
    { type: "OTH_RADAR", lon: 57.2, lat: 65.1, name: "Pechora Arctic Early Warning Radar" },
    { type: "MISSILE_COMPLEX", lon: 39.4, lat: 50.2, name: "Iskander-M Operational SRBM Bde" },
    { type: "MISSILE_COMPLEX", lon: 41.5, lat: 56.9, name: "Teikovo Strategic Missile Division" },
  ],
  UKR: [
    { type: "MECH_ARMOR", lon: 36.9, lat: 49.72, name: "92nd Assault Brigade (Kharkiv-Kupiansk)", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 35.95, lat: 50.1, name: "14th Separate Mech Brigade (Kharkiv)", posture: "HOLD" },
    { type: "MECH_ARMOR", lon: 37.05, lat: 48.2, name: "47th Magura Mech Brigade (Pokrovsk)", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 37.2, lat: 48.95, name: "3rd Separate Assault Brigade (Donbas)", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 35.4, lat: 47.65, name: "128th Mountain Assault (Zaporizhzhia)", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 34.85, lat: 48.55, name: "93rd Kholodnyi Yar Brigade (Dnipro)", posture: "HOLD" },
    { type: "MECH_ARMOR", lon: 34.7, lat: 51.0, name: "82nd Air Assault Brigade (Sumy)", posture: "HOLD" },
    { type: "MECH_ARMOR", lon: 36.3, lat: 47.95, name: "72nd Mechanized Brigade (Velyka Novosilka)", posture: "HOLD" },
    { type: "SPEC_OPS", lon: 33.75, lat: 47.15, name: "36th Marine / HUR Special Group", posture: "FRONTLINE" },
    { type: "MECH_ARMOR", lon: 30.55, lat: 50.45, name: "1st Presidential Brigade (Kyiv)" },
    { type: "DRONE_SWARM", lon: 36.15, lat: 48.65, name: "Birds of Magyar FPV Swarm Wing" },
    { type: "DRONE_SWARM", lon: 33.6, lat: 49.1, name: "Unmanned Systems Forces Regt" },
    { type: "STRIKE_WING", lon: 28.6, lat: 49.3, name: "204th F-16AM Tactical Aviation Wing", airStance: "STRIKE" },
    { type: "SAM_ABM", lon: 29.7, lat: 50.35, name: "Kyiv Patriot PAC-3 Umbrella" },
    { type: "SAM_ABM", lon: 33.9, lat: 48.45, name: "Dnipro Mobile Air Defense Group" },
    { type: "OTH_RADAR", lon: 27.0, lat: 49.9, name: "Western Ukraine Phased-Array Radar" },
    { type: "MISSILE_COMPLEX", lon: 31.8, lat: 49.4, name: "19th Missile Bde (ATACMS / Neptune)" },
  ],
  DEU: [
    { type: "MECH_ARMOR", lon: 13.4, lat: 52.5, name: "1. Panzerdivision (Berlin)" },
    { type: "MECH_ARMOR", lon: 9.9, lat: 49.8, name: "10. Panzerdivision (South)" },
    { type: "SPEC_OPS", lon: 8.7, lat: 48.7, name: "Kommando Spezialkraefte (KSK)" },
    { type: "STRIKE_WING", lon: 12.3, lat: 53.9, name: "TaktLwG 73 Eurofighter Wing", airStance: "CAP" },
    { type: "SAM_ABM", lon: 12.4, lat: 52.0, name: "Berlin Arrow-3 / IRIS-T Shield" },
    { type: "OTH_RADAR", lon: 9.7, lat: 53.6, name: "Luftwaffe Northern Radar Station" },
  ],
  FRA: [
    { type: "CARRIER_GROUP", lon: 5.8, lat: 42.1, name: "FS Charles de Gaulle CSG (Med)" },
    { type: "MISSILE_SUB", lon: -7.5, lat: 47.4, name: "FS Le Triomphant SSBN Patrol" },
    { type: "MECH_ARMOR", lon: 2.35, lat: 48.86, name: "2e Brigade Blindee (Ile-de-France)" },
    { type: "SPEC_OPS", lon: 1.44, lat: 43.6, name: "11e Brigade Parachutiste" },
    { type: "STRIKE_WING", lon: 4.9, lat: 47.3, name: "4e Escadre de Chasse Rafale", airStance: "STRIKE" },
    { type: "SAM_ABM", lon: 3.2, lat: 48.6, name: "Paris SAMP/T Mamba Shield" },
    { type: "OTH_RADAR", lon: 4.8, lat: 45.7, name: "Lyon Air Defense Radar" },
  ],
  GBR: [
    { type: "CARRIER_GROUP", lon: -5.2, lat: 58.9, name: "HMS Queen Elizabeth CSG (North Atlantic)" },
    { type: "MISSILE_SUB", lon: -11.5, lat: 56.5, name: "HMS Vanguard SSBN Deterrent" },
    { type: "MECH_ARMOR", lon: -1.8, lat: 51.2, name: "3rd UK Division (Iron Division)" },
    { type: "SPEC_OPS", lon: -3.4, lat: 50.8, name: "16 Air Assault / 22 SAS" },
    { type: "STRIKE_WING", lon: -0.2, lat: 53.1, name: "RAF Coningsby Typhoon Wing", airStance: "STRIKE" },
    { type: "SAM_ABM", lon: -0.12, lat: 51.5, name: "London Sky Sabre / IADS" },
    { type: "OTH_RADAR", lon: -0.67, lat: 54.36, name: "RAF Fylingdales BMEWS Radar" },
  ],
  POL: [
    { type: "MECH_ARMOR", lon: 21.8, lat: 52.2, name: "18th Iron Mechanized Division" },
    { type: "MECH_ARMOR", lon: 20.6, lat: 53.7, name: "16th Pomeranian Mech Div (Suwalki)" },
    { type: "MECH_ARMOR", lon: 15.6, lat: 51.6, name: "11th Lubuska Armored Cavalry" },
    { type: "STRIKE_WING", lon: 18.8, lat: 51.6, name: "32nd Tactical F-35/F-16 Wing", airStance: "STRIKE" },
    { type: "DRONE_SWARM", lon: 22.8, lat: 51.2, name: "Gladius Reconnaissance Swarm" },
    { type: "SAM_ABM", lon: 20.5, lat: 52.3, name: "Warsaw Wisla Patriot Umbrella" },
    { type: "OTH_RADAR", lon: 22.1, lat: 50.2, name: "Eastern Flank Long-Range Radar" },
  ],
  ISR: [
    { type: "SAM_ABM", lon: 34.85, lat: 32.08, name: "Tel Aviv Arrow-3 / Iron Dome Shield" },
    { type: "MECH_ARMOR", lon: 35.35, lat: 32.78, name: "36th Ga'ash Armored Division" },
    { type: "SPEC_OPS", lon: 35.2, lat: 31.65, name: "98th Ha-Esh Paratroopers" },
    { type: "STRIKE_WING", lon: 34.75, lat: 31.1, name: "Nevatim F-35I Adir Wing", airStance: "STRIKE" },
    { type: "OTH_RADAR", lon: 35.0, lat: 30.3, name: "Dimona X-Band Early Warning Radar" },
    { type: "MISSILE_COMPLEX", lon: 34.9, lat: 31.7, name: "Jericho Strategic Missile Wing" },
  ],
  IRN: [
    { type: "MISSILE_COMPLEX", lon: 51.7, lat: 32.6, name: "IRGC Isfahan Fattah/Khorramshahr Base" },
    { type: "MISSILE_COMPLEX", lon: 47.1, lat: 34.3, name: "Kermanshah Underground SRBM Silo" },
    { type: "DRONE_SWARM", lon: 52.5, lat: 29.6, name: "Shahed-136 Strategic Swarm Wing" },
    { type: "DRONE_SWARM", lon: 56.3, lat: 27.2, name: "Hormuz Coastal UAV Brigade" },
    { type: "MECH_ARMOR", lon: 48.7, lat: 31.3, name: "92nd Ahvaz Armored Division" },
    { type: "MECH_ARMOR", lon: 51.4, lat: 35.7, name: "Tehran IRGC Defense Corps" },
    { type: "SPEC_OPS", lon: 50.2, lat: 36.3, name: "Quds / Saberin Special Brigade" },
    { type: "SAM_ABM", lon: 52.2, lat: 35.4, name: "Tehran Bavar-373 / S-300PMU2" },
    { type: "SAM_ABM", lon: 51.6, lat: 33.6, name: "Natanz Nuclear Site Air Defense" },
    { type: "OTH_RADAR", lon: 49.6, lat: 32.2, name: "Ghadir Phased-Array OTH Radar" },
  ],
  TWN: [
    { type: "SAM_ABM", lon: 121.0, lat: 24.8, name: "Hsinchu Fab Patriot PAC-3 / TK-III" },
    { type: "MECH_ARMOR", lon: 121.45, lat: 25.05, name: "6th Army Corps (Northern Shield)" },
    { type: "MECH_ARMOR", lon: 120.35, lat: 22.65, name: "8th Army Corps (Kaohsiung)" },
    { type: "STRIKE_WING", lon: 120.6, lat: 24.1, name: "ROCAF F-16V Viper Wing", airStance: "CAP" },
    { type: "DRONE_SWARM", lon: 120.3, lat: 23.4, name: "Strait Asymmetric Hellscape Swarm" },
    { type: "OTH_RADAR", lon: 121.2, lat: 24.4, name: "Leshan PAVE PAWS Early Warning Radar" },
  ],
  IND: [
    { type: "CARRIER_GROUP", lon: 71.2, lat: 16.5, name: "INS Vikrant Carrier Strike Group" },
    { type: "MISSILE_SUB", lon: 85.5, lat: 15.0, name: "INS Arihant SSBN Patrol" },
    { type: "MECH_ARMOR", lon: 76.8, lat: 30.4, name: "II Strike Corps (Kharga)" },
    { type: "MECH_ARMOR", lon: 77.2, lat: 28.6, name: "New Delhi Capital Corps" },
    { type: "MECH_ARMOR", lon: 88.2, lat: 26.7, name: "XVII Mountain Strike Corps" },
    { type: "STRIKE_WING", lon: 75.6, lat: 30.9, name: "IAF Ambala Rafale Wing", airStance: "STRIKE" },
    { type: "SAM_ABM", lon: 76.5, lat: 28.3, name: "New Delhi S-400 Sudarshan Shield" },
    { type: "OTH_RADAR", lon: 75.8, lat: 31.8, name: "IAF Swordfish ABM Radar" },
    { type: "MISSILE_COMPLEX", lon: 85.8, lat: 20.3, name: "Agni / Pralay Missile Command" },
  ],
  PAK: [
    { type: "MECH_ARMOR", lon: 73.2, lat: 33.7, name: "I Strike Corps (Islamabad-Mangla)" },
    { type: "MECH_ARMOR", lon: 74.2, lat: 31.5, name: "IV Corps (Lahore Front)" },
    { type: "STRIKE_WING", lon: 72.1, lat: 33.0, name: "PAF J-10C / JF-17 Block III Wing", airStance: "STRIKE" },
    { type: "SAM_ABM", lon: 72.6, lat: 33.9, name: "Islamabad HQ-9P Air Defense" },
    { type: "MISSILE_COMPLEX", lon: 71.4, lat: 32.1, name: "Shaheen Tactical Missile Group" },
  ],
  KOR: [
    { type: "MECH_ARMOR", lon: 127.1, lat: 37.6, name: "VII Maneuver Corps (Seoul)" },
    { type: "MECH_ARMOR", lon: 128.4, lat: 37.9, name: "III Mountain Corps (DMZ East)" },
    { type: "STRIKE_WING", lon: 127.9, lat: 36.8, name: "17th Fighter Wing (F-35A)", airStance: "STRIKE" },
    { type: "DRONE_SWARM", lon: 126.7, lat: 37.0, name: "ROK Drone Operations Command" },
    { type: "SAM_ABM", lon: 127.2, lat: 36.0, name: "Seoul THAAD / L-SAM Umbrella" },
    { type: "OTH_RADAR", lon: 128.6, lat: 36.3, name: "Green Pine Early Warning Radar" },
    { type: "MISSILE_COMPLEX", lon: 127.4, lat: 35.3, name: "Hyunmoo SRBM Strategic Cmd" },
  ],
  PRK: [
    { type: "MECH_ARMOR", lon: 125.8, lat: 39.0, name: "Pyongyang Defense Command" },
    { type: "MECH_ARMOR", lon: 126.4, lat: 38.2, name: "II Forward Corps (Kaesong DMZ)" },
    { type: "SPEC_OPS", lon: 127.4, lat: 39.15, name: "XI Storm Corps (SOF)" },
    { type: "SAM_ABM", lon: 125.2, lat: 39.6, name: "Pyongyang Pongae-5 SAM Ring" },
    { type: "MISSILE_COMPLEX", lon: 126.3, lat: 40.1, name: "Hwasong / KN-23 SRBM Regt" },
  ],
  JPN: [
    { type: "CARRIER_GROUP", lon: 140.3, lat: 34.6, name: "JMSDF Kaga Escort Flotilla" },
    { type: "MECH_ARMOR", lon: 141.3, lat: 43.1, name: "JGSDF 7th Armored Division (Hokkaido)" },
    { type: "MECH_ARMOR", lon: 139.75, lat: 35.7, name: "1st Division (Tokyo Defense)" },
    { type: "STRIKE_WING", lon: 141.35, lat: 40.7, name: "JASDF 3rd Air Wing (F-35A)", airStance: "CAP" },
    { type: "SAM_ABM", lon: 138.8, lat: 35.5, name: "Tokyo Aegis / Patriot PAC-3 Shield" },
    { type: "SAM_ABM", lon: 130.4, lat: 33.6, name: "Kyushu Western ABM Umbrella" },
    { type: "OTH_RADAR", lon: 140.1, lat: 39.9, name: "J/FPS-7 Phased-Array Radar" },
  ],
  TUR: [
    { type: "MECH_ARMOR", lon: 29.0, lat: 41.1, name: "1st Army (Thrace / Istanbul)" },
    { type: "MECH_ARMOR", lon: 32.9, lat: 39.9, name: "4th Corps (Ankara)" },
    { type: "MECH_ARMOR", lon: 35.3, lat: 37.0, name: "2nd Army (Southern Anatolia)" },
    { type: "DRONE_SWARM", lon: 33.8, lat: 39.2, name: "Bayraktar Akinci / TB2 Wing" },
    { type: "STRIKE_WING", lon: 31.8, lat: 40.1, name: "TuAF 4th Main Jet Base Wing", airStance: "STRIKE" },
    { type: "SAM_ABM", lon: 32.4, lat: 39.2, name: "Ankara Siper / S-400 Shield" },
    { type: "OTH_RADAR", lon: 37.8, lat: 38.3, name: "Kurecik Early Warning Radar" },
  ],
  SAU: [
    { type: "MECH_ARMOR", lon: 46.8, lat: 24.6, name: "RSLF King Abdulaziz Mech Brigade" },
    { type: "MECH_ARMOR", lon: 39.2, lat: 21.5, name: "Western Region Armored Brigade" },
    { type: "STRIKE_WING", lon: 47.6, lat: 24.1, name: "RSAF F-15SA Strike Wing", airStance: "STRIKE" },
    { type: "SAM_ABM", lon: 46.0, lat: 25.0, name: "Riyadh THAAD / Patriot PAC-3" },
    { type: "SAM_ABM", lon: 49.9, lat: 26.3, name: "Dhahran Energy Terminal ABM" },
  ],
  BRA: [
    { type: "MECH_ARMOR", lon: -47.9, lat: -15.8, name: "Planalto Presidential Brigade" },
    { type: "MECH_ARMOR", lon: -46.6, lat: -23.6, name: "2nd Army Division (Sao Paulo)" },
    { type: "SPEC_OPS", lon: -43.3, lat: -22.9, name: "Brazilian Parachute Infantry Bde" },
    { type: "STRIKE_WING", lon: -48.9, lat: -16.6, name: "1st Air Defense Group (Gripen E)", airStance: "CAP" },
  ],
  CAN: [
    { type: "MECH_ARMOR", lon: -75.7, lat: 45.4, name: "2 Canadian Mechanized Brigade" },
    { type: "MECH_ARMOR", lon: -113.5, lat: 53.5, name: "1 Canadian Mechanized Brigade" },
    { type: "STRIKE_WING", lon: -110.3, lat: 54.4, name: "4 Wing Cold Lake Fighter Sq", airStance: "CAP" },
    { type: "OTH_RADAR", lon: -68.5, lat: 63.7, name: "NORAD Arctic Over-the-Horizon Radar" },
  ],
  AUS: [
    { type: "MECH_ARMOR", lon: 149.1, lat: -35.3, name: "1st Australian Division (Canberra)" },
    { type: "MECH_ARMOR", lon: 153.0, lat: -27.4, name: "7th Combat Brigade (Brisbane)" },
    { type: "STRIKE_WING", lon: 151.8, lat: -32.8, name: "RAAF No. 81 Wing (F-35A)", airStance: "STRIKE" },
    { type: "OTH_RADAR", lon: 133.9, lat: -23.7, name: "Jindalee JORN Over-the-Horizon Radar" },
  ],
  EGY: [
    { type: "MECH_ARMOR", lon: 31.3, lat: 30.1, name: "Central Military Zone Armored Div" },
    { type: "MECH_ARMOR", lon: 32.3, lat: 30.6, name: "Second Field Army (Suez Shield)" },
    { type: "STRIKE_WING", lon: 30.4, lat: 30.8, name: "EAF Rafale Tactical Wing", airStance: "STRIKE" },
    { type: "SAM_ABM", lon: 31.1, lat: 29.3, name: "Cairo S-300VM Antey Shield" },
  ],
};

export function seedInitialMilitary2024(state: GameState): void {
  const customNationIds = new Set<NationId>(Object.keys(INITIAL_OOB_2024));

  for (const [nationId, entries] of Object.entries(INITIAL_OOB_2024)) {
    if (!state.nations[nationId]) continue;
    for (const entry of entries) {
      const unit = spawnUnit(state, nationId, entry.type, { lon: entry.lon, lat: entry.lat }, entry.name);
      if (entry.posture) {
        unit.posture = entry.posture;
        // A posture in the order of battle marks a line held since long before the campaign starts
        unit.entrenchment = MAX_ENTRENCHMENT;
      }
      if (entry.emcon !== undefined) unit.emcon = entry.emcon;
      if (entry.airStance) unit.airStance = entry.airStance;
    }
  }

  // Index capital/primary city for every sovereign country
  const capitalByCountry: Record<NationId, GeoPoint> = {};
  for (const city of Object.values(state.cities)) {
    if (city.isCapital || !capitalByCountry[city.countryId]) {
      capitalByCountry[city.countryId] = city.pos;
    }
  }
  for (const seed of WORLD_CITIES) {
    if (!capitalByCountry[seed.countryId] || seed.isCapital) {
      if (!capitalByCountry[seed.countryId]) {
        capitalByCountry[seed.countryId] = { lon: seed.lon, lat: seed.lat };
      }
    }
  }

  // Spawn maneuver garrisons at every remaining sovereign country's capital
  for (const nation of Object.values(state.nations)) {
    if (!nation.alive || customNationIds.has(nation.id)) continue;
    const geom = COUNTRY_GEOM_BY_ID[nation.id];
    const pos =
      capitalByCountry[nation.id] ??
      (geom ? { lon: geom.labelPos[0], lat: geom.labelPos[1] } : { lon: 0, lat: 0 });
    spawnUnit(state, nation.id, "MECH_ARMOR", pos, `${nation.id} 1st Armored Brigade`);

    if (nation.gdpB >= 220 || nation.popM >= 45) {
      const infPos = destinationGeo(pos, 1.1, 82);
      spawnUnit(state, nation.id, "SPEC_OPS", infPos, `${nation.id} 1st Infantry Brigade`);
    }
  }

  // Ensure initial physical units have crisp non-overlapping tactical spacing
  applyPhysicalUnitSeparation(state, 3);
}

interface CachedObserverSensors {
  builtAtTick: number;
  builtCyberCount: number;
  postureSig: number;
  alliedSet: Set<NationId>;
  satSweeps: Array<{ center: GeoPoint; endPos?: GeoPoint; radiusKm: number }>;
  unitEmitters: Array<{ lon: number; lat: number; sensorKm: number; hasSubAi: boolean }>;
  cityEmitters: Array<{ lon: number; lat: number; sensorKm: number }>;
  detectedCache: Map<UnitId, { qlon: number; qlat: number; hit: boolean }>;
}

interface SharedSensorTickIndex {
  tick: number;
  unitCount: number;
  cyberCount: number;
  unitsByNation: Map<NationId, UnitState[]>;
  citiesByController: Map<NationId, CityState[]>;
}

const observerSensorCacheMap = new WeakMap<GameState, Map<NationId, CachedObserverSensors>>();
const sharedSensorIndexMap = new WeakMap<GameState, SharedSensorTickIndex>();

function getSharedSensorTickIndex(state: GameState): SharedSensorTickIndex {
  const unitList = Object.values(state.units);
  const existing = sharedSensorIndexMap.get(state);
  if (
    existing &&
    existing.tick === state.tick &&
    existing.unitCount === unitList.length &&
    existing.cyberCount === state.cyberEffects.length
  ) {
    return existing;
  }

  const unitsByNation = new Map<NationId, UnitState[]>();
  for (let i = 0; i < unitList.length; i++) {
    const u = unitList[i];
    if (u.hp <= 0) continue;
    let arr = unitsByNation.get(u.nationId);
    if (!arr) {
      arr = [];
      unitsByNation.set(u.nationId, arr);
    }
    arr.push(u);
  }

  const citiesByController = new Map<NationId, CityState[]>();
  const cityList = Object.values(state.cities);
  for (let i = 0; i < cityList.length; i++) {
    const c = cityList[i];
    if (c.nodeHealth < 0.2) continue;
    let arr = citiesByController.get(c.controllerId);
    if (!arr) {
      arr = [];
      citiesByController.set(c.controllerId, arr);
    }
    arr.push(c);
  }

  const built: SharedSensorTickIndex = {
    tick: state.tick,
    unitCount: unitList.length,
    cyberCount: state.cyberEffects.length,
    unitsByNation,
    citiesByController,
  };
  sharedSensorIndexMap.set(state, built);
  return built;
}

function computeAlliedSensorPostureSig(
  state: GameState,
  idx: SharedSensorTickIndex,
  alliedSet: ReadonlySet<NationId>,
): number {
  let sig = 2166136261 >>> 0;
  for (const allyId of alliedSet) {
    const isrSats = state.nations[allyId]?.satellites?.ISR ?? 0;
    sig = Math.imul(sig ^ (isrSats + 17), 16777619) >>> 0;
    const allyUnits = idx.unitsByNation.get(allyId);
    if (!allyUnits) continue;
    for (let i = 0; i < allyUnits.length; i++) {
      const u = allyUnits[i];
      if (u.hp <= 0) continue;
      const qlon = (u.pos.lon * 20) | 0;
      const qlat = (u.pos.lat * 20) | 0;
      const movingBit = u.waypoints.length > 0 ? 1 : 0;
      const emconBit = u.emcon ? 2 : 0;
      sig = Math.imul(sig ^ qlon ^ (qlat << 11) ^ movingBit ^ emconBit, 16777619) >>> 0;
    }
  }
  return sig;
}

function getObserverSensorSnapshot(state: GameState, observerId: NationId): CachedObserverSensors {
  let byObserver = observerSensorCacheMap.get(state);
  if (!byObserver) {
    byObserver = new Map();
    observerSensorCacheMap.set(state, byObserver);
  }

  const idx = getSharedSensorTickIndex(state);
  const existing = byObserver.get(observerId);
  if (
    existing &&
    existing.builtAtTick === state.tick &&
    existing.builtCyberCount === state.cyberEffects.length &&
    existing.postureSig === computeAlliedSensorPostureSig(state, idx, existing.alliedSet)
  ) {
    return existing;
  }

  // Build observer's allied set once from observer's sparse relations + puppets (instead of scanning 526 units x 2!)
  const alliedSet = new Set<NationId>([observerId]);
  const obsNation = state.nations[observerId];
  if (obsNation) {
    if (obsNation.puppetOf) alliedSet.add(obsNation.puppetOf);
    for (const [peerId, edge] of Object.entries(obsNation.relations)) {
      if (edge.stance === "ALLY" || edge.stance === "STRATEGIC_PARTNER") {
        alliedSet.add(peerId);
      }
    }
  }
  for (const [nid, nat] of Object.entries(state.nations)) {
    if (!nat.alive || alliedSet.has(nid)) continue;
    if (
      nat.puppetOf === observerId ||
      (obsNation?.puppetOf && nat.puppetOf === obsNation.puppetOf) ||
      nat.relations[observerId]?.stance === "ALLY" ||
      nat.relations[observerId]?.stance === "STRATEGIC_PARTNER"
    ) {
      alliedSet.add(nid);
    }
  }

  const hasBlackouts = state.cyberEffects.some(
    (e) => e.ability === "CYBER_BLACKOUT" && e.expiresAtTick >= state.tick,
  );

  const satSweeps: CachedObserverSensors["satSweeps"] = [];
  for (const eff of state.cyberEffects) {
    if (eff.ability !== "SAT_RECON" || eff.expiresAtTick < state.tick) continue;
    if (!alliedSet.has(eff.actorId)) continue;
    satSweeps.push({ center: eff.center, endPos: eff.endPos, radiusKm: eff.radiusKm });
  }

  const unitEmitters: CachedObserverSensors["unitEmitters"] = [];
  for (const allyId of alliedSet) {
    const allyUnits = idx.unitsByNation.get(allyId);
    if (!allyUnits) continue;
    const obsNat = state.nations[allyId];
    const hasSubAi = hasTech(obsNat, "AI_CHIPS_T3");
    const hasCyberT1 = hasTech(obsNat, "CYBER_T1");
    const hasDronesT4 = hasTech(obsNat, "DRONES_T4");
    const isrSatCount = obsNat?.satellites?.ISR ?? 0;
    const isrPerSatBonus = hasTech(obsNat, "CYBER_T3") ? 0.32 : 0.25;
    const isrMult = 1 + isrSatCount * isrPerSatBonus;

    for (let ui = 0; ui < allyUnits.length; ui++) {
      const obsUnit = allyUnits[ui];
      if (hasBlackouts && isUnitBlackedOut(state, obsUnit)) continue;

      const obsBp = UNIT_BLUEPRINTS[obsUnit.type];
      let sensorKm = obsBp.sensorKm;
      if (obsUnit.type === "OTH_RADAR") {
        if (obsUnit.waypoints.length > 0) {
          sensorKm = 45;
        } else if (hasCyberT1) {
          sensorKm += 350;
        }
      } else if (obsUnit.type === "SAM_ABM") {
        sensorKm = obsUnit.emcon || obsUnit.waypoints.length > 0 ? 85 : obsBp.sensorKm;
      } else if (obsBp.domain === "GROUND" && hasDronesT4) {
        sensorKm += 100;
      }
      sensorKm *= isrMult;
      unitEmitters.push({
        lon: obsUnit.pos.lon,
        lat: obsUnit.pos.lat,
        sensorKm,
        hasSubAi,
      });
    }
  }

  const cityEmitters: CachedObserverSensors["cityEmitters"] = [];
  for (const allyId of alliedSet) {
    const cityNat = state.nations[allyId];
    if (!cityNat || !cityNat.alive) continue;
    const allyCities = idx.citiesByController.get(allyId);
    if (!allyCities) continue;
    const reg = ensureNationRegional(cityNat);
    const isrSatCount = cityNat.satellites?.ISR ?? 0;
    const isrPerSatBonus = hasTech(cityNat, "CYBER_T3") ? 0.32 : 0.25;
    const baseCitySensorKm = (210 + (reg.PLANES > 0 ? 150 : 0)) * (1 + isrSatCount * isrPerSatBonus);

    for (let ci = 0; ci < allyCities.length; ci++) {
      const city = allyCities[ci];
      if (hasBlackouts && isPointBlackedOutForNation(state, allyId, city.pos)) continue;
      cityEmitters.push({
        lon: city.pos.lon,
        lat: city.pos.lat,
        sensorKm: baseCitySensorKm,
      });
    }
  }

  const built: CachedObserverSensors = {
    builtAtTick: state.tick,
    builtCyberCount: state.cyberEffects.length,
    postureSig: computeAlliedSensorPostureSig(state, idx, alliedSet),
    alliedSet,
    satSweeps,
    unitEmitters,
    cityEmitters,
    detectedCache: new Map(),
  };
  byObserver.set(observerId, built);
  return built;
}

export function isUnitDetectedBy(state: GameState, unit: UnitState, observerId: NationId): boolean {
  return createDetector(state, observerId)(unit);
}

/**
 * `isUnitDetectedBy` for asking about many units in a row: the observer's sensors are only gathered once, so nothing may
 * move or switch its sensors on or off while the detector is in use.
 */
export function createDetector(state: GameState, observerId: NationId): (unit: UnitState) => boolean {
  let sensors: CachedObserverSensors | null = null;
  return (unit) => {
    if (unit.nationId === observerId) return true;
    if (areAllied(state, observerId, unit.nationId)) return true;
    if (unit.revealUntilTick >= state.tick) return true;
    sensors ??= getObserverSensorSnapshot(state, observerId);
    return isUnitSensed(state, unit, observerId, sensors);
  };
}

function isUnitSensed(
  state: GameState,
  unit: UnitState,
  observerId: NationId,
  snap: CachedObserverSensors,
): boolean {
  const uQlon = (unit.pos.lon * 250) | 0;
  const uQlat = (unit.pos.lat * 250) | 0;
  const cachedEntry = snap.detectedCache.get(unit.id);
  if (cachedEntry !== undefined && cachedEntry.qlon === uQlon && cachedEntry.qlat === uQlat) {
    return cachedEntry.hit;
  }

  // 1. Active orbital SAT_RECON sweeps
  for (let i = 0; i < snap.satSweeps.length; i++) {
    const eff = snap.satSweeps[i];
    const d = eff.endPos
      ? distanceToSegmentGeoKm(unit.pos, eff.center, eff.endPos)
      : haversineKm(unit.pos, eff.center);
    if (d <= eff.radiusKm) {
      snap.detectedCache.set(unit.id, { qlon: uQlon, qlat: uQlat, hit: true });
      return true;
    }
  }

  // 2. Friendly-controlled territory check (O(1) via interior boundary grid!)
  const terrCtrl = getTerritoryControllerAt(state, unit.pos);
  if (terrCtrl && snap.alliedSet.has(terrCtrl)) {
    snap.detectedCache.set(unit.id, { qlon: uQlon, qlat: uQlat, hit: true });
    return true;
  }

  // 3. Effective signature of target unit
  const targetNation = state.nations[unit.nationId];
  let effectiveSignature = UNIT_BLUEPRINTS[unit.type].signature;
  if (unit.type === "SAM_ABM" && unit.emcon) {
    effectiveSignature = 0.2;
  } else {
    effectiveSignature *= computeUnitTechBonuses(targetNation, unit.type).sigMult;
  }

  const isSub = unit.type === "MISSILE_SUB";
  const observerHasSubAi = isSub && hasTech(state.nations[observerId], "AI_CHIPS_T3");

  // 4. Pre-filtered friendly & allied unit sensor emitters
  for (let i = 0; i < snap.unitEmitters.length; i++) {
    const em = snap.unitEmitters[i];
    let detectRangeKm = em.sensorKm * effectiveSignature;
    if (isSub && (observerHasSubAi || em.hasSubAi)) {
      detectRangeKm *= 2.0;
    }
    if (fastTangentKm(em.lon, em.lat, unit.pos.lon, unit.pos.lat) > detectRangeKm * 1.2) {
      continue;
    }
    if (haversineKm({ lon: em.lon, lat: em.lat }, unit.pos) <= detectRangeKm) {
      snap.detectedCache.set(unit.id, { qlon: uQlon, qlat: uQlat, hit: true });
      return true;
    }
  }

  // 5. Pre-filtered friendly & allied city patrol sensors
  for (let i = 0; i < snap.cityEmitters.length; i++) {
    const ce = snap.cityEmitters[i];
    const detectRangeKm = ce.sensorKm * effectiveSignature;
    if (fastTangentKm(ce.lon, ce.lat, unit.pos.lon, unit.pos.lat) > detectRangeKm * 1.2) {
      continue;
    }
    if (haversineKm({ lon: ce.lon, lat: ce.lat }, unit.pos) <= detectRangeKm) {
      snap.detectedCache.set(unit.id, { qlon: uQlon, qlat: uQlat, hit: true });
      return true;
    }
  }

  snap.detectedCache.set(unit.id, { qlon: uQlon, qlat: uQlat, hit: false });
  return false;
}

export function estimateInterceptProbability(
  state: GameState,
  actorId: NationId,
  target: GeoPoint,
  profile: "CRUISE" | "BALLISTIC" | "HYPERSONIC",
): number {
  const targetNationId = resolveTargetNationAt(state, actorId, target);
  const relevantDefenders = new Set<NationId>();
  if (targetNationId) relevantDefenders.add(targetNationId);
  for (const defNation of Object.values(state.nations)) {
    if (!defNation.alive || defNation.id === actorId) continue;
    if (
      (targetNationId && areAllied(state, defNation.id, targetNationId)) ||
      areHostileOrAtWar(state, actorId, defNation.id)
    ) {
      relevantDefenders.add(defNation.id);
    }
  }
  const anchorsIndex =
    relevantDefenders.size > 0
      ? buildRegionalAnchorsIndex(state, relevantDefenders)
      : buildRegionalAnchorsIndex(state);
  const pks: number[] = [];

  for (const defNation of Object.values(state.nations)) {
    if (!defNation.alive || defNation.id === actorId || areAllied(state, actorId, defNation.id)) {
      continue;
    }
    if (
      targetNationId &&
      defNation.id !== targetNationId &&
      !areAllied(state, defNation.id, targetNationId) &&
      !areHostileOrAtWar(state, actorId, defNation.id)
    ) {
      continue;
    }
    const res = evaluateRegionalDefenderIntercept(
      state,
      defNation,
      target,
      profile,
      anchorsIndex.get(defNation.id),
      false,
    );
    if (res.eligible && res.pk > 0) {
      pks.push(res.pk);
    }
  }

  for (const u of Object.values(state.units)) {
    if (u.nationId === actorId || areAllied(state, actorId, u.nationId)) continue;
    if (
      targetNationId &&
      u.nationId !== targetNationId &&
      !areAllied(state, u.nationId, targetNationId) &&
      !areHostileOrAtWar(state, actorId, u.nationId)
    ) {
      continue;
    }
    const uHost = getEffectiveLandOwnerAtPoint(state, u.pos);
    if (uHost && uHost !== targetNationId && !canLaunchAttackFromHost(state, u.nationId, uHost, actorId)) {
      continue;
    }
    const res = evaluateShooterIntercept(state, u, target, profile, false);
    if (res.eligible && res.pk > 0) {
      pks.push(res.pk);
    }
  }

  if (pks.length === 0) return 0;
  pks.sort((a, b) => b - a);

  let pSurvive = 1.0;
  const maxContributors = Math.min(4, pks.length);
  for (let i = 0; i < maxContributors; i++) {
    pSurvive *= 1 - pks[i];
  }
  return clamp(1 - pSurvive, 0, 0.95);
}

/** A ground unit this worn out can no longer hold a line. */
const EXHAUSTED_ORG = 14;
/** Rested enough to count as fit for the line again. */
const RESTED_ORG = 35;
const THREAT_RADIUS_KM = 320;
const FALLBACK_DISTANCES_KM = [60, 85, 115, 150] as const;
const FALLBACK_TURNS_DEG = [0, 25, -25, 50, -50, 75, -75] as const;

/** Closest a withdrawing unit may brush past an enemy where the road bends. */
const WITHDRAW_MIN_GAP_KM = 75;

/** Whether a unit in contact is on its way out: its destination lies on the far side from this enemy. */
function isOrderedAwayFrom(unit: UnitState, foe: UnitState, gapKm: number, movesCloser: boolean): boolean {
  if (unit.posture !== "RETREAT" && unit.posture !== "MOVE") return false;
  if (movesCloser && gapKm < WITHDRAW_MIN_GAP_KM) return false;
  const goal = unit.waypoints[unit.waypoints.length - 1];
  if (!goal) return false;
  const turn = normalizeAngleRad(bearingRad(unit.pos, goal) - bearingRad(unit.pos, foe.pos));
  return Math.abs(turn) >= Math.PI / 2;
}

/** A short way back from the enemy over friendly ground, never past an enemy unit. Empty when there is none. */
export function findFallbackPath(state: GameState, unit: UnitState): GeoPoint[] {
  const foes = Object.values(state.units).filter(
    (u) =>
      UNIT_BLUEPRINTS[u.type].domain === "GROUND" &&
      areHostileOrAtWar(state, unit.nationId, u.nationId) &&
      haversineKm(unit.pos, u.pos) < THREAT_RADIUS_KM,
  );
  if (foes.length === 0) return [];
  const getGapKm = (pt: GeoPoint): number => Math.min(...foes.map((foe) => haversineKm(foe.pos, pt)));

  // Straight away from the enemy, near ones counting most
  let east = 0;
  let north = 0;
  for (const foe of foes) {
    const away = bearingRad(foe.pos, unit.pos);
    const weight = 1 / Math.max(20, haversineKm(foe.pos, unit.pos)) ** 2;
    east += Math.sin(away) * weight;
    north += Math.cos(away) * weight;
  }
  const awayBrng = Math.atan2(east, north);

  const startGapKm = getGapKm(unit.pos);
  const ownIds = new Set([unit.id]);
  const occupied = collectOccupiedFriendlyLandPoints(state, unit.nationId, unit.pos, ownIds, 320);
  let bestPath: GeoPoint[] = [];
  let bestGapKm = startGapKm + 15;
  for (const distKm of FALLBACK_DISTANCES_KM) {
    for (const turnDeg of FALLBACK_TURNS_DEG) {
      const brng = awayBrng + (turnDeg * Math.PI) / 180;
      const wanted = destinationGeo(unit.pos, brng, distKm);
      const spot = findOpenLandSlotNear(state, unit.nationId, wanted, occupied, 46, brng, wanted, 60);
      if (!spot || getGapKm(spot) <= bestGapKm) continue;
      const owner = getEffectiveLandOwnerAtPoint(state, spot);
      if (!owner || !areAllied(state, unit.nationId, owner)) continue;
      const path = computeLandPath(state, unit.nationId, unit.pos, spot);
      if (path.length === 0 || path.some((pt) => getGapKm(pt) < startGapKm - 5)) continue;
      bestPath = path;
      bestGapKm = getGapKm(spot);
      if (bestGapKm > ZOC_GROUND_KM + 15) return bestPath;
    }
  }
  return bestPath;
}

function evaluateCapitulations(state: GameState, candidateVictimIds: Set<NationId>): void {
  for (const victimId of candidateVictimIds) {
    const victim = state.nations[victimId];
    if (!victim || !victim.alive) continue;
    if (state.pendingPeaceDeals.some((d) => d.loserId === victimId || d.victorId === victimId)) {
      continue;
    }

    // Find active full-war enemies (strictly DECLARED_WAR; border skirmishes/chokepoint clashes never capitulate a nation)
    const enemies: NationId[] = [];
    for (const other of Object.values(state.nations)) {
      if (other.alive && areAtFullWar(state, victimId, other.id)) {
        enemies.push(other.id);
      }
    }
    if (enemies.length === 0) continue;

    // Inspect core cities & capital control: a country NEVER auto-capitulates while its Capital still stands!
    const coreCities = Object.values(state.cities).filter((c) => c.countryId === victimId);
    const remainingCoreCities = coreCities.filter(
      (c) => c.controllerId === victimId || areAllied(state, victimId, c.controllerId),
    ).length;
    const allCoreCitiesLost = coreCities.length > 0 && remainingCoreCities === 0;
    const capitalCity = coreCities.find((c) => c.isCapital);
    const capitalLost =
      !capitalCity ||
      (capitalCity.controllerId !== victimId && !areAllied(state, victimId, capitalCity.controllerId));

    if (!capitalLost && !allCoreCitiesLost) continue;

    // Respect "Continue Offensive / Fight On" cooldown unless the very last city just fell after rejection
    const rejectedUntilDay =
      typeof victim.flags.peace_rejected_until_day?.value === "number"
        ? (victim.flags.peace_rejected_until_day.value as number)
        : -1;
    const rejectedCitiesLeft =
      typeof victim.flags.peace_rejected_cities_left?.value === "number"
        ? (victim.flags.peace_rejected_cities_left.value as number)
        : 0;
    if (
      state.day < rejectedUntilDay &&
      !(allCoreCitiesLost && rejectedCitiesLeft > 0)
    ) {
      continue;
    }

    const { heldRatio } = computeCoreHeldRatio(state, victimId);
    const lostRatio = 1 - heldRatio;
    const isMajorOrPlayer = victim.isMajor || victimId === state.playerNationId;
    const threshold = isMajorOrPlayer
      ? 0.88
      : clamp(0.78 + 0.12 * victim.warSupport, 0.78, 0.9);
    if (!allCoreCitiesLost && lostRatio < threshold) continue;

    // Pick lead victor holding actual conquered VPs & occupied territory of victim
    const occGrid = state.occupationGrids[victimId];
    let totalGridLand = 0;
    const landCellsByEnemy = new Map<NationId, number>();
    if (occGrid) {
      const total = occGrid.width * occGrid.height;
      const { cellShare } = getGridLines(occGrid);
      for (let idx = 0; idx < total; idx++) {
        if (occGrid.landMask[idx] !== 1) continue;
        const share = cellShare?.[idx] ?? 1;
        totalGridLand += share;
        let bestF = victimId;
        let bestW = occGrid.weights[victimId]?.[idx] ?? 0;
        for (const fid of occGrid.factions) {
          const w = occGrid.weights[fid]?.[idx] ?? 0;
          if (w > bestW) {
            bestW = w;
            bestF = fid;
          }
        }
        if (bestF !== victimId) {
          landCellsByEnemy.set(bestF, (landCellsByEnemy.get(bestF) ?? 0) + share);
        }
      }
    }

    let victorId: NationId | undefined;
    let bestVictorScore = -1;
    for (const enemyId of enemies) {
      let capturedVp = 0;
      for (const c of coreCities) {
        if (c.controllerId === enemyId) {
          capturedVp += c.vp + (c.isCapital ? 15 : 0);
        }
      }
      const capturedCells = landCellsByEnemy.get(enemyId) ?? 0;
      if (capturedVp === 0 && capturedCells === 0) continue;

      const landSharePct = totalGridLand > 0 ? (capturedCells / totalGridLand) * 100 : 0;
      const playerLeadBonus = enemyId === state.playerNationId ? 25 : 0;
      const score = capturedVp * 15 + landSharePct * 1.4 + playerLeadBonus;
      if (score > bestVictorScore) {
        bestVictorScore = score;
        victorId = enemyId;
      }
    }

    if (!victorId) continue;
    const victor = state.nations[victorId];
    if (!victor) continue;
    const warScore = Math.round(clamp(lostRatio * 100, 75, 100));

    if (state.playerNationId === victorId || state.playerNationId === victimId) {
      state.pendingPeaceDeals.push({
        id: `peace_${victimId}_${state.tick}`,
        victorId,
        loserId: victimId,
        warScore,
        createdDay: state.day,
      });
      pushNews(
        state,
        "CONFLICT",
        `${victim.name} command collapses (${warScore}% war score) — ${victor.name} tables capitulation terms.`,
        undefined,
        victorId,
      );
      continue;
    }

    if (enemies.includes(state.playerNationId)) {
      askPlayerToAcceptSurrender(state, victim, victor, warScore, remainingCoreCities);
      continue;
    }
    settleSurrender(state, victim, victor, warScore);
  }
  state.defcon = getWorldHighestNuclearDefcon(state);
  repatriateStrandedUnits(state);
}

const ALLY_SURRENDER_EVENT_ID = "SURRENDER_TO_ALLY";

function takesOverWhenWinning(victor: NationState, victim: NationState, warScore: number): boolean {
  return victor.regimeType === "AUTOCRACY" && warScore >= 82 && !victim.isMajor;
}

/** A surrender to one of the player's allies would end the player's war too, so it only goes ahead if they agree. */
function askPlayerToAcceptSurrender(
  state: GameState,
  victim: NationState,
  victor: NationState,
  warScore: number,
  citiesLeft: number,
): void {
  const isAsking = state.activeEvents.some(
    (event) => event.eventId === ALLY_SURRENDER_EVENT_ID && event.counterpartyId === victim.id,
  );
  if (isAsking) return;
  const fate = takesOverWhenWinning(victor, victim, warScore)
    ? `${victor.name} takes the rest of ${victim.name}`
    : `${victim.name} becomes a puppet of ${victor.name}`;
  state.activeEvents.push({
    uid: `evt_surrender_${victim.id}_${state.tick}`,
    eventId: ALLY_SURRENDER_EVENT_ID,
    targetNationId: state.playerNationId,
    counterpartyId: victim.id,
    title: `${victim.name} Surrenders to ${victor.name}`,
    description: `Accepting also ends your war: you keep the land you hold, and ${fate}.`,
    category: "MILITARY",
    urgency: "MAJOR",
    createdDay: state.day,
    expiresDay: state.day + 6,
    defaultOptionId: "KEEP_FIGHTING",
    options: [
      {
        id: "ACCEPT_SURRENDER",
        label: "End the War",
        subtext: `End the war with ${victim.name}.`,
        badges: [
          { text: "Keep Your Land", tone: "positive" },
          { text: "4-Year Truce", tone: "neutral" },
        ],
      },
      {
        id: "KEEP_FIGHTING",
        label: "Keep Fighting",
        subtext: `Stay at war with ${victim.name}.`,
        badges: [{ text: "War Continues", tone: "warning" }],
      },
    ],
    context: { victorId: victor.id, warScore, citiesLeft },
  });
}

/** Carries out the player's answer to a surrender to one of their allies. Returns false if `popup` is something else. */
export function answerSurrenderToAlly(state: GameState, popup: ActivePopupEvent, optionId: string): boolean {
  if (popup.eventId !== ALLY_SURRENDER_EVENT_ID) return false;
  const victim = state.nations[popup.counterpartyId ?? ""];
  const victor = state.nations[String(popup.context?.victorId)];
  if (!victim?.alive || !areAtFullWar(state, victim.id, state.playerNationId)) return true;
  if (optionId === "ACCEPT_SURRENDER" && victor?.alive && areAtFullWar(state, victim.id, victor.id)) {
    settleSurrender(state, victim, victor, Number(popup.context?.warScore));
    state.defcon = getWorldHighestNuclearDefcon(state);
    repatriateStrandedUnits(state);
  } else {
    victim.flags.peace_rejected_until_day = { value: state.day + 45, setOnDay: state.day };
    victim.flags.peace_rejected_cities_left = { value: Number(popup.context?.citiesLeft), setOnDay: state.day };
  }
  return true;
}

/** `victim` gives up: it hands back what it took, and `victor` annexes it or makes it a puppet. Ends all its wars. */
function settleSurrender(state: GameState, victim: NationState, victor: NationState, warScore: number): void {
  const victimId = victim.id;
  const victorId = victor.id;
  const enemies = Object.values(state.nations)
    .filter((other) => other.alive && areAtFullWar(state, victimId, other.id))
    .map((other) => other.id);

  for (const enemyId of enemies) {
    for (const city of Object.values(state.cities)) {
      if (city.countryId === enemyId && city.controllerId === victimId) handOverCity(city, enemyId);
    }
    transferGridControl(state, enemyId, victimId, enemyId);
  }

  if (takesOverWhenWinning(victor, victim, warScore)) {
    for (const c of Object.values(state.cities)) {
      if (c.controllerId === victimId) handOverCity(c, victorId);
    }
    ensureOccupationRecord(state, victorId, victimId);
    for (const u of Object.values(state.units)) {
      if (u.nationId === victimId) {
        delete state.units[u.id];
      }
    }
    victim.alive = false;
    // Land already held by other countries stays theirs
    transferGridControl(state, victimId, victimId, victorId);
    for (const enemyId of enemies) {
      endWarWithStance(state, enemyId, victimId, "NEUTRAL", -25, 1460);
    }
    closeConflictsOfEliminatedNation(state, victimId);
    pushNews(
      state,
      "CONFLICT",
      `${victim.name} capitulates unconditionally; ${victor.name} establishes full military administration.`,
      undefined,
      victorId,
    );
  } else {
    // Puppet / aligned armistice settlement
    victim.puppetOf = victorId;
    victim.bloc = victor.bloc;
    victim.alignX = clamp(victor.alignX * 0.85, -100, 100);
    victim.warExhaustion = Math.min(victim.warExhaustion, 35);
    victim.warSupport = 0.45;
    for (const c of Object.values(state.cities)) {
      const isPlayerHeld = c.controllerId === state.playerNationId;
      if (c.countryId === victimId && c.isCapital && !isPlayerHeld) handOverCity(c, victimId);
    }
    for (const enemyId of enemies) {
      endWarWithStance(
        state,
        enemyId,
        victimId,
        enemyId === victorId ? "STRATEGIC_PARTNER" : "NEUTRAL",
        enemyId === victorId ? 55 : 0,
        1460,
      );
    }
    pushNews(
      state,
      "CONFLICT",
      `${victim.name} signs armistice with ${victor.name}, installing an aligned government.`,
      undefined,
      victorId,
    );
  }
}

function handOverCity(city: CityState, newControllerId: NationId): void {
  city.controllerId = newControllerId;
  city.siegeProgress = 0;
  city.siegeWedgesMask = 0;
  city.siegeAttackerId = undefined;
}

function triggerLaunchOnWarningRetaliation(
  state: GameState,
  victimId: NationId,
  aggressorId: NationId,
): void {
  const victim = state.nations[victimId];
  const aggressor = state.nations[aggressorId];
  if (!victim || !aggressor || !victim.alive || victim.nuclearWarheads <= 0) return;

  const lastRetal = victim.flags.last_low_retaliation_tick;
  if (lastRetal && typeof lastRetal.value === "number" && state.tick - lastRetal.value < 6) {
    return;
  }

  victim.nuclearAuthorized = true;
  ensureDeclaredWar(state, victimId, aggressorId, aggressorId);

  // Originate retaliatory nuclear triad strikes from controlled cities & carrier strike groups
  const origins: GeoPoint[] = [];
  for (const c of Object.values(state.cities)) {
    if (c.controllerId === victimId && c.nodeHealth >= 0.1) {
      origins.push(c.pos);
    }
  }
  for (const u of Object.values(state.units)) {
    if (u.nationId === victimId && u.hp > 0 && u.type === "CARRIER_GROUP") {
      origins.push(u.pos);
    }
  }
  if (origins.length === 0) {
    const geom = COUNTRY_GEOM_BY_ID[victimId];
    if (geom) origins.push({ lon: geom.labelPos[0], lat: geom.labelPos[1] });
  }
  if (origins.length === 0) return;

  // Gather aggressor fleets & major cities
  const targets: GeoPoint[] = [];
  const enemyCities = Object.values(state.cities)
    .filter((c) => c.controllerId === aggressorId)
    .sort((a, b) => b.vp - a.vp);
  for (const c of enemyCities) {
    targets.push(c.pos);
  }
  for (const u of Object.values(state.units)) {
    if (u.nationId === aggressorId && u.type === "CARRIER_GROUP") {
      targets.push(u.pos);
    }
  }
  if (targets.length === 0) return;

  const hasHypersonic = hasTech(victim, "HYPERSONICS_T2");
  const hasMirv = hasTech(victim, "HYPERSONICS_T4");
  const maxSalvo = Math.min(6, victim.nuclearWarheads, Math.max(2, targets.length * 2));
  let firedCount = 0;

  for (let t = 0; t < maxSalvo && victim.nuclearWarheads > 0; t++) {
    const chosenTarget = targets[t % targets.length];
    let bestOrigin = origins[0];
    let bestDist = haversineKm(bestOrigin, chosenTarget);
    for (let oi = 1; oi < origins.length; oi++) {
      const d = haversineKm(origins[oi], chosenTarget);
      if (d < bestDist) {
        bestDist = d;
        bestOrigin = origins[oi];
      }
    }

    const distKm = Math.max(80, bestDist);
    const profile = hasHypersonic ? "HYPERSONIC" : "BALLISTIC";
    const speedKmh = profile === "HYPERSONIC" ? 9240 : 4200;
    const apogeeKm =
      profile === "HYPERSONIC" ? clamp(distKm * 0.035, 65, 220) : clamp(distKm * 0.14, 180, 1150);

    const warheadsInTube = hasMirv && victim.nuclearWarheads >= 2 ? 2 : 1;
    for (let w = 0; w < warheadsInTube; w++) {
      if (victim.nuclearWarheads <= 0) break;
      victim.nuclearWarheads -= 1;
      const aimPos =
        w === 0
          ? chosenTarget
          : destinationGeo(chosenTarget, nextRandom(state.rngState) * Math.PI * 2, 16);
      const stkId = nextStrikeId(state);
      state.strikes[stkId] = {
        id: stkId,
        actorId: victimId,
        targetNationId: aggressorId,
        launcherId: `reg_nuke_${victimId}`,
        origin: { ...bestOrigin },
        target: { lon: aimPos.lon, lat: aimPos.lat },
        currentPos: { ...bestOrigin },
        profile,
        warhead: "NUCLEAR",
        speedKmh,
        apogeeKm,
        progress: 0,
        launchDelayTicks: Math.floor(t / 2),
        evasion: profile === "HYPERSONIC" ? 0.12 : 0.06,
      };
      firedCount += 1;
    }

    if (hasMirv) {
      const decoyId = nextStrikeId(state);
      const decoyPos = destinationGeo(chosenTarget, nextRandom(state.rngState) * Math.PI * 2, 22);
      state.strikes[decoyId] = {
        id: decoyId,
        actorId: victimId,
        targetNationId: aggressorId,
        launcherId: `reg_nuke_${victimId}`,
        origin: { ...bestOrigin },
        target: { lon: decoyPos.lon, lat: decoyPos.lat },
        currentPos: { ...bestOrigin },
        profile,
        warhead: "CONVENTIONAL",
        speedKmh,
        apogeeKm,
        progress: 0,
        launchDelayTicks: Math.floor(t / 2),
        evasion: 0.05,
        isDecoy: true,
      };
    }
  }

  if (firedCount > 0) {
    state.worldFlags.nuclear_used = true;
    state.defcon = 1;
    victim.defcon = 1;
    victim.flags.last_low_retaliation_tick = { value: state.tick, setOnDay: state.day };
    pushNews(
      state,
      "DEFCON",
      `LAUNCH-ON-WARNING // ${victim.name} fires ${firedCount} retaliatory strategic nuclear warheads at ${aggressor.name}!`,
      origins[0],
      victimId,
    );
  }
}

function normalizeAngleRad(a: number): number {
  let x = (((a + Math.PI) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) - Math.PI;
  if (x === -Math.PI && a > 0) x = Math.PI;
  return x;
}

function interpolateHeadingRad(current: number, target: number, dtHours: number): number {
  const angleDiff = normalizeAngleRad(target - current);
  return normalizeAngleRad(current + angleDiff * Math.min(1, dtHours * 6));
}

/** How often a unit plans its way to its target anew, and how long it waits when nothing led there. */
const PURSUIT_REFRESH_HOURS = 1.5;
const PURSUIT_RETRY_HOURS = 12;

interface UnitMotionTracker {
  hoursSinceRecompute: number;
  /** The target that no route led to at the last try */
  unreachableTargetId?: UnitId | CityId;
  trackedWpLon: number;
  trackedWpLat: number;
  bestDistKm: number;
  stalledExpectedKm: number;
}

// Per-instance WeakMaps keep 60-120fps continuous pursuit throttling, anti-stuck recovery & SAM window tracking
// 100% deterministic without polluting serialized GameState or leaking across distinct simulation instances.
const unitPursuitThrottleMap = new WeakMap<UnitState, UnitMotionTracker>();
const strikeCheckedProgressMap = new WeakMap<StrikeState, number>();

const SLOT_PROBE_ANGLES: readonly number[] = [
  Math.PI / 2,
  -Math.PI / 2,
  (2 * Math.PI) / 3,
  -(2 * Math.PI) / 3,
  Math.PI / 3,
  -Math.PI / 3,
  (5 * Math.PI) / 6,
  -(5 * Math.PI) / 6,
  Math.PI,
  Math.PI / 6,
  -Math.PI / 6,
  0,
];

function collectOccupiedFriendlyLandPoints(
  state: GameState,
  actorId: NationId,
  refPt: GeoPoint,
  excludeUnitIds: ReadonlySet<string>,
  radiusKm = 240,
): GeoPoint[] {
  const pts: GeoPoint[] = [];
  const fastBound = radiusKm * 1.22;
  for (const u of Object.values(state.units)) {
    if (u.hp <= 0 || u.atSea) continue;
    if (excludeUnitIds.has(u.id)) continue;
    if (!areAllied(state, actorId, u.nationId)) continue;
    const dom = UNIT_BLUEPRINTS[u.type].domain;
    if (dom !== "GROUND" && dom !== "STRATEGIC") continue;
    const restPos = u.waypoints.length > 0 ? u.waypoints[u.waypoints.length - 1] : u.pos;
    if (fastTangentKm(refPt.lon, refPt.lat, restPos.lon, restPos.lat) > fastBound) continue;
    if (haversineKm(refPt, restPos) <= radiusKm) {
      pts.push(restPos);
    }
  }
  return pts;
}

function collectOccupiedFriendlyOceanPoints(
  state: GameState,
  actorId: NationId,
  refPt: GeoPoint,
  excludeUnitIds: ReadonlySet<string>,
  radiusKm = 320,
): GeoPoint[] {
  const pts: GeoPoint[] = [];
  const fastBound = radiusKm * 1.22;
  for (const u of Object.values(state.units)) {
    if (u.hp <= 0) continue;
    if (excludeUnitIds.has(u.id)) continue;
    if (!areAllied(state, actorId, u.nationId)) continue;
    const dom = UNIT_BLUEPRINTS[u.type].domain;
    if (dom !== "NAVAL" && !u.atSea) continue;
    const restPos = u.waypoints.length > 0 ? u.waypoints[u.waypoints.length - 1] : u.pos;
    if (fastTangentKm(refPt.lon, refPt.lat, restPos.lon, restPos.lat) > fastBound) continue;
    if (haversineKm(refPt, restPos) <= radiusKm) {
      pts.push(restPos);
    }
  }
  return pts;
}

function findOpenLandSlotNear(
  state: GameState,
  actorId: NationId,
  desiredPt: GeoPoint,
  occupiedPts: readonly GeoPoint[],
  minSepKm = 48,
  approachBrng = 0,
  anchorCenter: GeoPoint = desiredPt,
  maxRadiusFromAnchorKm = 165,
  sourceHostOwner?: NationId | null,
): GeoPoint | null {
  const isAllowed = (pt: GeoPoint): boolean => {
    if (!isValidLandUnitSpot(state, actorId, pt)) return false;
    if (sourceHostOwner) {
      const destOwner = getEffectiveLandOwnerAtPoint(state, pt);
      if (
        destOwner &&
        destOwner !== sourceHostOwner &&
        !canCrossLandTransition(state, actorId, sourceHostOwner, destOwner, pt)
      ) {
        return false;
      }
    }
    return true;
  };
  const isClear = (pt: GeoPoint, sepKm: number): boolean => {
    for (let i = 0; i < occupiedPts.length; i++) {
      if (haversineKm(occupiedPts[i], pt) < sepKm) return false;
    }
    return true;
  };

  let baseCand: GeoPoint | null = isAllowed(desiredPt)
    ? { lon: normalizeLon(desiredPt.lon), lat: clampLat(desiredPt.lat) }
    : (snapToNearestPermittedLand(state, actorId, desiredPt, 4)?.point ?? null);
  if (baseCand && !isAllowed(baseCand)) {
    baseCand = null;
  }
  if (baseCand && isClear(baseCand, minSepKm)) {
    return baseCand;
  }

  const center = baseCand ?? anchorCenter;
  for (const ringKm of [54, 82, 110, 140]) {
    if (ringKm > maxRadiusFromAnchorKm + 15) break;
    for (let ai = 0; ai < SLOT_PROBE_ANGLES.length; ai++) {
      const ang = approachBrng + SLOT_PROBE_ANGLES[ai];
      const probe = destinationGeo(center, ang, ringKm);
      const cand = isAllowed(probe)
        ? probe
        : (snapToNearestPermittedLand(state, actorId, probe, 2)?.point ?? null);
      if (!cand || !isAllowed(cand)) continue;
      if (haversineKm(anchorCenter, cand) > maxRadiusFromAnchorKm) continue;
      if (isClear(cand, minSepKm)) {
        return { lon: normalizeLon(cand.lon), lat: clampLat(cand.lat) };
      }
    }
  }

  // Tight territory / narrow peninsula fallback with compact 28 km spacing
  const compactSep = Math.max(24, minSepKm * 0.56);
  for (const ringKm of [34, 54, 76]) {
    for (let ai = 0; ai < SLOT_PROBE_ANGLES.length; ai++) {
      const ang = approachBrng + SLOT_PROBE_ANGLES[ai];
      const probe = destinationGeo(center, ang, ringKm);
      const cand = isAllowed(probe)
        ? probe
        : (snapToNearestPermittedLand(state, actorId, probe, 2)?.point ?? null);
      if (cand && isAllowed(cand) && isClear(cand, compactSep)) {
        return { lon: normalizeLon(cand.lon), lat: clampLat(cand.lat) };
      }
    }
  }

  return baseCand;
}

function findOpenOceanSlotNear(
  desiredPt: GeoPoint,
  occupiedPts: readonly GeoPoint[],
  minSepKm = 74,
  approachBrng = 0,
  anchorCenter: GeoPoint = desiredPt,
  requiredBasin = -1,
): GeoPoint | null {
  const isAllowed = (pt: GeoPoint): boolean =>
    isNavigableWaterPoint(pt) && (requiredBasin < 0 || getOceanBasinAt(pt) === requiredBasin);
  const isClear = (pt: GeoPoint, sepKm: number): boolean => {
    for (let i = 0; i < occupiedPts.length; i++) {
      if (haversineKm(occupiedPts[i], pt) < sepKm) return false;
    }
    return true;
  };

  const baseSea = isAllowed(desiredPt)
    ? { lon: normalizeLon(desiredPt.lon), lat: clampLat(desiredPt.lat) }
    : snapToNearestOcean(desiredPt, 8, requiredBasin);
  if (baseSea && isClear(baseSea, minSepKm)) {
    return baseSea;
  }

  const center = baseSea ?? anchorCenter;
  for (const ringKm of [84, 126, 168, 212]) {
    for (let ai = 0; ai < SLOT_PROBE_ANGLES.length; ai++) {
      const ang = approachBrng + SLOT_PROBE_ANGLES[ai];
      const probe = destinationGeo(center, ang, ringKm);
      const cand = isAllowed(probe) ? probe : snapToNearestOcean(probe, 3, requiredBasin);
      if (cand && isAllowed(cand) && isClear(cand, minSepKm)) {
        return { lon: normalizeLon(cand.lon), lat: clampLat(cand.lat) };
      }
    }
  }

  return baseSea;
}

/**
 * Peace / Ceasefire Repatriation:
 * Any non-naval unit standing on land `cid` where `!canLandUnitEnterCountry(state, unit.nationId, cid)`
 * immediately clears `waypoints` and teleports cleanly to its nation's nearest controlled city.
 */
export function repatriateStrandedUnits(state: GameState): void {
  withStableBorders(state, () => bringStrandedUnitsHome(state));
}

function bringStrandedUnitsHome(state: GameState): void {
  const citiesByController = new Map<NationId, CityState[]>();
  for (const city of Object.values(state.cities)) {
    let list = citiesByController.get(city.controllerId);
    if (!list) {
      list = [];
      citiesByController.set(city.controllerId, list);
    }
    list.push(city);
  }

  for (const unit of Object.values(state.units)) {
    const bp = UNIT_BLUEPRINTS[unit.type];
    if (bp.domain === "NAVAL") continue;
    // Partisans live where they rose up; a treaty doesn't move them
    if (unit.isInsurgent && !unit.atSea) continue;

    const cid = getCountryAtPoint(unit.pos);
    let stranded = false;

    if (unit.atSea && unit.waypoints.length > 0) {
      const finalWp = unit.waypoints[unit.waypoints.length - 1];
      if (!canLandUnitEnterPoint(state, unit.nationId, finalWp)) {
        unit.atSea = false;
        stranded = true;
      } else {
        continue;
      }
    } else if (cid !== null) {
      if (!canLandUnitEnterPoint(state, unit.nationId, unit.pos, cid)) {
        stranded = true;
      }
    } else if (bp.domain !== "AIR") {
      // Ground / Strategic unit off land: check if within 2 grid cells of permitted coast, else repatriate
      unit.atSea = false;
      const localCoast = snapToNearestPermittedLand(state, unit.nationId, unit.pos, 2);
      if (localCoast && haversineKm(unit.pos, localCoast.point) <= 45) {
        if (unit.waypoints.length === 0) {
          unit.pos = { lon: localCoast.point.lon, lat: localCoast.point.lat, altKm: 0 };
        }
      } else {
        stranded = true;
      }
    }

    if (stranded) {
      const controlled = citiesByController.get(unit.nationId) ?? [];
      let nearestCity: CityState | undefined;
      let nearestDist = Infinity;
      for (const c of controlled) {
        if (!canLandUnitEnterPoint(state, unit.nationId, c.pos, c.countryId)) continue;
        const d = haversineKm(unit.pos, c.pos);
        if (d < nearestDist) {
          nearestDist = d;
          nearestCity = c;
        }
      }

      markGridDirtyAt(state, unit.pos);
      unit.atSea = false;
      unit.amphibiousLandingTicks = 0;
      unit.waypoints = [];
      unit.targetUnitId = undefined;
      unit.targetCityId = undefined;
      unit.engagedWithId = undefined;
      unit.encircled = false;
      if (unit.posture !== "HOLD") {
        unit.posture = "HOLD";
      }

      if (nearestCity) {
        const snapped =
          snapToNearestPermittedLand(state, unit.nationId, nearestCity.pos, 12) ??
          snapToNearestPermittedLand(state, unit.nationId, nearestCity.pos, 28);
        unit.pos = snapped
          ? { lon: snapped.point.lon, lat: snapped.point.lat, altKm: 0 }
          : { lon: nearestCity.pos.lon, lat: nearestCity.pos.lat, altKm: 0 };
        markGridDirtyAt(state, unit.pos);
      } else {
        const geom = COUNTRY_GEOM_BY_ID[unit.nationId];
        const anchor = geom ? { lon: geom.labelPos[0], lat: geom.labelPos[1] } : unit.pos;
        const fallbackSnap = snapToNearestPermittedLand(state, unit.nationId, anchor, 24);
        if (fallbackSnap) {
          unit.pos = { lon: fallbackSnap.point.lon, lat: fallbackSnap.point.lat, altKm: 0 };
          markGridDirtyAt(state, unit.pos);
        }
      }
      continue;
    }

    // Cancel active march waypoints if peace made their destination off-limits
    if (unit.waypoints.length > 0) {
      const lastWp = unit.waypoints[unit.waypoints.length - 1];
      const allowed =
        bp.domain === "AIR"
          ? isAirDestinationPermitted(state, unit.nationId, lastWp)
          : canLandUnitEnterPoint(state, unit.nationId, lastWp);
      if (!allowed) {
        unit.waypoints = [];
        unit.targetUnitId = undefined;
        unit.targetCityId = undefined;
        if (unit.posture !== "HOLD") {
          unit.posture = "HOLD";
        }
      }
    }
  }
}

function computePathForUnitToTarget(
  state: GameState,
  unit: UnitState,
  dest: GeoPoint,
  excludeUnitIds?: ReadonlySet<string>,
): GeoPoint[] {
  const bp = UNIT_BLUEPRINTS[unit.type];
  const excl = excludeUnitIds ?? new Set([unit.id]);
  if (bp.domain === "NAVAL") {
    return computeOceanPath(unit.pos, dest, state, unit.nationId, excl);
  }
  if (bp.domain === "AIR") {
    return isAirDestinationPermitted(state, unit.nationId, dest)
      ? [{ lon: normalizeLon(dest.lon), lat: clampLat(dest.lat), altKm: dest.altKm ?? 0 }]
      : [];
  }
  const landPath = computeLandPath(state, unit.nationId, unit.pos, dest, excl);
  if (landPath.length > 0) return landPath;
  return computeAmphibiousPath(state, unit.nationId, unit.pos, dest, excl);
}

const SPATIAL_DEG = 2.5;
const SPATIAL_COLS = Math.round(360 / SPATIAL_DEG); // 144

function spatialCellKey(lon: number, lat: number): number {
  let bx = Math.floor((normalizeLon(lon) + 180) / SPATIAL_DEG);
  if (bx < 0) bx += SPATIAL_COLS;
  if (bx >= SPATIAL_COLS) bx -= SPATIAL_COLS;
  const by = clamp(Math.floor((lat + 90) / SPATIAL_DEG), 0, 72);
  return by * SPATIAL_COLS + bx;
}

function querySpatialNeighbors(
  buckets: ReadonlyMap<number, UnitState[]>,
  pos: GeoPoint,
  out: UnitState[],
): void {
  out.length = 0;
  let bx0 = Math.floor((normalizeLon(pos.lon) + 180) / SPATIAL_DEG);
  if (bx0 < 0) bx0 += SPATIAL_COLS;
  if (bx0 >= SPATIAL_COLS) bx0 -= SPATIAL_COLS;
  const by0 = clamp(Math.floor((pos.lat + 90) / SPATIAL_DEG), 0, 72);

  for (let dy = -1; dy <= 1; dy++) {
    const by = by0 + dy;
    if (by < 0 || by > 72) continue;
    const rowOff = by * SPATIAL_COLS;
    for (let dx = -1; dx <= 1; dx++) {
      let bx = bx0 + dx;
      if (bx < 0) bx += SPATIAL_COLS;
      if (bx >= SPATIAL_COLS) bx -= SPATIAL_COLS;
      const list = buckets.get(rowOff + bx);
      if (list) {
        for (let i = 0; i < list.length; i++) {
          out.push(list[i]);
        }
      }
    }
  }
}

/**
 * Silky-smooth 60-120 FPS continuous per-frame spherical motion for units, missiles & interceptors,
 * with O(1) spatial hashing, Hard Zone-of-Control (ZoC), friendly local avoidance steering,
 * and border-slide recovery so units never clip on borders and stop.
 */
export function advanceContinuousMotion(state: GameState, dtHours: number): void {
  if (dtHours <= 0) return;
  withStableBorders(state, () => moveEverything(state, dtHours));
}

/** Partisans can be fought by countries at peace, but only by units this close to them. */
const PARTISAN_REACH_KM = 160;

function isNearAny(unit: UnitState, partisans: readonly UnitState[]): boolean {
  const { lon, lat } = unit.pos;
  return partisans.some(({ pos }) => fastTangentKm(lon, lat, pos.lon, pos.lat) <= PARTISAN_REACH_KM);
}

function moveEverything(state: GameState, dtHours: number): void {
  const dtScale = dtHours / 3;

  // Precompute active conflict nations (DECLARED_WAR & PROXY_HOSTILITY) so peaceful nations skip ZoC & EW scans in O(1)
  const warringNations = new Set<NationId>();
  for (const [nid, nat] of Object.entries(state.nations)) {
    if (!nat.alive) continue;
    for (const [peerId, edge] of Object.entries(nat.relations)) {
      if (
        (edge.stance === "DECLARED_WAR" || edge.stance === "PROXY_HOSTILITY") &&
        state.nations[peerId]?.alive
      ) {
        warringNations.add(nid);
        warringNations.add(peerId);
      }
    }
  }

  // Build 2.5-degree spatial hash buckets for O(1) local ZoC & friendly steering queries
  const landSpatial = new Map<number, UnitState[]>();
  const shipSpatial = new Map<number, UnitState[]>();
  const allLiveUnits = Object.values(state.units);

  for (let i = 0; i < allLiveUnits.length; i++) {
    const u = allLiveUnits[i];
    if (u.hp <= 0) continue;
    const dom = UNIT_BLUEPRINTS[u.type].domain;
    if (u.atSea || dom === "NAVAL") {
      const k = spatialCellKey(u.pos.lon, u.pos.lat);
      let arr = shipSpatial.get(k);
      if (!arr) {
        arr = [];
        shipSpatial.set(k, arr);
      }
      arr.push(u);
    } else if (dom === "GROUND" || dom === "STRATEGIC" || (dom === "AIR" && u.waypoints.length === 0)) {
      const k = spatialCellKey(u.pos.lon, u.pos.lat);
      let arr = landSpatial.get(k);
      if (!arr) {
        arr = [];
        landSpatial.set(k, arr);
      }
      arr.push(u);
    }
  }

  const neighborScratch: UnitState[] = [];
  const partisans = allLiveUnits.filter((u) => u.isInsurgent && u.hp > 0);

  const findBlockingZoCFoe = (
    unit: UnitState,
    probePos: GeoPoint,
    domain: UnitState["type"],
  ): { foe: UnitState; distKm: number } | null => {
    if (!warringNations.has(unit.nationId) && !isNearAny(unit, partisans)) return null;

    const isNaval = domain === "CARRIER_GROUP";
    querySpatialNeighbors(isNaval ? shipSpatial : landSpatial, probePos, neighborScratch);
    const zocKm = isNaval ? ZOC_NAVAL_KM : ZOC_GROUND_KM;
    const fastBound = zocKm * 1.22;
    const isGroundMover = UNIT_BLUEPRINTS[domain].domain === "GROUND";

    let closestFoe: UnitState | undefined;
    let closestDist = zocKm;
    let closestSupport: UnitState | undefined;
    let closestSupportDist = 65;

    for (let i = 0; i < neighborScratch.length; i++) {
      const cand = neighborScratch[i];
      if (cand.id === unit.id || cand.hp <= 0) continue;

      const candDom = UNIT_BLUEPRINTS[cand.type].domain;
      const isPrimaryBlocker = isNaval
        ? cand.type === "CARRIER_GROUP"
        : candDom === "GROUND";

      if (isPrimaryBlocker) {
        if (cand.posture === "RETREAT" || cand.org < 10) continue;
        if (fastTangentKm(probePos.lon, probePos.lat, cand.pos.lon, cand.pos.lat) > fastBound) {
          continue;
        }
        const d = haversineKm(probePos, cand.pos);
        if (d <= closestDist && canUnitsFight(state, unit, cand, probePos)) {
          closestDist = d;
          closestFoe = cand;
        }
      } else if (isGroundMover && !isNaval) {
        // Advancing Tanks/Infantry halt onto enemy SAM, Radar, SRBM, or grounded Air unit (<= 65 km) to overrun it!
        if (fastTangentKm(probePos.lon, probePos.lat, cand.pos.lon, cand.pos.lat) > 82) {
          continue;
        }
        const d = haversineKm(probePos, cand.pos);
        if (
          d <= closestSupportDist &&
          canUnitsFight(state, unit, cand, probePos)
        ) {
          closestSupportDist = d;
          closestSupport = cand;
        }
      }
    }

    if (closestFoe) {
      return { foe: closestFoe, distKm: closestDist };
    }
    if (closestSupport) {
      return { foe: closestSupport, distKm: closestSupportDist };
    }
    return null;
  };

  // 1. Continuous Unit Movement, Smooth Heading Rotation, Hard ZoC Interception & Dynamic Target Pursuit
  for (const unit of Object.values(state.units)) {
    const bp = UNIT_BLUEPRINTS[unit.type];
    const nation = state.nations[unit.nationId];

    if (bp.speedKmh <= 0) {
      if (unit.waypoints.length > 0) unit.waypoints = [];
      continue;
    }

    let throttle = unitPursuitThrottleMap.get(unit);
    if (!throttle) {
      throttle = {
        hoursSinceRecompute: 99,
        trackedWpLon: NaN,
        trackedWpLat: NaN,
        bestDistKm: Infinity,
        stalledExpectedKm: 0,
      };
      unitPursuitThrottleMap.set(unit, throttle);
    }
    throttle.hoursSinceRecompute += dtHours;

    // Refresh pursuit waypoints when tracking a moving targetUnitId or targetCityId (throttled cleanly)
    if (unit.posture !== "RETREAT" && (unit.targetUnitId || unit.targetCityId)) {
      const isUnreachable = throttle.unreachableTargetId === (unit.targetUnitId ?? unit.targetCityId);
      const routeRefreshHours = isUnreachable ? PURSUIT_RETRY_HOURS : PURSUIT_REFRESH_HOURS;
      if (unit.targetUnitId) {
        const tgtUnit = state.units[unit.targetUnitId];
        if (
          tgtUnit &&
          (areAtFullWar(state, unit.nationId, tgtUnit.nationId) ||
            (areHostileOrAtWar(state, unit.nationId, tgtUnit.nationId) &&
              isInConflictZoneAoE(state, unit.nationId, tgtUnit.nationId, tgtUnit.pos)) ||
            isPartisanFoe(state, unit.nationId, tgtUnit))
        ) {
          const stopDistKm = bp.domain === "NAVAL" ? 210 : Math.max(70, bp.combatRadiusKm * 0.9);
          const distToTarget = haversineKm(unit.pos, tgtUnit.pos);
          const lastWp =
            unit.waypoints.length > 0 ? unit.waypoints[unit.waypoints.length - 1] : undefined;
          const targetMovedKm = lastWp ? haversineKm(lastWp, tgtUnit.pos) : Infinity;

          if (
            distToTarget > stopDistKm &&
            (unit.waypoints.length === 0 || targetMovedKm > 45) &&
            throttle.hoursSinceRecompute >= routeRefreshHours
          ) {
            throttle.hoursSinceRecompute = 0;
            const newPath = computePathForUnitToTarget(state, unit, tgtUnit.pos);
            throttle.unreachableTargetId = newPath.length > 0 ? undefined : unit.targetUnitId;
            if (newPath.length > 0) {
              unit.waypoints = newPath;
            }
          }
        } else {
          unit.targetUnitId = undefined;
        }
      } else if (unit.targetCityId && unit.waypoints.length === 0) {
        const tgtCity = state.cities[unit.targetCityId];
        if (
          tgtCity &&
          !areAllied(state, unit.nationId, tgtCity.controllerId) &&
          canEngageAtPoint(state, unit.nationId, tgtCity.controllerId, tgtCity.pos)
        ) {
          // Units within <= 92 km of an enemy city are already inside its 110 km 6-wedge siege ring;
          // never re-order them onto the city center on top of fellow besieging divisions!
          if (
            haversineKm(unit.pos, tgtCity.pos) > 92 &&
            throttle.hoursSinceRecompute >= routeRefreshHours
          ) {
            throttle.hoursSinceRecompute = 0;
            const excl = new Set([unit.id]);
            const occ = collectOccupiedFriendlyLandPoints(state, unit.nationId, tgtCity.pos, excl, 160);
            const approach = bearingRad(unit.pos, tgtCity.pos);
            const siegeSlot =
              findOpenLandSlotNear(
                state,
                unit.nationId,
                tgtCity.pos,
                occ,
                46,
                approach,
                tgtCity.pos,
                92,
                unit.atSea ? null : getEffectiveLandOwnerAtPoint(state, unit.pos),
              ) ?? tgtCity.pos;
            const newPath = computePathForUnitToTarget(state, unit, siegeSlot, excl);
            throttle.unreachableTargetId = newPath.length > 0 ? undefined : unit.targetCityId;
            if (newPath.length > 0) {
              unit.waypoints = newPath;
            }
          }
        } else {
          unit.targetCityId = undefined;
        }
      }
    }

    // Immediate Hard Zone-of-Control (ZoC) Combat Lock Check before stepping (embarked sea-lift transports land on beach first)
    const enforcesZoC =
      !unit.atSea &&
      (bp.domain === "GROUND" || bp.domain === "STRATEGIC" || unit.type === "CARRIER_GROUP");
    if (enforcesZoC) {
      const zocContact = findBlockingZoCFoe(unit, unit.pos, unit.type);
      if (zocContact) {
        unit.engagedWithId = zocContact.foe.id;
        zocContact.foe.engagedWithId = unit.id;

        if (unit.waypoints.length > 0) {
          const wp = unit.waypoints[0];
          const brngToWp = bearingRad(unit.pos, wp);
          const brngToFoe = bearingRad(unit.pos, zocContact.foe.pos);
          const angleDiffDeg = Math.abs(normalizeAngleRad(brngToWp - brngToFoe)) * (180 / Math.PI);
          const probeStep = stepTowardGeo(unit.pos, wp, Math.min(8, haversineKm(unit.pos, wp))).pos;
          const movesCloser = haversineKm(probeStep, zocContact.foe.pos) < zocContact.distKm - 0.04;

          // COMPLETELY HALT forward/lateral travel (< 105° of enemy or closing distance) unless retreating away!
          const isExplicitRetreatAway =
            isOrderedAwayFrom(unit, zocContact.foe, zocContact.distKm, movesCloser) ||
            (angleDiffDeg >= 105 && !movesCloser);
          if (!isExplicitRetreatAway) {
            unit.headingRad = interpolateHeadingRad(unit.headingRad, brngToFoe, dtHours);
            if (bp.domain === "GROUND") {
              digIn(unit, dtScale);
            }
            continue;
          }
        } else {
          const brngToFoe = bearingRad(unit.pos, zocContact.foe.pos);
          unit.headingRad = interpolateHeadingRad(unit.headingRad, brngToFoe, dtHours);
        }
      }
    }

    if (unit.waypoints.length > 0) {
      const hasAssaultSealift = hasTech(nation, "LOGISTICS_T3");
      let speedKmh = unit.atSea ? (hasAssaultSealift ? 20.25 : 13.5) : bp.speedKmh;
      const engShortage = clamp(nation?.resourceShortage.ENG ?? 0, 0, 1);
      speedKmh *= 1 - 0.65 * engShortage;
      speedKmh *= 0.35 + 0.65 * clamp(unit.supplyStock, 0, 1);

      const gpsSatCount = nation?.satellites?.GPS ?? 0;
      if (gpsSatCount > 0) {
        speedKmh *= 1 + gpsSatCount * 0.12;
      }

      if (!unit.atSea && bp.domain === "GROUND" && hasTech(nation, "LOGISTICS_T2")) {
        speedKmh *= 1.18;
      }

      if (warringNations.has(unit.nationId) && isInEnemyGpsJam(state, unit.nationId, unit.pos)) {
        const jamPenalty = hasTech(nation, "DRONES_T2") ? 0.225 : 0.45;
        speedKmh *= 1 - jamPenalty;
      }

      // Cross-country combat advance across hostile territory is slower than friendly highway/rail transit
      if (!unit.atSea && bp.domain === "GROUND" && unit.posture !== "RETREAT") {
        const locCtrl = getTerritoryControllerAt(state, unit.pos) ?? getCountryAtPoint(unit.pos);
        if (locCtrl && !areAllied(state, unit.nationId, locCtrl)) {
          speedKmh *= 0.45;
        }
      }

      let remainingKm = Math.max(0, speedKmh * dtHours);
      const maxChunkKm = bp.domain === "NAVAL" || unit.atSea ? 38 : 18;
      const startPos = unit.pos;
      let moved = false;

      while (remainingKm > 1e-5 && unit.waypoints.length > 0) {
        let wp = unit.waypoints[0];
        let segDist = haversineKm(unit.pos, wp);
        const isSurfaceMover =
          bp.domain === "GROUND" || bp.domain === "STRATEGIC" || bp.domain === "NAVAL";

        if (isSurfaceMover) {
          querySpatialNeighbors(
            bp.domain === "NAVAL" || unit.atSea ? shipSpatial : landSpatial,
            unit.pos,
            neighborScratch,
          );

          // A) Smooth intermediate corner-cutting so groups never bottleneck on a single grid-cell point
          if (unit.waypoints.length > 1 && segDist <= 52) {
            const nextWp = unit.waypoints[1];
            const wpIsSea = !getCountryAtPoint(wp) && isNavigableWaterPoint(wp);
            const nextIsSea = !getCountryAtPoint(nextWp) && isNavigableWaterPoint(nextWp);
            const sameMedium =
              bp.domain === "NAVAL" || (Boolean(unit.atSea) === wpIsSea && wpIsSea === nextIsSea);
            if (sameMedium) {
              let wpCrowded = segDist <= 26;
              if (!wpCrowded) {
                for (let ni = 0; ni < neighborScratch.length; ni++) {
                  const ally = neighborScratch[ni];
                  if (ally.id === unit.id || ally.hp <= 0) continue;
                  if (!areAllied(state, unit.nationId, ally.nationId)) continue;
                  if (bp.domain !== "NAVAL" && UNIT_BLUEPRINTS[ally.type].domain === "AIR") continue;
                  if (haversineKm(ally.pos, wp) <= (bp.domain === "NAVAL" ? 72 : 46)) {
                    wpCrowded = true;
                    break;
                  }
                }
              }
              const chordToNextKm = haversineKm(unit.pos, nextWp);
              if (wpCrowded && chordToNextKm <= 210 && isTravelLegClear(state, unit, nextWp)) {
                unit.waypoints.shift();
                continue;
              }
            }
          }

          // B) Crowded final-destination completion / re-slotting when another parked ally already occupies `wp`
          if (unit.waypoints.length === 1 && !unit.targetUnitId) {
            const arriveProbeKm = bp.domain === "NAVAL" ? 90 : 58;
            const occupyCheckKm = bp.domain === "NAVAL" ? 68 : 44;
            if (segDist <= arriveProbeKm && !(unit.atSea && bp.domain !== "NAVAL")) {
              let wpOccupiedByParkedAlly = false;
              for (let ni = 0; ni < neighborScratch.length; ni++) {
                const ally = neighborScratch[ni];
                if (ally.id === unit.id || ally.hp <= 0 || ally.waypoints.length > 0) continue;
                if (!areAllied(state, unit.nationId, ally.nationId)) continue;
                if (bp.domain !== "NAVAL" && UNIT_BLUEPRINTS[ally.type].domain === "AIR") continue;
                if (haversineKm(ally.pos, wp) <= occupyCheckKm) {
                  wpOccupiedByParkedAlly = true;
                  break;
                }
              }
              if (wpOccupiedByParkedAlly) {
                const excl = new Set([unit.id]);
                const approach = segDist > 0.2 ? bearingRad(unit.pos, wp) : unit.headingRad;
                if (bp.domain === "NAVAL") {
                  const occSea = collectOccupiedFriendlyOceanPoints(state, unit.nationId, wp, excl, 220);
                  const altSea = findOpenOceanSlotNear(
                    wp,
                    occSea,
                    72,
                    approach,
                    wp,
                    getOceanBasinAt(unit.pos),
                  );
                  if (altSea && haversineKm(altSea, wp) > 8 && haversineKm(unit.pos, altSea) > 10) {
                    unit.waypoints[0] = altSea;
                    wp = altSea;
                    segDist = haversineKm(unit.pos, wp);
                  } else {
                    unit.waypoints = [];
                    break;
                  }
                } else {
                  const occLand = collectOccupiedFriendlyLandPoints(state, unit.nationId, wp, excl, 180);
                  const maxRad = unit.targetCityId ? 90 : 135;
                  const altLand = findOpenLandSlotNear(
                    state,
                    unit.nationId,
                    wp,
                    occLand,
                    46,
                    approach,
                    wp,
                    maxRad,
                    getEffectiveLandOwnerAtPoint(state, unit.pos),
                  );
                  if (altLand && haversineKm(altLand, wp) > 6 && haversineKm(unit.pos, altLand) > 8) {
                    const directOk =
                      haversineKm(unit.pos, altLand) <= 130 &&
                      isTravelLegClear(state, unit, altLand);
                    if (directOk) {
                      unit.waypoints[0] = altLand;
                      wp = altLand;
                      segDist = haversineKm(unit.pos, wp);
                    } else {
                      unit.waypoints = [];
                      break;
                    }
                  } else {
                    unit.waypoints = [];
                    break;
                  }
                }
              }
            }
          }
        }

        const targetBearing = segDist > 0.05 ? bearingRad(unit.pos, wp) : unit.headingRad;

        const stepBudgetKm = enforcesZoC ? Math.min(remainingKm, maxChunkKm) : remainingKm;
        const actualStepKm = Math.min(segDist, stepBudgetKm);
        let stepped = stepTowardGeo(unit.pos, wp, stepBudgetKm);
        let moveBearing = targetBearing;

        // Smooth local tangential passing around stationary or oncoming/crossing friendly surface units!
        if (isSurfaceMover && segDist > 14 && actualStepKm > 0.02) {
          const isNavalLike = bp.domain === "NAVAL" || Boolean(unit.atSea);
          const avoidKm = isNavalLike ? 94 : 62;
          const clearanceKm = isNavalLike ? 56 : 36;
          let blockingAlly: UnitState | undefined;
          let blockingDist = avoidKm;
          let blockingAngleDiff = 0;
          let brngToBlockingAlly = 0;

          for (let ni = 0; ni < neighborScratch.length; ni++) {
            const ally = neighborScratch[ni];
            if (ally.id === unit.id || ally.hp <= 0) continue;
            if (!areAllied(state, unit.nationId, ally.nationId)) continue;
            const allyDom = UNIT_BLUEPRINTS[ally.type].domain;
            if (isNavalLike) {
              if (allyDom !== "NAVAL" && !ally.atSea) continue;
            } else {
              if (ally.atSea || allyDom === "AIR" || allyDom === "NAVAL") continue;
            }
            if (fastTangentKm(unit.pos.lon, unit.pos.lat, ally.pos.lon, ally.pos.lat) > avoidKm * 1.15) {
              continue;
            }
            // Units marching in roughly the same direction (< 42 deg) flow together without dodging each other!
            if (
              ally.waypoints.length > 0 &&
              !ally.engagedWithId &&
              Math.abs(normalizeAngleRad(ally.headingRad - targetBearing)) < 0.72
            ) {
              continue;
            }
            const dAlly = haversineKm(unit.pos, ally.pos);
            if (dAlly >= blockingDist || dAlly < 0.4) continue;
            const brngToAlly = bearingRad(unit.pos, ally.pos);
            const angDiff = normalizeAngleRad(brngToAlly - targetBearing);
            if (Math.abs(angDiff) < 1.18) {
              blockingDist = dAlly;
              blockingAlly = ally;
              blockingAngleDiff = angDiff;
              brngToBlockingAlly = brngToAlly;
            }
          }

          if (blockingAlly) {
            // COLREG starboard rule for head-on movers: BOTH steer +1 (to their own right), putting opposite
            // directions into opposite lanes! Stationary blockers use lateral offset or deterministic pair sign.
            const prefSign =
              Math.abs(blockingAngleDiff) > 0.14
                ? -Math.sign(blockingAngleDiff)
                : blockingAlly.waypoints.length > 0 && !blockingAlly.engagedWithId
                  ? 1
                  : pairSeedAngleRad(unit.id, blockingAlly.id) >= Math.PI
                    ? 1
                    : -1;

            for (const sign of [prefSign, -prefSign]) {
              let steerBrng: number;
              if (blockingDist <= clearanceKm) {
                // Close pass: orbit smoothly outward along the ally's ~98 deg tangent
                steerBrng = normalizeAngleRad(brngToBlockingAlly - sign * (Math.PI * 0.54));
              } else {
                const t = clamp(1 - (blockingDist - clearanceKm) / Math.max(1, avoidKm - clearanceKm), 0, 1);
                const steerMag = 0.42 + 0.62 * t;
                steerBrng = normalizeAngleRad(targetBearing + sign * steerMag);
              }
              const candPos = destinationGeo(unit.pos, steerBrng, actualStepKm);
              let terrainOk: boolean;
              if (isNavalLike) {
                terrainOk = isNavigableWaterPoint(candPos);
              } else {
                const curOwner = getEffectiveLandOwnerAtPoint(state, unit.pos);
                const nextOwner = getEffectiveLandOwnerAtPoint(state, candPos);
                const transOk =
                  !curOwner ||
                  !nextOwner ||
                  curOwner === nextOwner ||
                  canCrossLandTransition(state, unit.nationId, curOwner, nextOwner, candPos);
                terrainOk = transOk && isValidLandUnitSpot(state, unit.nationId, candPos);
              }
              if (!terrainOk) continue;

              const newAllyDist = haversineKm(candPos, blockingAlly.pos);
              const newWpDist = haversineKm(candPos, wp);
              const minSafeAllyDist =
                blockingDist <= clearanceKm
                  ? blockingDist - 0.05
                  : Math.min(clearanceKm, blockingDist - actualStepKm * 0.35);
              if (newAllyDist >= minSafeAllyDist && newWpDist < segDist - actualStepKm * 0.04) {
                stepped = { pos: { lon: candPos.lon, lat: candPos.lat, altKm: 0 }, arrived: false };
                moveBearing = steerBrng;
                break;
              }
            }
          }
        }

        if (segDist > 0.05) {
          unit.headingRad = interpolateHeadingRad(unit.headingRad, moveBearing, dtHours);
        }

        if (bp.domain === "GROUND" || bp.domain === "STRATEGIC") {
          const wpIsWater = !getCountryAtPoint(wp) && isNavigableWaterPoint(wp);
          const curLandOwner = unit.atSea ? null : getEffectiveLandOwnerAtPoint(state, unit.pos);
          const nextLandOwner = getEffectiveLandOwnerAtPoint(state, stepped.pos);
          const transitionOk =
            unit.atSea ||
            !curLandOwner ||
            !nextLandOwner ||
            curLandOwner === nextLandOwner ||
            canCrossLandTransition(state, unit.nationId, curLandOwner, nextLandOwner, stepped.pos);
          const onLandSpot = transitionOk && isValidLandUnitSpot(state, unit.nationId, stepped.pos);

          if (onLandSpot) {
            if (unit.atSea) {
              // Amphibious landing complete — unit hits the beach!
              unit.atSea = false;
              const beachCtrl =
                getTerritoryControllerAt(state, stepped.pos) ?? getCountryAtPoint(stepped.pos);
              const hostileOrContestedBeach =
                Boolean(beachCtrl && !areAllied(state, unit.nationId, beachCtrl)) ||
                findBlockingZoCFoe(unit, stepped.pos, unit.type) !== null;
              if (hostileOrContestedBeach) {
                const hasAmphibFleet = hasTech(nation, "LOGISTICS_T3");
                unit.amphibiousLandingTicks = hasAmphibFleet ? 24 : 48;
                unit.org = Math.min(unit.org, unit.maxOrg * (hasAmphibFleet ? 0.88 : 0.72));
              }
              markGridDirtyAt(state, stepped.pos);
            }
          } else if ((wpIsWater || unit.atSea) && isNavigableWaterPoint(stepped.pos)) {
            // Sailing over ocean water on amphibious sea-lift transport!
            unit.atSea = true;
            unit.entrenchment = 0;
          } else if (
            !unit.atSea &&
            segDist <= 55 &&
            !isValidLandUnitSpot(state, unit.nationId, unit.pos) &&
            isValidLandUnitSpot(state, unit.nationId, wp)
          ) {
            // Started off permitted ground: let it walk the short way back instead of refusing every step
            unit.entrenchment = 0;
          } else if (
            unit.atSea &&
            segDist <= 55 &&
            isValidLandUnitSpot(state, unit.nationId, wp)
          ) {
            // Disembark cleanly onto target beachhead waypoint across coastal polygon edge!
            stepped = { pos: { lon: wp.lon, lat: wp.lat, altKm: 0 }, arrived: true };
            unit.atSea = false;
            const beachCtrl = getTerritoryControllerAt(state, wp) ?? getCountryAtPoint(wp);
            const hostileOrContestedBeach =
              Boolean(beachCtrl && !areAllied(state, unit.nationId, beachCtrl)) ||
              findBlockingZoCFoe(unit, wp, unit.type) !== null;
            if (hostileOrContestedBeach) {
              const hasAmphibFleet = hasTech(nation, "LOGISTICS_T3");
              unit.amphibiousLandingTicks = hasAmphibFleet ? 24 : 48;
              unit.org = Math.min(unit.org, unit.maxOrg * (hasAmphibFleet ? 0.88 : 0.72));
            }
            markGridDirtyAt(state, wp);
          } else {
            const finalGoal = unit.waypoints[unit.waypoints.length - 1];
            const finalSnap = snapToNearestPermittedLand(state, unit.nationId, finalGoal, 2);
            if (!finalSnap) {
              // Final destination itself is no longer permitted (e.g. war ended)
              unit.waypoints = [];
              unit.targetUnitId = undefined;
              unit.targetCityId = undefined;
              if (unit.posture === "MOVE" || unit.posture === "RETREAT") {
                unit.posture = "HOLD";
              }
              break;
            }

            // Border-slide recovery: glide along the border/coastline instead of clipping and halting!
            let recoveredPos: GeoPoint | null = null;
            let recoveredBrng = moveBearing;
            const headingBias = normalizeAngleRad(unit.headingRad - targetBearing) >= 0 ? 1 : -1;
            const slideAngles = [
              0.35 * headingBias,
              -0.35 * headingBias,
              0.75 * headingBias,
              -0.75 * headingBias,
              1.15 * headingBias,
              -1.15 * headingBias,
              1.48 * headingBias,
              -1.48 * headingBias,
            ];
            for (let si = 0; si < slideAngles.length; si++) {
              const candBrng = normalizeAngleRad(targetBearing + slideAngles[si]);
              const candPos = destinationGeo(unit.pos, candBrng, actualStepKm);
              let candOk: boolean;
              if (unit.atSea) {
                candOk = isNavigableWaterPoint(candPos);
              } else {
                const c0 = getEffectiveLandOwnerAtPoint(state, unit.pos);
                const c1 = getEffectiveLandOwnerAtPoint(state, candPos);
                const transOk =
                  !c0 || !c1 || c0 === c1 || canCrossLandTransition(state, unit.nationId, c0, c1, candPos);
                candOk = transOk && isValidLandUnitSpot(state, unit.nationId, candPos);
              }
              const maxAllowedDist = Math.abs(slideAngles[si]) > 1.3 ? segDist + actualStepKm * 0.04 : segDist - 0.02;
              if (candOk && haversineKm(candPos, wp) < maxAllowedDist) {
                recoveredPos = { lon: candPos.lon, lat: candPos.lat, altKm: 0 };
                recoveredBrng = candBrng;
                break;
              }
            }

            if (recoveredPos) {
              stepped = { pos: recoveredPos, arrived: false };
              unit.headingRad = interpolateHeadingRad(unit.headingRad, recoveredBrng, dtHours);
            } else if (
              !unit.atSea &&
              isNavigableWaterPoint(stepped.pos) &&
              !getCountryAtPoint(stepped.pos) &&
              isWaterSegmentClear(unit.pos, wp)
            ) {
              // Standing on the bank of a carved strait with a sea lane straight to the next waypoint: re-embark
              unit.atSea = true;
              unit.entrenchment = 0;
            } else if (
              unit.waypoints.length > 1 &&
              segDist < 48 &&
              isTravelLegClear(state, unit, unit.waypoints[1])
            ) {
              // Skip intermediate border-clipped waypoint and steer toward next leg
              unit.waypoints.shift();
              continue;
            } else if (throttle.hoursSinceRecompute >= 0.45) {
              // Re-plot clean A* (or amphibious) path around concave border/bay corner
              throttle.hoursSinceRecompute = 0;
              const excl = new Set([unit.id]);
              let rerouted = unit.atSea
                ? []
                : computeLandPath(state, unit.nationId, unit.pos, finalSnap.point, excl);
              if (rerouted.length === 0) {
                rerouted = computeAmphibiousPath(
                  state,
                  unit.nationId,
                  unit.pos,
                  finalSnap.point,
                  excl,
                );
              }
              if (rerouted.length > 0) {
                unit.waypoints = rerouted;
                continue;
              }
              unit.waypoints = [];
              if (unit.posture === "MOVE" || unit.posture === "RETREAT") {
                unit.posture = "HOLD";
              }
              break;
            } else {
              break;
            }
          }
        } else if (bp.domain === "NAVAL") {
          if (!isNavigableWaterPoint(stepped.pos)) {
            let recoveredSea: GeoPoint | null = null;
            for (const ang of [0.45, -0.45, 0.9, -0.9, 1.35, -1.35]) {
              const cand = destinationGeo(unit.pos, normalizeAngleRad(targetBearing + ang), actualStepKm);
              if (isNavigableWaterPoint(cand) && haversineKm(cand, wp) < segDist - 0.03) {
                recoveredSea = { lon: cand.lon, lat: cand.lat, altKm: 0 };
                break;
              }
            }
            if (recoveredSea) {
              stepped = { pos: recoveredSea, arrived: false };
            } else if (
              unit.waypoints.length > 1 &&
              segDist < 58 &&
              isTravelLegClear(state, unit, unit.waypoints[1])
            ) {
              unit.waypoints.shift();
              continue;
            } else if (throttle.hoursSinceRecompute >= 0.5) {
              throttle.hoursSinceRecompute = 0;
              const finalGoal = unit.waypoints[unit.waypoints.length - 1];
              const rerouted = computeOceanPath(
                unit.pos,
                finalGoal,
                state,
                unit.nationId,
                new Set([unit.id]),
              );
              if (rerouted.length > 0) {
                unit.waypoints = rerouted;
                continue;
              }
              break;
            } else {
              break;
            }
          }
        } else if (bp.domain === "AIR") {
          const finalWp = unit.waypoints[unit.waypoints.length - 1];
          if (!isAirDestinationPermitted(state, unit.nationId, finalWp)) {
            unit.waypoints = [];
            unit.targetUnitId = undefined;
            unit.targetCityId = undefined;
            if (unit.posture === "MOVE") {
              unit.posture = "HOLD";
            }
            break;
          }
        }

        unit.pos = stepped.pos;
        moved = true;

        // Check if this sub-step entered an enemy unit's Zone-of-Control: interrupt travel immediately!
        if (!unit.atSea && (bp.domain === "GROUND" || bp.domain === "STRATEGIC" || unit.type === "CARRIER_GROUP")) {
          const hitZoC = findBlockingZoCFoe(unit, unit.pos, unit.type);
          if (hitZoC) {
            unit.engagedWithId = hitZoC.foe.id;
            hitZoC.foe.engagedWithId = unit.id;
            const brngToWp = bearingRad(unit.pos, wp);
            const brngToFoe = bearingRad(unit.pos, hitZoC.foe.pos);
            const angleDiffDeg = Math.abs(normalizeAngleRad(brngToWp - brngToFoe)) * (180 / Math.PI);
            const retreatingAway =
              isOrderedAwayFrom(
                unit,
                hitZoC.foe,
                hitZoC.distKm,
                hitZoC.distKm < haversineKm(startPos, hitZoC.foe.pos),
              ) ||
              (angleDiffDeg >= 105 && hitZoC.distKm > haversineKm(startPos, hitZoC.foe.pos));
            if (!retreatingAway) {
              unit.headingRad = interpolateHeadingRad(unit.headingRad, brngToFoe, dtHours);
              remainingKm = 0;
              break;
            }
          }
        }

        if (stepped.arrived) {
          remainingKm = Math.max(0, remainingKm - segDist);
          unit.waypoints.shift();
        } else {
          remainingKm = Math.max(0, remainingKm - actualStepKm);
        }
      }

      if (moved && bp.domain === "GROUND") {
        unit.entrenchment = Math.max(0, unit.entrenchment - 0.07 * dtScale);
        if (bp.frontlineWeight > 0) {
          markGridDirtyAt(state, startPos);
          markGridDirtyAt(state, unit.pos);
        }
      }

      // Anti-stuck progress watchdog (measured in expected travel km so slow Radars/SAMs never false-trigger!)
      if (unit.waypoints.length > 0 && !unit.engagedWithId) {
        const curWp = unit.waypoints[0];
        const curDist = haversineKm(unit.pos, curWp);
        const sameTrackedWp =
          Math.abs(curWp.lon - throttle.trackedWpLon) < 1e-4 &&
          Math.abs(curWp.lat - throttle.trackedWpLat) < 1e-4;
        if (!sameTrackedWp || curDist < throttle.bestDistKm - 0.35) {
          throttle.trackedWpLon = curWp.lon;
          throttle.trackedWpLat = curWp.lat;
          throttle.bestDistKm = curDist;
          throttle.stalledExpectedKm = 0;
        } else {
          throttle.stalledExpectedKm += Math.max(0, speedKmh * dtHours);
          if (throttle.stalledExpectedKm >= 22) {
            throttle.stalledExpectedKm = 0;
            const finalGoal = unit.waypoints[unit.waypoints.length - 1];
            const excl = new Set([unit.id]);
            if (unit.waypoints.length > 1 && curDist <= 68) {
              const nextWp = unit.waypoints[1];
              const curIsSea = !getCountryAtPoint(curWp) && isNavigableWaterPoint(curWp);
              const nextIsSea = !getCountryAtPoint(nextWp) && isNavigableWaterPoint(nextWp);
              if (
                (bp.domain === "NAVAL" || curIsSea === nextIsSea) &&
                isTravelLegClear(state, unit, nextWp)
              ) {
                unit.waypoints.shift();
              } else {
                const rerouted = computePathForUnitToTarget(state, unit, finalGoal, excl);
                if (rerouted.length > 0) unit.waypoints = rerouted;
              }
            } else if (!unit.targetUnitId && curDist <= (bp.domain === "NAVAL" ? 95 : 68)) {
              unit.waypoints = [];
            } else if (throttle.hoursSinceRecompute >= 0.4) {
              throttle.hoursSinceRecompute = 0;
              let resolvedGoal = finalGoal;
              if (bp.domain === "NAVAL") {
                const occSea = collectOccupiedFriendlyOceanPoints(state, unit.nationId, finalGoal, excl, 240);
                resolvedGoal =
                  findOpenOceanSlotNear(
                    finalGoal,
                    occSea,
                    72,
                    bearingRad(unit.pos, finalGoal),
                    finalGoal,
                    getOceanBasinAt(unit.pos),
                  ) ?? finalGoal;
              } else if (bp.domain === "GROUND" || bp.domain === "STRATEGIC") {
                const occLand = collectOccupiedFriendlyLandPoints(state, unit.nationId, finalGoal, excl, 200);
                resolvedGoal =
                  findOpenLandSlotNear(
                    state,
                    unit.nationId,
                    finalGoal,
                    occLand,
                    46,
                    bearingRad(unit.pos, finalGoal),
                    finalGoal,
                    unit.targetCityId ? 92 : 145,
                    unit.atSea ? null : getEffectiveLandOwnerAtPoint(state, unit.pos),
                  ) ?? finalGoal;
              }
              const rerouted = computePathForUnitToTarget(state, unit, resolvedGoal, excl);
              if (rerouted.length > 0) {
                unit.waypoints = rerouted;
              } else {
                unit.waypoints = [];
              }
            }
          }
        }
      } else {
        throttle.trackedWpLon = NaN;
        throttle.trackedWpLat = NaN;
        throttle.bestDistKm = Infinity;
        throttle.stalledExpectedKm = 0;
      }

      if (unit.waypoints.length === 0 && (unit.posture === "MOVE" || unit.posture === "RETREAT")) {
        unit.posture = "HOLD";
      }
    } else if (bp.domain === "GROUND") {
      digIn(unit, dtScale);
    }
  }

  // 1b. Out-of-Combat Smooth Healing (fast-skipping 90%+ units already at full HP & ORG!)
  let suppliedFriendlyCities: CityState[] | null = null;
  const assaultedIds = new Set<UnitId>();
  for (const unit of allLiveUnits) {
    if (unit.engagedWithId && unit.posture === "ATTACK") assaultedIds.add(unit.engagedWithId);
  }
  for (let ui = 0; ui < allLiveUnits.length; ui++) {
    const unit = allLiveUnits[ui];
    if (unit.hp <= 0 || unit.encircled || unit.supplyStock < 0.15) continue;
    // Only ground units with a supply line get replacements while in contact
    const inContact = Boolean(unit.engagedWithId);
    if (inContact && (UNIT_BLUEPRINTS[unit.type].domain !== "GROUND" || unit.supplyStock < 0.35)) continue;
    if (unit.hp >= unit.maxHp && unit.org >= unit.maxOrg) {
      continue;
    }
    if (!suppliedFriendlyCities) {
      suppliedFriendlyCities = Object.values(state.cities).filter((c) => c.nodeHealth >= 0.25);
    }
    const bp = UNIT_BLUEPRINTS[unit.type];
    const nation = state.nations[unit.nationId];
    const contactRate = assaultedIds.has(unit.id) ? ASSAULTED_REPLACEMENT_RATE : CONTACT_REPLACEMENT_RATE;
    const supplyScale = (0.35 + 0.65 * clamp(unit.supplyStock, 0, 1)) * (inContact ? contactRate : 1);

    let cityBonus = 1.0;
    const nearDist = bp.domain === "NAVAL" ? 280 : 140;
    for (let ci = 0; ci < suppliedFriendlyCities.length; ci++) {
      const c = suppliedFriendlyCities[ci];
      if (!areAllied(state, unit.nationId, c.controllerId)) continue;
      if (fastTangentKm(unit.pos.lon, unit.pos.lat, c.pos.lon, c.pos.lat) <= nearDist) {
        cityBonus = 1.12;
        break;
      }
    }

    const stationary = unit.waypoints.length === 0;
    const hpRatePerHour = (stationary ? 0.0048 : 0.0022) * unit.maxHp * supplyScale * cityBonus;
    const orgRatePerHour = (stationary ? 0.01 : 0.005) * unit.maxOrg * supplyScale * cityBonus;

    if (unit.org < unit.maxOrg) {
      unit.org = Math.min(unit.maxOrg, unit.org + orgRatePerHour * dtHours);
    }
    if (unit.hp < unit.maxHp) {
      const rawHeal = Math.min(unit.maxHp - unit.hp, hpRatePerHour * dtHours);
      const mpCostK = (rawHeal / Math.max(1, unit.maxHp)) * bp.manpowerK * 0.85;
      if (!nation) {
        unit.hp = Math.min(unit.maxHp, unit.hp + rawHeal);
      } else if (nation.manpowerPoolK > 0.02 && mpCostK > 0) {
        const availRatio = clamp(nation.manpowerPoolK / mpCostK, 0, 1);
        const actualHeal = rawHeal * availRatio;
        const actualMpUsed = mpCostK * availRatio;
        nation.manpowerPoolK = Math.max(0, nation.manpowerPoolK - actualMpUsed);
        unit.hp = Math.min(unit.maxHp, unit.hp + actualHeal);
      }
    }
  }

  // 1c. Physical Unit Collision / Separation Radius (~75 km Land, ~110 km Naval) so divisions never stack on 1 point
  applyPhysicalUnitSeparation(state, dtHours);

  // 2. Continuous Per-Frame Missile & Interceptor Flight Progression
  for (const strike of Object.values(state.strikes)) {
    if (strike.launchDelayTicks > 0 || strike.intercepted || strike.detonated) {
      continue;
    }

    if (strike.profile === "INTERCEPTOR") {
      const chased = strike.targetStrikeId ? state.strikes[strike.targetStrikeId] : undefined;
      const dest = chased ? chased.currentPos : strike.target;
      const totalDistKm = Math.max(40, haversineKm(strike.origin, dest));
      const ratePerHour = clamp((strike.speedKmh * TACTICAL_STRIKE_TIME_SCALE) / totalDistKm, 0.16, 0.4);
      strike.progress = clamp(strike.progress + ratePerHour * dtHours, 0, 1.0);
      strike.currentPos = slerpGeo(strike.origin, dest, strike.progress, strike.apogeeKm);
      continue;
    }

    if (!strikeCheckedProgressMap.has(strike)) {
      strikeCheckedProgressMap.set(strike, strike.progress);
    }

    const deltaProgress = computeStrikeStepProgress(strike, dtHours);
    strike.progress = clamp(strike.progress + deltaProgress, 0, 1.0);
    updateStrikeCurrentPos(strike);
  }
}

function pairSeedAngleRad(idA: string, idB: string): number {
  let h = 2166136261 >>> 0;
  const s = `${idA}|${idB}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return ((h % 360) * Math.PI) / 180;
}

function isValidLandUnitSpot(state: GameState, nationId: NationId, cand: GeoPoint): boolean {
  if (!isPointOnLand(cand)) return false;
  const cid = getCountryAtPoint(cand);
  if (!cid) return false;
  return canLandUnitEnterPoint(state, nationId, cand, cid);
}

function projectNonOpposingPushBearing(unit: UnitState, rawPushBrng: number): { brng: number; scale: number } {
  if (unit.waypoints.length === 0) {
    return { brng: rawPushBrng, scale: 1.0 };
  }
  const wp = unit.waypoints[0];
  if (haversineKm(unit.pos, wp) < 0.5) {
    return { brng: rawPushBrng, scale: 1.0 };
  }
  const goalBrng = bearingRad(unit.pos, wp);
  const diff = normalizeAngleRad(rawPushBrng - goalBrng);
  if (Math.abs(diff) <= Math.PI * 0.5) {
    // Push already has a forward/lateral component — never opposes unit travel!
    return { brng: rawPushBrng, scale: 0.85 };
  }
  // Convert any backward push into pure lateral tangent slide so separation NEVER pins a moving unit!
  const side = diff >= 0 ? 1 : -1;
  return {
    brng: normalizeAngleRad(goalBrng + side * (Math.PI * 0.5)),
    scale: 0.65,
  };
}

/** Conventional strikes only hurt the attacker's enemies and insurgents, never neutrals who happen to be nearby. */
function isStrikeVictim(state: GameState, attackerId: NationId, unit: UnitState): boolean {
  return unit.isInsurgent
    ? !areAllied(state, attackerId, unit.nationId)
    : areHostileOrAtWar(state, attackerId, unit.nationId);
}

/** Whether the unit can travel straight to `to` from where it stands, by the same rules its route was planned with. */
function isTravelLegClear(state: GameState, unit: UnitState, to: GeoPoint): boolean {
  return UNIT_BLUEPRINTS[unit.type].domain === "NAVAL" || unit.atSea
    ? isWaterSegmentClear(unit.pos, to)
    : isLandSegmentClear(state, unit.nationId, unit.pos, to);
}

function isLegalLandStep(state: GameState, unit: UnitState, cand: GeoPoint): boolean {
  if (!isValidLandUnitSpot(state, unit.nationId, cand)) return false;
  const curOwner = getEffectiveLandOwnerAtPoint(state, unit.pos);
  const nextOwner = getEffectiveLandOwnerAtPoint(state, cand);
  if (curOwner && nextOwner && curOwner !== nextOwner) {
    return canCrossLandTransition(state, unit.nationId, curOwner, nextOwner, cand);
  }
  return true;
}

function applyPhysicalUnitSeparation(state: GameState, dtHours: number): void {
  if (dtHours <= 0) return;
  const landBuckets = new Map<number, UnitState[]>();
  const navalBuckets = new Map<number, UnitState[]>();
  const airBuckets = new Map<number, UnitState[]>();
  const landUnits: UnitState[] = [];
  const navalUnits: UnitState[] = [];
  const airUnits: UnitState[] = [];

  for (const u of Object.values(state.units)) {
    if (u.hp <= 0) continue;
    const dom = UNIT_BLUEPRINTS[u.type].domain;
    if (u.atSea || dom === "NAVAL") {
      navalUnits.push(u);
      const k = spatialCellKey(u.pos.lon, u.pos.lat);
      let arr = navalBuckets.get(k);
      if (!arr) {
        arr = [];
        navalBuckets.set(k, arr);
      }
      arr.push(u);
    } else if (dom === "GROUND" || dom === "STRATEGIC") {
      landUnits.push(u);
      const k = spatialCellKey(u.pos.lon, u.pos.lat);
      let arr = landBuckets.get(k);
      if (!arr) {
        arr = [];
        landBuckets.set(k, arr);
      }
      arr.push(u);
    } else if (dom === "AIR" && u.waypoints.length === 0 && isPointOnLand(u.pos)) {
      airUnits.push(u);
      const k = spatialCellKey(u.pos.lon, u.pos.lat);
      let arr = airBuckets.get(k);
      if (!arr) {
        arr = [];
        airBuckets.set(k, arr);
      }
      arr.push(u);
    }
  }

  landUnits.sort((a, b) => a.id.localeCompare(b.id));
  navalUnits.sort((a, b) => a.id.localeCompare(b.id));
  airUnits.sort((a, b) => a.id.localeCompare(b.id));

  const maxStepScale = 9.0 * clamp(dtHours, 0, 1.5);
  const localScratch: UnitState[] = [];

  // 1) Land separation (GROUND & STRATEGIC only — AIR wings never block or push tanks/infantry!):
  //    - Moving units are fluid in transit (soft 24 km lateral-only lane keeping, zero backward push!).
  //    - Stationary units stay anchored when a moving unit passes by.
  //    - Stationary units at rest settle smoothly to 52 km spacing so tokens never stack on 1 spot.
  const landRestSepKm = 52;
  const landPassSepKm = 34;
  const landTransitSepKm = 24;

  for (let i = 0; i < landUnits.length; i++) {
    const uA = landUnits[i];
    querySpatialNeighbors(landBuckets, uA.pos, localScratch);

    for (let j = 0; j < localScratch.length; j++) {
      const uB = localScratch[j];
      if (uA.id >= uB.id) continue;
      if (!areAllied(state, uA.nationId, uB.nationId)) continue;

      const aMoving = uA.waypoints.length > 0;
      const bMoving = uB.waypoints.length > 0;
      const targetSepKm =
        aMoving && bMoving
          ? landTransitSepKm
          : aMoving || bMoving
            ? landPassSepKm
            : landRestSepKm;

      if (fastTangentKm(uA.pos.lon, uA.pos.lat, uB.pos.lon, uB.pos.lat) >= targetSepKm * 1.2) {
        continue;
      }
      const distKm = haversineKm(uA.pos, uB.pos);
      if (distKm >= targetSepKm) continue;

      const brng = distKm >= 0.4 ? bearingRad(uA.pos, uB.pos) : pairSeedAngleRad(uA.id, uB.id);
      const overlapKm = targetSepKm - distKm;
      const totalPushKm = Math.min(
        overlapKm * (aMoving || bMoving ? 0.35 : 0.55),
        maxStepScale * (aMoving && bMoving ? 0.65 : 1.35),
      );
      if (totalPushKm < 0.02) continue;

      const aHardAnchored =
        !aMoving &&
        (Boolean(uA.engagedWithId) || UNIT_BLUEPRINTS[uA.type].domain === "STRATEGIC");
      const bHardAnchored =
        !bMoving &&
        (Boolean(uB.engagedWithId) || UNIT_BLUEPRINTS[uB.type].domain === "STRATEGIC");

      let shareA = 0.5;
      let shareB = 0.5;
      if (!aMoving && bMoving) {
        // Stationary unit stays planted while moving unit slides laterally past it!
        shareA = 0;
        shareB = 1.0;
      } else if (aMoving && !bMoving) {
        shareA = 1.0;
        shareB = 0;
      } else if (aHardAnchored && !bHardAnchored) {
        shareA = 0;
        shareB = 1.0;
      } else if (bHardAnchored && !aHardAnchored) {
        shareA = 1.0;
        shareB = 0;
      }

      const projA = projectNonOpposingPushBearing(uA, brng + Math.PI);
      const projB = projectNonOpposingPushBearing(uB, brng);
      const pushA = totalPushKm * shareA * projA.scale;
      const pushB = totalPushKm * shareB * projB.scale;

      const candA = pushA > 0.015 ? destinationGeo(uA.pos, projA.brng, pushA) : uA.pos;
      const candB = pushB > 0.015 ? destinationGeo(uB.pos, projB.brng, pushB) : uB.pos;
      const okA = pushA > 0.015 && isLegalLandStep(state, uA, candA);
      const okB = pushB > 0.015 && isLegalLandStep(state, uB, candB);

      if (okA && okB) {
        uA.pos = { lon: candA.lon, lat: candA.lat, altKm: 0 };
        uB.pos = { lon: candB.lon, lat: candB.lat, altKm: 0 };
        markGridDirtyAt(state, uA.pos);
        markGridDirtyAt(state, uB.pos);
      } else if (okB) {
        const soloKm = !aMoving && !bMoving ? Math.min(overlapKm, totalPushKm) : pushB;
        const soloB = destinationGeo(uB.pos, projB.brng, soloKm);
        const finalB = isLegalLandStep(state, uB, soloB) ? soloB : candB;
        uB.pos = { lon: finalB.lon, lat: finalB.lat, altKm: 0 };
        markGridDirtyAt(state, uB.pos);
      } else if (okA) {
        const soloKm = !aMoving && !bMoving ? Math.min(overlapKm, totalPushKm) : pushA;
        const soloA = destinationGeo(uA.pos, projA.brng, soloKm);
        const finalA = isLegalLandStep(state, uA, soloA) ? soloA : candA;
        uA.pos = { lon: finalA.lon, lat: finalA.lat, altKm: 0 };
        markGridDirtyAt(state, uA.pos);
      } else if (!aMoving && !bMoving) {
        // Coastline/border rest fallback: multi-angle lateral slide so parked units unstack along narrow coasts
        for (const slideOffset of [Math.PI / 2, -Math.PI / 2, Math.PI / 3, -Math.PI / 3, (2 * Math.PI) / 3, -(2 * Math.PI) / 3]) {
          if (!bHardAnchored) {
            const slideB = destinationGeo(uB.pos, brng + slideOffset, totalPushKm * 0.8);
            if (isLegalLandStep(state, uB, slideB)) {
              uB.pos = { lon: slideB.lon, lat: slideB.lat, altKm: 0 };
              markGridDirtyAt(state, uB.pos);
              break;
            }
          }
          if (!aHardAnchored) {
            const slideA = destinationGeo(uA.pos, brng + Math.PI + slideOffset, totalPushKm * 0.8);
            if (isLegalLandStep(state, uA, slideA)) {
              uA.pos = { lon: slideA.lon, lat: slideA.lat, altKm: 0 };
              markGridDirtyAt(state, uA.pos);
              break;
            }
          }
        }
      }
    }
  }

  // 2) Naval separation (fluid 38 km lateral lane-keeping in transit; 82 km clean fleet spread at rest)
  const navalRestSepKm = 82;
  const navalPassSepKm = 52;
  const navalTransitSepKm = 38;
  for (let i = 0; i < navalUnits.length; i++) {
    const sA = navalUnits[i];
    querySpatialNeighbors(navalBuckets, sA.pos, localScratch);
    for (let j = 0; j < localScratch.length; j++) {
      const sB = localScratch[j];
      if (sA.id >= sB.id) continue;
      if (!areAllied(state, sA.nationId, sB.nationId)) continue;
      const aMoving = sA.waypoints.length > 0;
      const bMoving = sB.waypoints.length > 0;
      const targetSepKm =
        aMoving && bMoving
          ? navalTransitSepKm
          : aMoving || bMoving
            ? navalPassSepKm
            : navalRestSepKm;

      if (fastTangentKm(sA.pos.lon, sA.pos.lat, sB.pos.lon, sB.pos.lat) >= targetSepKm * 1.2) {
        continue;
      }
      const distKm = haversineKm(sA.pos, sB.pos);
      if (distKm >= targetSepKm) continue;

      const brng = distKm >= 0.5 ? bearingRad(sA.pos, sB.pos) : pairSeedAngleRad(sA.id, sB.id);
      const totalPushKm = Math.min((targetSepKm - distKm) * 0.45, maxStepScale * 1.2);
      if (totalPushKm < 0.02) continue;

      const shareA = !aMoving && bMoving ? 0 : aMoving && !bMoving ? 1.0 : 0.5;
      const shareB = !bMoving && aMoving ? 0 : bMoving && !aMoving ? 1.0 : 0.5;
      const projA = projectNonOpposingPushBearing(sA, brng + Math.PI);
      const projB = projectNonOpposingPushBearing(sB, brng);
      const pushA = totalPushKm * shareA * projA.scale;
      const pushB = totalPushKm * shareB * projB.scale;

      if (pushA > 0.015) {
        const candA = destinationGeo(sA.pos, projA.brng, pushA);
        if (isNavigableWaterPoint(candA)) {
          sA.pos = { lon: candA.lon, lat: candA.lat, altKm: 0 };
        }
      }
      if (pushB > 0.015) {
        const candB = destinationGeo(sB.pos, projB.brng, pushB);
        if (isNavigableWaterPoint(candB)) {
          sB.pos = { lon: candB.lon, lat: candB.lat, altKm: 0 };
        }
      }
    }
  }

  // 3) Stationary grounded Air-unit icon separation (36 km, strictly AIR vs AIR so air wings never block ground forces)
  const airRestSepKm = 36;
  for (let i = 0; i < airUnits.length; i++) {
    const aA = airUnits[i];
    querySpatialNeighbors(airBuckets, aA.pos, localScratch);
    for (let j = 0; j < localScratch.length; j++) {
      const aB = localScratch[j];
      if (aA.id >= aB.id) continue;
      if (!areAllied(state, aA.nationId, aB.nationId)) continue;
      if (fastTangentKm(aA.pos.lon, aA.pos.lat, aB.pos.lon, aB.pos.lat) >= airRestSepKm * 1.2) {
        continue;
      }
      const distKm = haversineKm(aA.pos, aB.pos);
      if (distKm >= airRestSepKm) continue;
      const brng = distKm >= 0.4 ? bearingRad(aA.pos, aB.pos) : pairSeedAngleRad(aA.id, aB.id);
      const pushStepKm = Math.min((airRestSepKm - distKm) * 0.4, maxStepScale * 0.8);
      if (pushStepKm < 0.02) continue;
      const candA = destinationGeo(aA.pos, brng + Math.PI, pushStepKm);
      const candB = destinationGeo(aB.pos, brng, pushStepKm);
      if (isAirDestinationPermitted(state, aA.nationId, candA)) {
        aA.pos = { lon: candA.lon, lat: candA.lat, altKm: 0 };
      }
      if (isAirDestinationPermitted(state, aB.nationId, candB)) {
        aB.pos = { lon: candB.lon, lat: candB.lat, altKm: 0 };
      }
    }
  }
}

const lastWarBorderSignatureMap = new WeakMap<GameState, number>();

function computeWarBorderSignature(state: GameState): number {
  let h = 2166136261 >>> 0;
  for (const nat of Object.values(state.nations)) {
    for (let i = 0; i < nat.id.length; i++) {
      h = Math.imul(h ^ nat.id.charCodeAt(i), 16777619) >>> 0;
    }
    h = Math.imul(h ^ (nat.alive ? 1 : 0), 16777619) >>> 0;
    if (nat.puppetOf) {
      for (let i = 0; i < nat.puppetOf.length; i++) {
        h = Math.imul(h ^ nat.puppetOf.charCodeAt(i), 16777619) >>> 0;
      }
    }
    for (const [peerId, edge] of Object.entries(nat.relations)) {
      if (
        edge.stance === "DECLARED_WAR" ||
        edge.stance === "PROXY_HOSTILITY" ||
        edge.stance === "ALLY"
      ) {
        for (let i = 0; i < peerId.length; i++) {
          h = Math.imul(h ^ peerId.charCodeAt(i), 16777619) >>> 0;
        }
        const stanceCode =
          edge.stance === "DECLARED_WAR" ? 2 : edge.stance === "ALLY" ? 3 : 1;
        h = Math.imul(h ^ stanceCode, 16777619) >>> 0;
      }
    }
  }
  return h;
}

export function* warfareTickPieces(
  state: GameState,
  dtHours: number,
  motionAlreadyApplied = false,
): Generator<void, void> {
  const dtScale = Math.max(0.05, dtHours / 3);
  state.defcon = getWorldHighestNuclearDefcon(state);

  // Only run full-world unit repatriation when diplomatic war/peace/puppet borders actually change!
  const borderSig = computeWarBorderSignature(state);
  if (lastWarBorderSignatureMap.get(state) !== borderSig) {
    lastWarBorderSignatureMap.set(state, borderSig);
    repatriateStrandedUnits(state);
  }

  // -------------------------------------------------------------------------
  // 1. Cyber & Impacts Maintenance + Magazine Reloads
  // -------------------------------------------------------------------------
  for (const nation of Object.values(state.nations)) {
    if (!nation.alive) continue;
    let regenMult = 1.0;
    if (hasTech(nation, "CYBER_T1")) regenMult += 0.25;
    regenMult += 0.15 * countAiTechs(nation);
    nation.cyberBandwidth = clamp(nation.cyberBandwidth + 2.2 * dtScale * regenMult, 0, 100);

    for (const [abilityKey, readyTick] of Object.entries(nation.cyberCooldowns)) {
      if (readyTick !== undefined && readyTick <= state.tick) {
        delete nation.cyberCooldowns[abilityKey as keyof typeof nation.cyberCooldowns];
      }
    }
  }

  state.cyberEffects = state.cyberEffects.filter((e) => e.expiresAtTick > state.tick);
  state.impacts = state.impacts.filter((imp) => imp.expiresAtTick > state.tick);

  const cityList = Object.values(state.cities);

  for (const unit of Object.values(state.units)) {
    const nation = state.nations[unit.nationId];
    syncUnitTechStats(nation, unit);
    if ((unit.amphibiousLandingTicks ?? 0) > 0 && !unit.atSea) {
      unit.amphibiousLandingTicks = Math.max(0, (unit.amphibiousLandingTicks ?? 0) - 1);
    }

    if (unit.magazine < unit.magazineMax) {
      const bp = UNIT_BLUEPRINTS[unit.type];
      // Ships & Submarines ALWAYS auto-reload at sea with zero manual port micro!
      const canReload =
        bp.domain === "NAVAL"
          ? !isUnitBlackedOut(state, unit)
          : unit.supplyStock >= 0.3 && !isUnitBlackedOut(state, unit);

      if (canReload) {
        const baseReload =
          unit.type === "DRONE_SWARM"
            ? 0.34
            : unit.type === "MISSILE_COMPLEX"
              ? 0.14
              : 0.2;
        let reloadRate =
          baseReload *
          dtScale *
          (0.4 + 0.6 * clamp(unit.supplyStock, 0, 1));
        if (unit.type === "MISSILE_COMPLEX" && hasTech(nation, "HYPERSONICS_T1")) {
          reloadRate *= 1.2;
        }
        if (hasTech(nation, "AI_CHIPS_T4")) {
          reloadRate *= 1.4;
        }
        if (nation) {
          reloadRate *= 1 - 0.45 * clamp(nation.resourceShortage.CHIP, 0, 1);
        }

        unit.reloadProgress += reloadRate;
        while (unit.reloadProgress >= 1.0 && unit.magazine < unit.magazineMax) {
          unit.magazine += 1;
          unit.reloadProgress -= 1.0;
        }
        if (unit.magazine >= unit.magazineMax) {
          unit.reloadProgress = 0;
        }
      }
    }
  }

  // Tick down synchronized ToT salvo launch delays on tick boundary before motion
  const waitingFlightTickStrikes = new Set<string>();
  for (const strike of Object.values(state.strikes)) {
    if (strike.intercepted || strike.detonated) {
      delete state.strikes[strike.id];
      continue;
    }
    if (strike.launchDelayTicks > 0) {
      strike.launchDelayTicks -= 1;
      if (strike.launchDelayTicks > 0) {
        waitingFlightTickStrikes.add(strike.id);
        continue;
      }
      const isRegionalStrike = strike.launcherId.startsWith("reg_");
      const launcher = isRegionalStrike ? undefined : state.units[strike.launcherId];
      if (!isRegionalStrike && !launcher && !strike.isDecoy) {
        delete state.strikes[strike.id];
        continue;
      }
      if (isRegionalStrike && !state.nations[strike.actorId]?.alive) {
        delete state.strikes[strike.id];
        continue;
      }
      if (launcher?.type === "MISSILE_SUB") {
        launcher.revealUntilTick = Math.max(launcher.revealUntilTick, state.tick + 12);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Spherical Unit & Strike Motion (auto-run for headless ticks when !motionAlreadyApplied)
  // -------------------------------------------------------------------------
  if (!motionAlreadyApplied) {
    advanceContinuousMotion(state, dtHours);
  }

  // -------------------------------------------------------------------------
  // 3. Ground Frontline Combat, Legacy Strategic Overrun, Naval Ship Battles & Regional Support
  // -------------------------------------------------------------------------
  const nationsAtWar = new Set<NationId>();
  for (const nat of Object.values(state.nations)) {
    if (!nat.alive) continue;
    for (const [peerId, edge] of Object.entries(nat.relations)) {
      if (
        (edge.stance === "DECLARED_WAR" || edge.stance === "PROXY_HOSTILITY") &&
        state.nations[peerId]?.alive
      ) {
        nationsAtWar.add(nat.id);
        nationsAtWar.add(peerId);
      }
    }
  }

  const anchorsIndex =
    nationsAtWar.size > 0
      ? buildRegionalAnchorsIndex(state, nationsAtWar)
      : new Map<NationId, NationRegionalAnchorSet>();

  const allUnits = Object.values(state.units);
  const warringGroundUnits: UnitState[] = [];
  const warringStrategicUnits: UnitState[] = [];
  const warringShipUnits: UnitState[] = [];
  const supportUnitsPool: UnitState[] = [];
  const partisans = allUnits.filter((u) => u.isInsurgent && u.hp > 0);

  for (const u of allUnits) {
    u.engagedWithId = undefined;
    if (u.hp <= 0) continue;
    if (
      u.type === "DRONE_SWARM" ||
      u.type === "STRIKE_WING" ||
      u.type === "SAM_ABM" ||
      u.type === "CARRIER_GROUP"
    ) {
      supportUnitsPool.push(u);
    }
    if (!nationsAtWar.has(u.nationId) && !isNearAny(u, partisans)) continue;
    if (u.atSea) continue;
    const dom = UNIT_BLUEPRINTS[u.type].domain;
    if (dom === "GROUND") warringGroundUnits.push(u);
    else if (u.type === "CARRIER_GROUP") warringShipUnits.push(u);
    else if (dom === "STRATEGIC" || (dom === "AIR" && isPointOnLand(u.pos))) {
      warringStrategicUnits.push(u);
    }
  }

  const engagedPairs = new Map<string, [UnitState, UnitState]>();
  for (let i = 0; i < warringGroundUnits.length; i++) {
    const uA = warringGroundUnits[i];
    const rA = Math.max(ZOC_GROUND_KM, UNIT_BLUEPRINTS[uA.type].combatRadiusKm);
    let closestFoe: UnitState | undefined;
    let closestDist = Infinity;
    let foeWedges = 0;

    for (let j = 0; j < warringGroundUnits.length; j++) {
      if (i === j) continue;
      const uB = warringGroundUnits[j];
      const approxKm = fastTangentKm(uA.pos.lon, uA.pos.lat, uB.pos.lon, uB.pos.lat);
      if (approxKm > 155) continue;
      if (!canUnitsFight(state, uA, uB)) continue;

      const distKm = haversineKm(uA.pos, uB.pos);
      if (distKm <= 135) {
        const brng = bearingRad(uA.pos, uB.pos);
        const w = ((Math.floor(((brng + Math.PI) / (2 * Math.PI)) * 6) % 6) + 6) % 6;
        foeWedges |= 1 << w;
      }

      const engageR = Math.max(rA, ZOC_GROUND_KM, UNIT_BLUEPRINTS[uB.type].combatRadiusKm);
      if (distKm <= engageR && distKm < closestDist) {
        closestDist = distKm;
        closestFoe = uB;
      }
    }

    // Detect tactical encirclement when surrounded across >= 4 directional wedges on low supply
    if (!uA.encircled && uA.supplyStock < 0.25) {
      let wedgeBits = 0;
      for (let b = 0; b < 6; b++) {
        if ((foeWedges & (1 << b)) !== 0) wedgeBits += 1;
      }
      if (wedgeBits >= 4) {
        uA.encircled = true;
      }
    }

    if (closestFoe) {
      uA.engagedWithId = closestFoe.id;
      closestFoe.engagedWithId = uA.id;
      const key = uA.id < closestFoe.id ? `${uA.id}|${closestFoe.id}` : `${closestFoe.id}|${uA.id}`;
      if (!engagedPairs.has(key)) {
        engagedPairs.set(key, uA.id < closestFoe.id ? [uA, closestFoe] : [closestFoe, uA]);
      }
    }
  }

  // 3a. Legacy / Map Strategic Asset Overrun (Tanks & Infantry crush unprotected SAM_ABM / OTH_RADAR / MISSILE_COMPLEX within 105 km!)
  if (warringStrategicUnits.length > 0 && warringGroundUnits.length > 0) {
    for (const stratUnit of warringStrategicUnits) {
      if (!state.units[stratUnit.id] || stratUnit.hp <= 0) continue;
      for (const gUnit of warringGroundUnits) {
        if (gUnit.hp <= 0 || gUnit.posture === "RETREAT") continue;
        if (fastTangentKm(gUnit.pos.lon, gUnit.pos.lat, stratUnit.pos.lon, stratUnit.pos.lat) > 125) {
          continue;
        }
        if (!canEngageAtPoint(state, gUnit.nationId, stratUnit.nationId, gUnit.pos, stratUnit.pos)) {
          continue;
        }
        const d = haversineKm(gUnit.pos, stratUnit.pos);
        if (d <= 105) {
          if (!gUnit.engagedWithId) gUnit.engagedWithId = stratUnit.id;
          stratUnit.engagedWithId = gUnit.id;
          const overrunDmg =
            (gUnit.type === "MECH_ARMOR" ? 36 : 26) *
            (0.45 + 0.55 * clamp(gUnit.org / Math.max(1, gUnit.maxOrg), 0, 1)) *
            dtScale;
          stratUnit.hp -= overrunDmg;
          stratUnit.org = Math.max(0, stratUnit.org - 28 * dtScale);
          if (stratUnit.hp <= 1.2) {
            state.impacts.push({
              id: nextImpactId(state),
              pos: { lon: stratUnit.pos.lon, lat: stratUnit.pos.lat },
              kind: "CONVENTIONAL_HIT",
              createdAtTick: state.tick,
              expiresAtTick: state.tick + 12,
              radiusKm: 75,
              label: "AIR DEF OVERRUN",
            });
            const attNat = state.nations[gUnit.nationId];
            pushNews(
              state,
              "CONFLICT",
              `${attNat?.name ?? gUnit.nationId} forces overrun and destroy ${stratUnit.name}!`,
              stratUnit.pos,
              gUnit.nationId,
            );
            markGridDirtyAt(state, stratUnit.pos);
            delete state.units[stratUnit.id];
            break;
          }
        }
      }
    }
  }

  const computeGroundPower = (
    u: UnitState,
    role: "ATTACK" | "DEFENSE",
    regMults: { droneMult: number; airMult: number },
  ): number => {
    const bp = UNIT_BLUEPRINTS[u.type];
    const nat = state.nations[u.nationId];
    const techBonuses = computeUnitTechBonuses(nat, u.type);
    let power =
      role === "ATTACK"
        ? bp.attack + techBonuses.atkBonus
        : bp.defense + techBonuses.defBonus;

    power *= 0.3 + 0.7 * clamp(u.supplyStock, 0, 1);
    power *=
      (0.45 + 0.55 * clamp(u.hp / Math.max(1, u.maxHp), 0, 1)) *
      (0.4 + 0.6 * clamp(u.org / Math.max(1, u.maxOrg), 0, 1));
    power *= 1 - 0.3 * clamp(nat?.resourceShortage.CHIP ?? 0, 0, 1);
    if (role === "ATTACK") {
      power *= 1 - 0.35 * clamp(nat?.resourceShortage.ENG ?? 0, 0, 1);
    }

    // Amphibious Landing Penalty: invading forces storming a defended coast fight severely weakened!
    if ((u.amphibiousLandingTicks ?? 0) > 0 || u.atSea) {
      const hasAmphibFleet = hasTech(nat, "LOGISTICS_T3");
      if (role === "ATTACK") {
        power *= hasAmphibFleet ? 0.88 : 0.55; // -45% Attack (cut by 75% to -12% w/ Amphibious Assault Fleet)
      } else {
        power *= hasAmphibFleet ? 0.91 : 0.65; // -35% Defense (cut by 75% to -9% w/ Amphibious Assault Fleet)
      }
    }

    const gpsSatCount = nat?.satellites?.GPS ?? 0;
    if (role === "ATTACK" && gpsSatCount > 0) {
      power *= 1 + gpsSatCount * 0.08;
    }

    if (role === "DEFENSE") {
      power *= 1.06 + clamp(u.entrenchment, 0, 0.5);
      if (u.posture === "HOLD" || u.posture === "FRONTLINE") {
        power *= 1.1;
      }
      // Urban city & fortified defense bonus (+22% defense per fortLevel within 70 km of friendly city)
      let bestUrbanMult = 1.0;
      let bestFortMult = 1.0;
      for (let ci = 0; ci < cityList.length; ci++) {
        const city = cityList[ci];
        if (Math.abs(u.pos.lat - city.pos.lat) > 0.8) continue;
        if (fastTangentKm(u.pos.lon, u.pos.lat, city.pos.lon, city.pos.lat) > 85) continue;
        if (!areAllied(state, u.nationId, city.controllerId)) continue;
        const dCity = haversineKm(u.pos, city.pos);
        if (dCity <= 55) {
          bestUrbanMult = 1.3;
        }
        const fort = clamp(city.fortLevel ?? 0, 0, 3);
        if (dCity <= 70 && fort > 0) {
          bestFortMult = Math.max(bestFortMult, 1 + 0.22 * fort);
        }
      }
      power *= bestUrbanMult * bestFortMult;
      if (hasTech(nat, "LOGISTICS_T2")) {
        power *= 1.14;
      }
    } else {
      if (u.posture === "ATTACK" || u.posture === "FRONTLINE") power *= 1.12;
      power *= getAttackShare(u);
    }

    if (u.posture === "RETREAT") {
      power *= 0.65;
    }

    if (hasTech(nat, "DRONES_T4")) {
      power *= 1.25;
    }

    // Automatic Regional Support Multipliers:
    // - Up to +30% (+40% w/ DRONES_T2) combat push/attack from regional DRONES (650 km)
    // - Up to +35% combat power from regional PLANES air superiority (1,200 km)
    if (role === "ATTACK") {
      power *= regMults.droneMult * regMults.airMult;
    } else {
      power *= (1 + (regMults.droneMult - 1) * 0.55) * regMults.airMult;
    }

    power *= 0.9 + 0.2 * (nat?.warSupport ?? 0.5);
    return Math.max(2, power);
  };

  const foeCounts = new Map<UnitId, number>();
  for (const pair of engagedPairs.values()) {
    for (const unit of pair) foeCounts.set(unit.id, (foeCounts.get(unit.id) ?? 0) + 1);
  }

  for (const [uA, uB] of engagedPairs.values()) {
    const natA = state.nations[uA.nationId];
    const natB = state.nations[uB.nationId];
    const battleMid = slerpGeo(uA.pos, uB.pos, 0.5);

    const regA = computeRegionalBattleMultipliers(
      state,
      uA.nationId,
      battleMid,
      anchorsIndex,
      nationsAtWar,
      supportUnitsPool,
    );
    const regB = computeRegionalBattleMultipliers(
      state,
      uB.nationId,
      battleMid,
      anchorsIndex,
      nationsAtWar,
      supportUnitsPool,
    );

    const atkA = computeGroundPower(uA, "ATTACK", regA) * getFireShare(foeCounts.get(uA.id) ?? 1);
    const defA = computeGroundPower(uA, "DEFENSE", regA);
    const atkB = computeGroundPower(uB, "ATTACK", regB) * getFireShare(foeCounts.get(uB.id) ?? 1);
    const defB = computeGroundPower(uB, "DEFENSE", regB);

    const rollA = 0.92 + 0.16 * nextRandom(state.rngState);
    const rollB = 0.92 + 0.16 * nextRandom(state.rngState);

    const ratioAB = (atkA * rollA) / defB;
    const ratioBA = (atkB * rollB) / defA;

    const apsA = hasTech(natA, "LOGISTICS_T2") ? 0.78 : 1.0;
    const apsB = hasTech(natB, "LOGISTICS_T2") ? 0.78 : 1.0;

    // Firm frontline attrition so lines hold solidly until broken by concentration, encirclement, or regional air/drone superiority
    const exposedA = getExposure(uA, uB);
    const exposedB = getExposure(uB, uA);
    uB.org = Math.max(0, uB.org - clamp(ORG_LOSS_PER_TICK * ratioAB * dtScale, 0.3, 6) * exposedB);
    uB.hp = Math.max(0.5, uB.hp - clamp(HP_LOSS_PER_TICK * ratioAB * apsB * dtScale, 0.12, 3) * exposedB);
    uA.org = Math.max(0, uA.org - clamp(ORG_LOSS_PER_TICK * ratioBA * dtScale, 0.3, 6) * exposedA);
    uA.hp = Math.max(0.5, uA.hp - clamp(HP_LOSS_PER_TICK * ratioBA * apsA * dtScale, 0.12, 3) * exposedA);

    uA.supplyStock = Math.max(0, uA.supplyStock - 0.015 * dtScale);
    uB.supplyStock = Math.max(0, uB.supplyStock - 0.015 * dtScale);

    if (natA) natA.warExhaustion = clamp(natA.warExhaustion + EXHAUSTION_PER_FIGHT * ratioBA * dtScale, 0, 100);
    if (natB) natB.warExhaustion = clamp(natB.warExhaustion + EXHAUSTION_PER_FIGHT * ratioAB * dtScale, 0, 100);

    // Smooth pushback along bearing from attacker to losing defender
    const netMomentum = ratioAB - ratioBA;
    const winner = netMomentum > 0 ? uA : uB;
    const loser = netMomentum > 0 ? uB : uA;
    if (Math.abs(netMomentum) > 0.15 + TRENCH_HOLD * getTrenchLevel(loser)) {
      const winnerReg = netMomentum > 0 ? regA : regB;
      const pushMag = clamp(Math.abs(netMomentum), 0.15, 1.75);
      let pushKm =
        (1.2 + 2.7 * pushMag) * dtScale * (0.85 + 0.15 * winnerReg.droneMult) * getExposure(loser, winner);
      if (hasTech(state.nations[winner.nationId], "DRONES_T4")) {
        pushKm *= 1.25;
      }

      const brng = bearingRad(winner.pos, loser.pos);
      const rawLoserPos = destinationGeo(loser.pos, brng, pushKm);
      let validLoserPos: GeoPoint | undefined;
      if (
        isPointOnLand(rawLoserPos) &&
        canLandUnitEnterPoint(state, loser.nationId, rawLoserPos)
      ) {
        validLoserPos = rawLoserPos;
      } else {
        const snapped = snapToNearestPermittedLand(state, loser.nationId, rawLoserPos, 1);
        if (
          snapped &&
          isPointOnLand(snapped.point) &&
          canLandUnitEnterPoint(state, loser.nationId, snapped.point) &&
          haversineKm(winner.pos, snapped.point) > haversineKm(winner.pos, loser.pos) &&
          haversineKm(loser.pos, snapped.point) <= pushKm * 2.5
        ) {
          validLoserPos = snapped.point;
        }
      }

      if (validLoserPos) {
        loser.pos = validLoserPos;
        loser.entrenchment = Math.max(0, loser.entrenchment - TRENCH_LOSS_PER_PUSH * pushMag * dtScale);
        markGridDirtyAt(state, loser.pos);

        if (winner.posture === "ATTACK" || winner.posture === "FRONTLINE") {
          const nextWinnerPos = destinationGeo(winner.pos, brng, pushKm * 0.62);
          if (
            isPointOnLand(nextWinnerPos) &&
            canLandUnitEnterPoint(state, winner.nationId, nextWinnerPos)
          ) {
            winner.pos = nextWinnerPos;
            markGridDirtyAt(state, winner.pos);
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3b. Naval Ship-vs-Ship Combat (Opposing CARRIER_GROUP fleets within 380 km)
  // -------------------------------------------------------------------------
  if (warringShipUnits.length >= 2) {
    const navalPairs = new Map<string, [UnitState, UnitState]>();
    for (let i = 0; i < warringShipUnits.length; i++) {
      const sA = warringShipUnits[i];
      if (sA.hp <= 0) continue;
      let closestShip: UnitState | undefined;
      let closestDist = NAVAL_ENGAGE_KM;
      for (let j = 0; j < warringShipUnits.length; j++) {
        if (i === j) continue;
        const sB = warringShipUnits[j];
        if (sB.hp <= 0) continue;
        if (fastTangentKm(sA.pos.lon, sA.pos.lat, sB.pos.lon, sB.pos.lat) > NAVAL_ENGAGE_KM * 1.25) {
          continue;
        }
        if (!canEngageAtPoint(state, sA.nationId, sB.nationId, sA.pos, sB.pos)) continue;
        const d = haversineKm(sA.pos, sB.pos);
        if (d <= closestDist) {
          closestDist = d;
          closestShip = sB;
        }
      }
      if (closestShip) {
        sA.engagedWithId = closestShip.id;
        closestShip.engagedWithId = sA.id;
        const key = sA.id < closestShip.id ? `${sA.id}|${closestShip.id}` : `${closestShip.id}|${sA.id}`;
        if (!navalPairs.has(key)) {
          navalPairs.set(key, sA.id < closestShip.id ? [sA, closestShip] : [closestShip, sA]);
        }
      }
    }

    for (const [sA, sB] of navalPairs.values()) {
      const natA = state.nations[sA.nationId];
      const natB = state.nations[sB.nationId];
      const seaMid = slerpGeo(sA.pos, sB.pos, 0.5);
      const regA = computeRegionalBattleMultipliers(
        state,
        sA.nationId,
        seaMid,
        anchorsIndex,
        nationsAtWar,
        supportUnitsPool,
      );
      const regB = computeRegionalBattleMultipliers(
        state,
        sB.nationId,
        seaMid,
        anchorsIndex,
        nationsAtWar,
        supportUnitsPool,
      );

      const bpShip = UNIT_BLUEPRINTS.CARRIER_GROUP;
      const shipTechA = computeUnitTechBonuses(natA, "CARRIER_GROUP");
      const shipTechB = computeUnitTechBonuses(natB, "CARRIER_GROUP");
      const engPenaltyA = 1 - 0.35 * clamp(natA?.resourceShortage.ENG ?? 0, 0, 1);
      const engPenaltyB = 1 - 0.35 * clamp(natB?.resourceShortage.ENG ?? 0, 0, 1);
      const gpsMultA = 1 + (natA?.satellites?.GPS ?? 0) * 0.08;
      const gpsMultB = 1 + (natB?.satellites?.GPS ?? 0) * 0.08;
      const powA =
        (bpShip.attack + shipTechA.atkBonus) *
        engPenaltyA *
        gpsMultA *
        (0.4 + 0.6 * clamp(sA.supplyStock, 0, 1)) *
        (0.45 + 0.55 * clamp(sA.hp / Math.max(1, sA.maxHp), 0, 1)) *
        (0.4 + 0.6 * clamp(sA.org / Math.max(1, sA.maxOrg), 0, 1)) *
        regA.airMult;
      const defA =
        (bpShip.defense + shipTechA.defBonus) *
        (0.45 + 0.55 * clamp(sA.hp / Math.max(1, sA.maxHp), 0, 1)) *
        (0.45 + 0.55 * clamp(sA.org / Math.max(1, sA.maxOrg), 0, 1));

      const powB =
        (bpShip.attack + shipTechB.atkBonus) *
        engPenaltyB *
        gpsMultB *
        (0.4 + 0.6 * clamp(sB.supplyStock, 0, 1)) *
        (0.45 + 0.55 * clamp(sB.hp / Math.max(1, sB.maxHp), 0, 1)) *
        (0.4 + 0.6 * clamp(sB.org / Math.max(1, sB.maxOrg), 0, 1)) *
        regB.airMult;
      const defB =
        (bpShip.defense + shipTechB.defBonus) *
        (0.45 + 0.55 * clamp(sB.hp / Math.max(1, sB.maxHp), 0, 1)) *
        (0.45 + 0.55 * clamp(sB.org / Math.max(1, sB.maxOrg), 0, 1));

      const rollA = 0.9 + 0.2 * nextRandom(state.rngState);
      const rollB = 0.9 + 0.2 * nextRandom(state.rngState);
      const ratioAB = (powA * rollA) / Math.max(5, defB);
      const ratioBA = (powB * rollB) / Math.max(5, defA);

      sB.hp -= clamp(11.5 * ratioAB * dtScale, 2.5, 32);
      sB.org = Math.max(0, sB.org - clamp(6.8 * ratioAB * dtScale, 1.5, 18));
      sA.hp -= clamp(11.5 * ratioBA * dtScale, 2.5, 32);
      sA.org = Math.max(0, sA.org - clamp(6.8 * ratioBA * dtScale, 1.5, 18));

      sA.supplyStock = Math.max(0, sA.supplyStock - 0.02 * dtScale);
      sB.supplyStock = Math.max(0, sB.supplyStock - 0.02 * dtScale);
      if (natA) natA.warExhaustion = clamp(natA.warExhaustion + 0.08 * ratioBA * dtScale, 0, 100);
      if (natB) natB.warExhaustion = clamp(natB.warExhaustion + 0.08 * ratioAB * dtScale, 0, 100);

      // Exchange visual CRUISE anti-ship missile arcs across the water
      if (state.tick % 2 === 0) {
        for (const [shooter, targetShip] of [
          [sA, sB],
          [sB, sA],
        ] as const) {
          if (shooter.hp <= 0) continue;
          const ashmId = nextStrikeId(state);
          state.strikes[ashmId] = {
            id: ashmId,
            actorId: shooter.nationId,
            targetNationId: targetShip.nationId,
            launcherId: `reg_ashm_${shooter.id}`,
            origin: { ...shooter.pos },
            target: { ...targetShip.pos },
            currentPos: { ...shooter.pos },
            profile: "CRUISE",
            warhead: "CONVENTIONAL",
            speedKmh: 1650,
            apogeeKm: 8,
            progress: 0,
            launchDelayTicks: 0,
            evasion: 0.12,
          };
        }
      }
    }
  }

  // Post-combat morale shatter / naval sinkings / pocket surrender / retreat / out-of-combat recovery
  const pocketShatterCountByNation = new Map<NationId, { count: number; pos: GeoPoint; sampleName: string }>();

  for (const unit of Object.values(state.units)) {
    const bp = UNIT_BLUEPRINTS[unit.type];
    const nat = state.nations[unit.nationId];

    if (unit.hp <= 1.2) {
      if (unit.type === "CARRIER_GROUP") {
        if (nat) nat.warExhaustion = clamp(nat.warExhaustion + 2.4, 0, 100);
        state.impacts.push({
          id: nextImpactId(state),
          pos: { lon: unit.pos.lon, lat: unit.pos.lat },
          kind: "CONVENTIONAL_HIT",
          createdAtTick: state.tick,
          expiresAtTick: state.tick + 16,
          radiusKm: 95,
          label: `${unit.name.toUpperCase()} SUNK`,
        });
        const killerUnit = unit.engagedWithId ? state.units[unit.engagedWithId] : undefined;
        const killerName = killerUnit
          ? (state.nations[killerUnit.nationId]?.name ?? killerUnit.nationId)
          : "Enemy";
        pushNews(
          state,
          "CONFLICT",
          `${killerName} anti-ship salvo sinks ${unit.name} at sea!`,
          unit.pos,
          killerUnit?.nationId ?? unit.nationId,
        );
        delete state.units[unit.id];
        continue;
      }
      if (nat) nat.warExhaustion = clamp(nat.warExhaustion + 0.9, 0, 100);
      markGridDirtyAt(state, unit.pos);
      delete state.units[unit.id];
      continue;
    }

    if (unit.isExhausted && unit.org >= RESTED_ORG) delete unit.isExhausted;

    if (bp.domain === "GROUND" && unit.org < EXHAUSTED_ORG) {
      if (unit.encircled) {
        // Encircled pocket surrender / shatter
        const prev = pocketShatterCountByNation.get(unit.nationId);
        pocketShatterCountByNation.set(unit.nationId, {
          count: (prev?.count ?? 0) + 1,
          pos: unit.pos,
          sampleName: prev?.sampleName ?? unit.name,
        });
        if (nat) {
          nat.warExhaustion = clamp(nat.warExhaustion + 1.4, 0, 100);
          nat.warSupport = clamp(nat.warSupport - 0.02, 0.05, 1.0);
        }
        markGridDirtyAt(state, unit.pos);
        delete state.units[unit.id];
        continue;
      }

      if (!unit.isExhausted) {
        unit.isExhausted = true;
        // Someone already ordered it out: leave that order alone
        const isLeaving = unit.posture === "MOVE" && unit.waypoints.length > 0;
        if (!isLeaving) {
          unit.targetCityId = undefined;
          unit.targetUnitId = undefined;
          unit.waypoints = findFallbackPath(state, unit);
          unit.posture = unit.waypoints.length > 0 ? "RETREAT" : "HOLD";
        }
      }
      continue;
    }
  }

  for (const [shatteredNationId, info] of pocketShatterCountByNation.entries()) {
    const nat = state.nations[shatteredNationId];
    if (info.count >= 2 || nat?.isMajor || shatteredNationId === state.playerNationId) {
      const label =
        info.count > 1
          ? `${info.count} encircled ${nat?.name ?? shatteredNationId} brigades shatter and surrender in pocket!`
          : `Encircled ${nat?.name ?? shatteredNationId} unit (${info.sampleName}) surrenders after pocket collapse!`;
      pushNews(state, "CONFLICT", label, info.pos, shatteredNationId);
    }
  }

  yield;

  // -------------------------------------------------------------------------
  // 4. 6-Wedge Multi-Axis Urban City Sieges & Capitulation
  // -------------------------------------------------------------------------
  const remainingWarringGround = Object.values(state.units).filter(
    (u) => nationsAtWar.has(u.nationId) && UNIT_BLUEPRINTS[u.type].domain === "GROUND",
  );
  const capitulationCandidates = new Set<NationId>();

  for (let ci = 0; ci < cityList.length; ci++) {
    const city = cityList[ci];
    if (city.nuclearFalloutTicks > 0) {
      city.nuclearFalloutTicks = Math.max(0, city.nuclearFalloutTicks - 1);
    }

    if (!nationsAtWar.has(city.controllerId)) {
      if (city.siegeProgress > 0 || city.siegeWedgesMask !== 0) {
        city.siegeWedgesMask = 0;
        city.siegeAttackerId = undefined;
        city.siegeProgress = Math.max(0, city.siegeProgress - 0.08 * dtScale);
      }
      continue;
    }

    let mask = 0;
    let defenderPresent = false;
    const strengthByAttacker = new Map<NationId, number>();

    for (let ui = 0; ui < remainingWarringGround.length; ui++) {
      const u = remainingWarringGround[ui];
      const approx = fastTangentKm(city.pos.lon, city.pos.lat, u.pos.lon, u.pos.lat);
      if (approx > 130) continue;
      const d = haversineKm(city.pos, u.pos);

      if (d <= 75 && areAllied(state, u.nationId, city.controllerId)) {
        if (u.posture !== "RETREAT" && u.org >= 14) {
          defenderPresent = true;
        }
      } else if (
        d <= 110 &&
        canEngageAtPoint(state, u.nationId, city.controllerId, u.pos, city.pos)
      ) {
        if (u.posture !== "RETREAT" && u.org >= 14) {
          const brng = bearingRad(city.pos, u.pos);
          const wedge = ((Math.floor(((brng + Math.PI) / (2 * Math.PI)) * 6) % 6) + 6) % 6;
          mask |= 1 << wedge;
          const weight =
            UNIT_BLUEPRINTS[u.type].frontlineWeight * (0.4 + 0.6 * (u.hp / Math.max(1, u.maxHp)));
          strengthByAttacker.set(u.nationId, (strengthByAttacker.get(u.nationId) ?? 0) + weight);
        }
      }
    }

    if (strengthByAttacker.size === 0) {
      city.siegeWedgesMask = 0;
      city.siegeAttackerId = undefined;
      if (city.siegeProgress > 0) {
        city.siegeProgress = Math.max(0, city.siegeProgress - 0.08 * dtScale);
      }
      continue;
    }

    let leadAttackerId: NationId | undefined;
    let bestStrength = -1;
    let totalStrength = 0;
    for (const [attId, str] of strengthByAttacker.entries()) {
      totalStrength += str;
      if (str > bestStrength) {
        bestStrength = str;
        leadAttackerId = attId;
      }
    }

    city.siegeWedgesMask = mask;
    city.siegeAttackerId = leadAttackerId;

    let wedgeCount = 0;
    for (let b = 0; b < 6; b++) {
      if ((mask & (1 << b)) !== 0) wedgeCount += 1;
    }
    if (wedgeCount >= 5) {
      city.encircled = true;
    }

    // Continuous Ground-Overrun Attrition on Defender's Regional AIR_DEFENSE when Tanks/Infantry park within 115 km of city!
    const defenderNat = state.nations[city.controllerId];
    if (defenderNat && leadAttackerId) {
      const defReg = ensureNationRegional(defenderNat);
      if (defReg.AIR_DEFENSE > 0) {
        const prevProg =
          typeof defenderNat.flags.air_def_overrun_prog?.value === "number"
            ? (defenderNat.flags.air_def_overrun_prog.value as number)
            : 0;
        const overrunRate = (defenderPresent ? 0.14 : 0.34) * clamp(totalStrength, 0.5, 2.5) * dtScale;
        let nextProg = prevProg + overrunRate;
        if (nextProg >= 1.0) {
          nextProg -= 1.0;
          defReg.AIR_DEFENSE = Math.max(0, defReg.AIR_DEFENSE - 1);
          state.impacts.push({
            id: nextImpactId(state),
            pos: { lon: city.pos.lon, lat: city.pos.lat },
            kind: "CONVENTIONAL_HIT",
            createdAtTick: state.tick,
            expiresAtTick: state.tick + 10,
            radiusKm: 72,
            label: "AIR DEF OVERRUN",
          });
          if (defenderNat.isMajor || city.controllerId === state.playerNationId || leadAttackerId === state.playerNationId) {
            const attName = state.nations[leadAttackerId]?.name ?? leadAttackerId;
            pushNews(
              state,
              "CONFLICT",
              `${attName} ground forces overrun ${defenderNat.name} air-defense batteries near ${city.name}!`,
              city.pos,
              leadAttackerId,
            );
          }
        }
        defenderNat.flags.air_def_overrun_prog = { value: nextProg, setOnDay: state.day };
      }
    }

    if (!defenderPresent && leadAttackerId) {
      const wedgeSpeedBonus = 1 + 0.12 * Math.max(0, wedgeCount - 1);
      const capitalResist = city.isCapital ? 0.62 : 1.0;
      const forceScale = clamp(0.7 + 0.28 * totalStrength, 0.7, 1.9);
      const siegeReg = computeRegionalBattleMultipliers(
        state,
        leadAttackerId,
        city.pos,
        anchorsIndex,
        nationsAtWar,
        supportUnitsPool,
      );
      const regionalSiegeMult = clamp(
        (siegeReg.droneMult * siegeReg.airMult) / siegeReg.enemyAirShield,
        0.78,
        1.75,
      );
      const fortSiegeScale = 1 / (1 + 0.35 * clamp(city.fortLevel ?? 0, 0, 3));
      city.siegeProgress +=
        0.018 *
        dtScale *
        forceScale *
        wedgeSpeedBonus *
        capitalResist *
        regionalSiegeMult *
        fortSiegeScale;

      if (city.siegeProgress >= 1.0) {
        const prevControllerId = city.controllerId;
        let prevHeldCitiesCount = 1;
        for (let k = 0; k < cityList.length; k++) {
          if (cityList[k].controllerId === prevControllerId) prevHeldCitiesCount += 1;
        }
        // Taking back an ally's city frees it; it does not change flag
        const homeNation = state.nations[city.countryId];
        const isLiberation =
          prevControllerId !== city.countryId &&
          Boolean(homeNation?.alive) &&
          (leadAttackerId === city.countryId || areAllied(state, leadAttackerId, city.countryId));
        city.controllerId = isLiberation ? city.countryId : leadAttackerId;
        city.siegeProgress = 0;
        city.siegeWedgesMask = 0;
        city.siegeAttackerId = undefined;
        city.nodeHealth = 0.4;

        const impact: ImpactMarker = {
          id: nextImpactId(state),
          pos: { lon: city.pos.lon, lat: city.pos.lat },
          kind: "CITY_CAPTURE",
          createdAtTick: state.tick,
          expiresAtTick: state.tick + 24,
          radiusKm: city.isCapital ? 155 : 100,
          label: `${city.name.toUpperCase()} ${isLiberation ? "LIBERATED" : "CAPTURED"}`,
        };
        state.impacts.push(impact);
        markGridDirtyAt(state, city.pos);

        // Overrun & destroy proportional share of defender's regional AIR_DEFENSE, SRBM, PLANES & DRONES based at captured city
        const prevControllerNat = state.nations[prevControllerId];
        if (prevControllerNat) {
          const defReg = ensureNationRegional(prevControllerNat);
          const cityShare = clamp((city.isCapital ? 2.2 : 1.0) / Math.max(1, prevHeldCitiesCount - 1), 0.16, 1.0);
          const lostAirDef =
            defReg.AIR_DEFENSE > 0
              ? Math.min(defReg.AIR_DEFENSE, Math.max(1, Math.round(defReg.AIR_DEFENSE * cityShare)))
              : 0;
          const lostSrbm =
            defReg.SRBM > 0 ? Math.min(defReg.SRBM, Math.round(defReg.SRBM * cityShare * 0.85)) : 0;
          const lostPlanes =
            defReg.PLANES > 0 ? Math.min(defReg.PLANES, Math.round(defReg.PLANES * cityShare * 0.65)) : 0;
          const lostDrones =
            defReg.DRONES > 0 ? Math.min(defReg.DRONES, Math.round(defReg.DRONES * cityShare * 0.75)) : 0;

          defReg.AIR_DEFENSE = Math.max(0, defReg.AIR_DEFENSE - lostAirDef);
          defReg.SRBM = Math.max(0, defReg.SRBM - lostSrbm);
          defReg.PLANES = Math.max(0, defReg.PLANES - lostPlanes);
          defReg.DRONES = Math.max(0, defReg.DRONES - lostDrones);

          if (lostAirDef + lostSrbm + lostPlanes > 0) {
            state.impacts.push({
              id: nextImpactId(state),
              pos: destinationGeo(city.pos, 0.7, 14),
              kind: "CONVENTIONAL_HIT",
              createdAtTick: state.tick,
              expiresAtTick: state.tick + 14,
              radiusKm: 75,
              label: "AIR DEF OVERRUN",
            });
          }
        }

        const attackerNation = state.nations[leadAttackerId];
        if (!isLiberation) ensureOccupationRecord(state, leadAttackerId, city.countryId);

        const victimNation = isLiberation
          ? state.nations[prevControllerId]
          : (state.nations[city.countryId] ?? state.nations[prevControllerId]);
        if (victimNation) {
          const drop = city.isCapital ? 0.16 : clamp(0.03 + city.vp * 0.004, 0.03, 0.09);
          victimNation.warSupport = clamp(victimNation.warSupport - drop, 0.05, 1.0);
          victimNation.stability = clamp(victimNation.stability - (city.isCapital ? 14 : 4), 0, 100);
        }

        const attName = attackerNation?.name ?? leadAttackerId;
        const vicName = state.nations[prevControllerId]?.name ?? prevControllerId;
        const headline = isLiberation
          ? `${attName} forces liberate ${city.name} from ${vicName}.`
          : city.isCapital
            ? `${attName} forces capture ${city.name}, capital of ${vicName}!`
            : `${attName} vanguard seizes ${city.name} after ${wedgeCount}-axis urban siege.`;
        pushNews(state, "CONFLICT", headline, city.pos, leadAttackerId);

        if (
          areAtFullWar(state, leadAttackerId, prevControllerId) ||
          areAtFullWar(state, leadAttackerId, city.countryId)
        ) {
          capitulationCandidates.add(city.countryId);
          capitulationCandidates.add(prevControllerId);
        }
      }
    }
  }

  if (state.tick % 4 === 0) {
    for (const nat of Object.values(state.nations)) {
      if (!nat.alive) continue;
      for (const rel of Object.values(nat.relations)) {
        if (rel.stance === "DECLARED_WAR") {
          capitulationCandidates.add(nat.id);
          break;
        }
      }
    }
  }
  if (capitulationCandidates.size > 0) {
    yield;
    evaluateCapitulations(state, capitulationCandidates);
  }

  yield;

  // -------------------------------------------------------------------------
  // 4b. 100% Automatic Ranged Firing by Physical Map Units (SRBM, Drones, Jets, Ships & Subs!)
  // -------------------------------------------------------------------------
  if (nationsAtWar.size > 0) {
    const liveUnitsNow = Object.values(state.units);
    const inFlightByLauncher = new Map<string, number>();
    const inFlightAutoByActor = new Map<NationId, number>();
    for (const stk of Object.values(state.strikes)) {
      inFlightByLauncher.set(stk.launcherId, (inFlightByLauncher.get(stk.launcherId) ?? 0) + 1);
      if (stk.profile !== "INTERCEPTOR") {
        inFlightAutoByActor.set(stk.actorId, (inFlightAutoByActor.get(stk.actorId) ?? 0) + 1);
      }
    }

    // Cache detected enemy units per warring/hostile nation for fast O(1) lookup across all launchers
    const detectedEnemiesByObserver = new Map<NationId, UnitState[]>();
    const getDetectedWarEnemies = (observerId: NationId): UnitState[] => {
      let cached = detectedEnemiesByObserver.get(observerId);
      if (!cached) {
        cached = withStableBorders(state, () => listDetectedEnemies(observerId));
        detectedEnemiesByObserver.set(observerId, cached);
      }
      return cached;
    };
    const listDetectedEnemies = (observerId: NationId): UnitState[] => {
      const detected: UnitState[] = [];
      const isDetected = createDetector(state, observerId);
      const conflicts = new Map<NationId, "WAR" | "HOSTILITIES" | "NONE">();
      for (let i = 0; i < liveUnitsNow.length; i++) {
        const eu = liveUnitsNow[i];
        if (eu.hp <= 0) continue;
        let conflict = conflicts.get(eu.nationId);
        if (!conflict) {
          conflict = areAtFullWar(state, observerId, eu.nationId)
            ? "WAR"
            : areHostileOrAtWar(state, observerId, eu.nationId)
              ? "HOSTILITIES"
              : "NONE";
          conflicts.set(eu.nationId, conflict);
        }
        if (conflict === "NONE") continue;
        if (conflict === "HOSTILITIES" && !isInConflictZoneAoE(state, observerId, eu.nationId, eu.pos)) continue;
        if (isDetected(eu)) detected.push(eu);
      }
      return detected;
    };

    const sortedLaunchers = liveUnitsNow
      .filter(
        (u) =>
          u.hp > 0 &&
          u.magazine > 0 &&
          !u.emcon &&
          nationsAtWar.has(u.nationId) &&
          (u.type === "MISSILE_COMPLEX" ||
            u.type === "DRONE_SWARM" ||
            u.type === "STRIKE_WING" ||
            u.type === "CARRIER_GROUP" ||
            u.type === "MISSILE_SUB"),
      )
      .sort((a, b) => a.id.localeCompare(b.id));

    for (let li = 0; li < sortedLaunchers.length; li++) {
      const shooter = sortedLaunchers[li];
      const actor = state.nations[shooter.nationId];
      if (!actor || !actor.alive) continue;
      if (isUnitBlackedOut(state, shooter)) continue;
      if ((inFlightByLauncher.get(shooter.id) ?? 0) >= 2) continue;
      if ((inFlightAutoByActor.get(shooter.nationId) ?? 0) >= 14) continue;

      if (!detectedEnemiesByObserver.has(shooter.nationId)) yield;
      const detectedFoes = getDetectedWarEnemies(shooter.nationId);

      // 1) MISSILE_COMPLEX (SRBM Launcher, stationary waypoints.length === 0, range 1,350 km)
      if (shooter.type === "MISSILE_COMPLEX") {
        if (shooter.waypoints.length > 0) continue;
        if (actor.regional && actor.regional.srbmAutoFire === false) continue;
        if ((state.tick + li) % 2 !== 0) continue;

        const maxRangeKm = UNIT_BLUEPRINTS.MISSILE_COMPLEX.strikeRangeKm; // 1,350 km
        let bestPos: GeoPoint | undefined;
        let bestEnemyId: NationId | undefined;
        let bestScore = -Infinity;

        for (let fi = 0; fi < detectedFoes.length; fi++) {
          const foe = detectedFoes[fi];
          if (fastTangentKm(shooter.pos.lon, shooter.pos.lat, foe.pos.lon, foe.pos.lat) > maxRangeKm * 1.2) {
            continue;
          }
          if (!canEngageAtPoint(state, shooter.nationId, foe.nationId, shooter.pos, foe.pos)) {
            continue;
          }
          const d = haversineKm(shooter.pos, foe.pos);
          if (d > maxRangeKm) continue;

          // Priority: 1) OTH_RADAR / SAM_ABM / MISSILE_COMPLEX (SEAD!), 2) Frontline Armor/Infantry clusters
          let prioScore = 0;
          if (foe.type === "OTH_RADAR") prioScore = 520;
          else if (foe.type === "SAM_ABM") prioScore = 470;
          else if (foe.type === "MISSILE_COMPLEX") prioScore = 440;
          else if (foe.type === "STRIKE_WING") prioScore = 360;
          else if (foe.type === "MECH_ARMOR" || foe.type === "SPEC_OPS") {
            let cluster = 0;
            for (let cj = 0; cj < detectedFoes.length; cj++) {
              if (fi !== cj && fastTangentKm(foe.pos.lon, foe.pos.lat, detectedFoes[cj].pos.lon, detectedFoes[cj].pos.lat) <= 130) {
                cluster += 1;
              }
            }
            prioScore = 270 + cluster * 65 + (foe.engagedWithId ? 55 : 0);
          } else if (foe.type === "CARRIER_GROUP") {
            prioScore = 310;
          } else {
            continue;
          }

          const score = prioScore - d * 0.08;
          if (score > bestScore) {
            bestScore = score;
            bestPos = foe.pos;
            bestEnemyId = foe.nationId;
          }
        }

        // Priority 3: Enemy supply CityState within 1,350 km
        const maxSrbmLatDeg = maxRangeKm / 108;
        for (let ci = 0; ci < cityList.length; ci++) {
          const ec = cityList[ci];
          if (Math.abs(shooter.pos.lat - ec.pos.lat) > maxSrbmLatDeg) continue;
          if (!areHostileOrAtWar(state, shooter.nationId, ec.controllerId)) continue;
          if (fastTangentKm(shooter.pos.lon, shooter.pos.lat, ec.pos.lon, ec.pos.lat) > maxRangeKm * 1.2) {
            continue;
          }
          if (!canEngageAtPoint(state, shooter.nationId, ec.controllerId, shooter.pos, ec.pos)) {
            continue;
          }
          const d = haversineKm(shooter.pos, ec.pos);
          if (d > maxRangeKm) continue;
          const score = 195 + (1 - ec.supplyDamage) * 95 + ec.vp * 7 - d * 0.08;
          if (score > bestScore) {
            bestScore = score;
            bestPos = ec.pos;
            bestEnemyId = ec.controllerId;
          }
        }

        if (bestPos && bestEnemyId) {
          shooter.magazine -= 1;
          shooter.revealUntilTick = Math.max(shooter.revealUntilTick, state.tick + 6);
          const profile = hasTech(actor, "HYPERSONICS_T2") ? "HYPERSONIC" : "BALLISTIC";
          const speedKmh = profile === "HYPERSONIC" ? 8800 : 4200;
          const sid = nextStrikeId(state);
          state.strikes[sid] = {
            id: sid,
            actorId: shooter.nationId,
            targetNationId: bestEnemyId,
            launcherId: shooter.id,
            origin: { ...shooter.pos },
            target: { ...bestPos },
            currentPos: { ...shooter.pos },
            profile,
            warhead: "CONVENTIONAL",
            speedKmh,
            apogeeKm: 240,
            progress: 0,
            launchDelayTicks: 0,
            evasion: profile === "HYPERSONIC" ? 0.14 : 0.08,
          };
          inFlightAutoByActor.set(
            shooter.nationId,
            (inFlightAutoByActor.get(shooter.nationId) ?? 0) + 1,
          );
        }
        continue;
      }

      // 2) DRONE_SWARM (Drone Unit, range 650 km): fast loitering CRUISE strike on nearest detected ground/SAM/Radar
      if (shooter.type === "DRONE_SWARM") {
        const maxRangeKm = 650;
        let bestFoe: UnitState | undefined;
        let bestScore = -Infinity;

        for (let fi = 0; fi < detectedFoes.length; fi++) {
          const foe = detectedFoes[fi];
          if (
            foe.type !== "MECH_ARMOR" &&
            foe.type !== "SPEC_OPS" &&
            foe.type !== "SAM_ABM" &&
            foe.type !== "OTH_RADAR" &&
            foe.type !== "MISSILE_COMPLEX"
          ) {
            continue;
          }
          if (fastTangentKm(shooter.pos.lon, shooter.pos.lat, foe.pos.lon, foe.pos.lat) > maxRangeKm * 1.2) {
            continue;
          }
          if (!canEngageAtPoint(state, shooter.nationId, foe.nationId, shooter.pos, foe.pos)) {
            continue;
          }
          const d = haversineKm(shooter.pos, foe.pos);
          if (d > maxRangeKm) continue;
          const typeBonus =
            foe.type === "OTH_RADAR" || foe.type === "SAM_ABM"
              ? 140
              : foe.engagedWithId
                ? 110
                : 40;
          const score = typeBonus + (maxRangeKm - d);
          if (score > bestScore) {
            bestScore = score;
            bestFoe = foe;
          }
        }

        if (bestFoe) {
          shooter.magazine -= 1;
          const sid = nextStrikeId(state);
          state.strikes[sid] = {
            id: sid,
            actorId: shooter.nationId,
            targetNationId: bestFoe.nationId,
            launcherId: shooter.id,
            origin: { ...shooter.pos },
            target: { ...bestFoe.pos },
            currentPos: { ...shooter.pos },
            profile: "CRUISE",
            warhead: "CONVENTIONAL",
            speedKmh: 1550,
            apogeeKm: 18,
            progress: 0,
            launchDelayTicks: 0,
            evasion: hasTech(actor, "DRONES_T2") ? 0.16 : 0.08,
          };
          inFlightAutoByActor.set(
            shooter.nationId,
            (inFlightAutoByActor.get(shooter.nationId) ?? 0) + 1,
          );
        }
        continue;
      }

      // 3) STRIKE_WING (Jet / Plane Wing, range 1,150 km, +350 km w/ DRONES_T3)
      if (shooter.type === "STRIKE_WING") {
        // If explicitly placed in dedicated CAP posture, reserve 1 missile for air interception
        if (shooter.airStance === "CAP" && shooter.magazine <= 1) continue;
        if ((state.tick + li) % 2 !== 0) continue;

        const maxRangeKm = 1150 + (hasTech(actor, "DRONES_T3") ? 350 : 0);
        let bestPos: GeoPoint | undefined;
        let bestEnemyId: NationId | undefined;
        let bestScore = -Infinity;

        for (let fi = 0; fi < detectedFoes.length; fi++) {
          const foe = detectedFoes[fi];
          if (fastTangentKm(shooter.pos.lon, shooter.pos.lat, foe.pos.lon, foe.pos.lat) > maxRangeKm * 1.2) {
            continue;
          }
          if (!canEngageAtPoint(state, shooter.nationId, foe.nationId, shooter.pos, foe.pos)) {
            continue;
          }
          const d = haversineKm(shooter.pos, foe.pos);
          if (d > maxRangeKm) continue;
          const prio =
            foe.type === "OTH_RADAR"
              ? 420
              : foe.type === "SAM_ABM"
                ? 390
                : foe.type === "MISSILE_COMPLEX"
                  ? 370
                  : foe.type === "CARRIER_GROUP"
                    ? 350
                    : foe.engagedWithId
                      ? 300
                      : 210;
          const score = prio - d * 0.1;
          if (score > bestScore) {
            bestScore = score;
            bestPos = foe.pos;
            bestEnemyId = foe.nationId;
          }
        }

        const maxWingLatDeg = maxRangeKm / 108;
        for (let ci = 0; ci < cityList.length; ci++) {
          const ec = cityList[ci];
          if (Math.abs(shooter.pos.lat - ec.pos.lat) > maxWingLatDeg) continue;
          if (!areHostileOrAtWar(state, shooter.nationId, ec.controllerId)) continue;
          if (ec.siegeProgress <= 0 && ec.supplyDamage >= 0.65) continue;
          if (fastTangentKm(shooter.pos.lon, shooter.pos.lat, ec.pos.lon, ec.pos.lat) > maxRangeKm * 1.2) {
            continue;
          }
          if (!canEngageAtPoint(state, shooter.nationId, ec.controllerId, shooter.pos, ec.pos)) {
            continue;
          }
          const d = haversineKm(shooter.pos, ec.pos);
          if (d > maxRangeKm) continue;
          const score = (ec.siegeProgress > 0 ? 310 : 140) + ec.vp * 6 - d * 0.1;
          if (score > bestScore) {
            bestScore = score;
            bestPos = ec.pos;
            bestEnemyId = ec.controllerId;
          }
        }

        if (bestPos && bestEnemyId) {
          shooter.magazine -= 1;
          const hasCca = hasTech(actor, "DRONES_T3");
          const sid = nextStrikeId(state);
          state.strikes[sid] = {
            id: sid,
            actorId: shooter.nationId,
            targetNationId: bestEnemyId,
            launcherId: shooter.id,
            origin: { ...shooter.pos },
            target: { ...bestPos },
            currentPos: { ...shooter.pos },
            profile: "CRUISE",
            warhead: "CONVENTIONAL",
            speedKmh: 2250,
            apogeeKm: 45,
            progress: 0,
            launchDelayTicks: 0,
            evasion: hasCca ? 0.4 : 0.15,
          };
          inFlightAutoByActor.set(
            shooter.nationId,
            (inFlightAutoByActor.get(shooter.nationId) ?? 0) + 1,
          );
        }
        continue;
      }

      // 4) CARRIER_GROUP (Ship, range 1,600 km) & MISSILE_SUB (Sub, range 2,200 km -> 1,400 km coastal/ship focus)
      if (shooter.type === "CARRIER_GROUP" || shooter.type === "MISSILE_SUB") {
        if ((state.tick + li) % 2 !== 0) continue;
        // Carriers keep 2 VLS tubes in Aegis SAM reserve unless dueling a nearby hostile warship
        const maxNavalRangeKm = shooter.type === "MISSILE_SUB" ? 2200 : 1600;
        const maxLandRangeKm = 1400;

        let bestPos: GeoPoint | undefined;
        let bestEnemyId: NationId | undefined;
        let bestScore = -Infinity;
        let isUrgentNavalTarget = false;

        for (let fi = 0; fi < detectedFoes.length; fi++) {
          const foe = detectedFoes[fi];
          const foeIsNaval = foe.type === "CARRIER_GROUP" || foe.type === "MISSILE_SUB";
          const limitKm = foeIsNaval ? maxNavalRangeKm : maxLandRangeKm;
          if (fastTangentKm(shooter.pos.lon, shooter.pos.lat, foe.pos.lon, foe.pos.lat) > limitKm * 1.2) {
            continue;
          }
          if (!canEngageAtPoint(state, shooter.nationId, foe.nationId, shooter.pos, foe.pos)) {
            continue;
          }
          const d = haversineKm(shooter.pos, foe.pos);
          if (d > limitKm) continue;
          const prio = foeIsNaval
            ? 480
            : foe.type === "OTH_RADAR" || foe.type === "SAM_ABM"
              ? 360
              : foe.type === "MISSILE_COMPLEX"
                ? 340
                : 220;
          const score = prio - d * 0.1;
          if (score > bestScore) {
            bestScore = score;
            bestPos = foe.pos;
            bestEnemyId = foe.nationId;
            isUrgentNavalTarget = foeIsNaval && d <= 650;
          }
        }

        if (shooter.type === "CARRIER_GROUP" && shooter.magazine <= 2 && !isUrgentNavalTarget) {
          continue;
        }

        const maxNavalLandLatDeg = maxLandRangeKm / 108;
        for (let ci = 0; ci < cityList.length; ci++) {
          const ec = cityList[ci];
          if (Math.abs(shooter.pos.lat - ec.pos.lat) > maxNavalLandLatDeg) continue;
          if (!areHostileOrAtWar(state, shooter.nationId, ec.controllerId)) continue;
          if (ec.supplyDamage >= 0.7) continue;
          if (fastTangentKm(shooter.pos.lon, shooter.pos.lat, ec.pos.lon, ec.pos.lat) > maxLandRangeKm * 1.2) {
            continue;
          }
          if (!canEngageAtPoint(state, shooter.nationId, ec.controllerId, shooter.pos, ec.pos)) {
            continue;
          }
          const d = haversineKm(shooter.pos, ec.pos);
          if (d > maxLandRangeKm) continue;
          const score = 175 + (1 - ec.supplyDamage) * 80 + ec.vp * 6 - d * 0.1;
          if (score > bestScore) {
            bestScore = score;
            bestPos = ec.pos;
            bestEnemyId = ec.controllerId;
          }
        }

        if (bestPos && bestEnemyId) {
          shooter.magazine -= 1;
          if (shooter.type === "MISSILE_SUB") {
            shooter.revealUntilTick = Math.max(shooter.revealUntilTick, state.tick + 12);
          }
          const profile = hasTech(actor, "HYPERSONICS_T2") ? "HYPERSONIC" : "CRUISE";
          const sid = nextStrikeId(state);
          state.strikes[sid] = {
            id: sid,
            actorId: shooter.nationId,
            targetNationId: bestEnemyId,
            launcherId: shooter.id,
            origin: { ...shooter.pos },
            target: { ...bestPos },
            currentPos: { ...shooter.pos },
            profile,
            warhead: "CONVENTIONAL",
            speedKmh: profile === "HYPERSONIC" ? 8800 : 1850,
            apogeeKm: profile === "HYPERSONIC" ? 110 : 28,
            progress: 0,
            launchDelayTicks: 0,
            evasion: profile === "HYPERSONIC" ? 0.14 : 0.1,
          };
          inFlightAutoByActor.set(
            shooter.nationId,
            (inFlightAutoByActor.get(shooter.nationId) ?? 0) + 1,
          );
        }
      }
    }
  }

  yield;

  // -------------------------------------------------------------------------
  // 5. ICBM / Cruise / Hypersonic Strikes & Automatic Regional Air Defense Interception
  // -------------------------------------------------------------------------
  const activeStrikes = Object.values(state.strikes);
  let seadKillsAnnouncedThisTick = 0;

  let onlineRadarsForIntercept: UnitState[] | null = null;
  let activeInterceptorUnits: UnitState[] | null = null;
  let regionalDefendingNations: NationState[] | null = null;

  for (const strike of activeStrikes) {
    if (!state.strikes[strike.id]) continue;
    if (strike.intercepted || strike.detonated) {
      delete state.strikes[strike.id];
      continue;
    }

    if (strike.launchDelayTicks > 0 || waitingFlightTickStrikes.has(strike.id)) {
      continue;
    }

    // Visual interceptor streak cleanup once target hit or reached
    if (strike.profile === "INTERCEPTOR") {
      const chased = strike.targetStrikeId ? state.strikes[strike.targetStrikeId] : undefined;
      if (strike.progress >= 1.0 || !chased || chased.intercepted || chased.detonated) {
        delete state.strikes[strike.id];
      }
      continue;
    }

    const prevProgress = strikeCheckedProgressMap.get(strike) ?? 0;
    strikeCheckedProgressMap.set(strike, strike.progress);
    updateStrikeCurrentPos(strike);

    // Midcourse window (progress crosses 0.46) & Terminal window (progress crosses 0.80 or reaches 1.0)
    const checkMidcourse = prevProgress < 0.46 && strike.progress >= 0.46;
    const checkTerminal =
      (prevProgress < 0.8 && strike.progress >= 0.8) ||
      (prevProgress < 0.8 && strike.progress >= 1.0);

    if (checkMidcourse || checkTerminal) {
      const midcourseOnly = checkMidcourse && !checkTerminal;
      const checkPos = checkTerminal ? strike.target : strike.currentPos;

      interface InterceptCandidate {
        defNation: NationState;
        originPos: GeoPoint;
        launcherRefId: string;
        pk: number;
        legacyUnit?: UnitState;
      }

      const candidates: InterceptCandidate[] = [];

      if (!onlineRadarsForIntercept || !activeInterceptorUnits || !regionalDefendingNations) {
        onlineRadarsForIntercept = [];
        activeInterceptorUnits = [];
        for (const du of Object.values(state.units)) {
          if (du.hp <= 0) continue;
          if (du.type === "OTH_RADAR" && isOthRadarOnline(state, du)) {
            onlineRadarsForIntercept.push(du);
          } else if (
            du.magazine > 0 &&
            (du.type === "SAM_ABM" || du.type === "CARRIER_GROUP" || du.type === "STRIKE_WING")
          ) {
            activeInterceptorUnits.push(du);
          }
        }
        regionalDefendingNations = [];
        for (const dn of Object.values(state.nations)) {
          if (!dn.alive) continue;
          const r = dn.regional;
          if (r && (r.AIR_DEFENSE > 0 || r.PLANES > 0)) {
            regionalDefendingNations.push(dn);
          }
        }
      }

      // Automatic Regional Air Defense (regional.AIR_DEFENSE + regional.PLANES from defending cities & Ships)
      for (let dni = 0; dni < regionalDefendingNations.length; dni++) {
        const defNation = regionalDefendingNations[dni];
        if (defNation.id === strike.actorId) continue;
        if (areAllied(state, defNation.id, strike.actorId)) continue;
        if (
          defNation.id !== strike.targetNationId &&
          !areAllied(state, defNation.id, strike.targetNationId) &&
          !areHostileOrAtWar(state, defNation.id, strike.actorId)
        ) {
          continue;
        }

        let defAnchors = anchorsIndex.get(defNation.id);
        if (!defAnchors) {
          const single = buildRegionalAnchorsIndex(state, new Set([defNation.id]));
          defAnchors = single.get(defNation.id);
          if (defAnchors) anchorsIndex.set(defNation.id, defAnchors);
        }

        const evalReg = evaluateRegionalDefenderIntercept(
          state,
          defNation,
          checkPos,
          strike.profile,
          defAnchors,
          midcourseOnly,
        );
        if (evalReg.eligible && evalReg.pk > 0 && evalReg.anchor) {
          candidates.push({
            defNation,
            originPos: evalReg.anchor.pos,
            launcherRefId: `reg_sam_${defNation.id}`,
            pk: evalReg.pk,
          });
        }
      }

      // Physical map SAM_ABM (+ stationary OTH_RADAR combo) & CARRIER_GROUP Aegis units
      for (let dui = 0; dui < activeInterceptorUnits.length; dui++) {
        const defUnit = activeInterceptorUnits[dui];
        if (defUnit.magazine <= 0 || defUnit.hp <= 0) continue;
        if (fastTangentKm(defUnit.pos.lon, defUnit.pos.lat, checkPos.lon, checkPos.lat) > 1600) {
          continue;
        }
        if (areAllied(state, defUnit.nationId, strike.actorId)) continue;
        if (
          defUnit.nationId !== strike.targetNationId &&
          !areAllied(state, defUnit.nationId, strike.targetNationId) &&
          !areHostileOrAtWar(state, defUnit.nationId, strike.actorId)
        ) {
          continue;
        }
        const defHost = getEffectiveLandOwnerAtPoint(state, defUnit.pos);
        if (
          defHost &&
          defHost !== strike.targetNationId &&
          !canLaunchAttackFromHost(state, defUnit.nationId, defHost, strike.actorId)
        ) {
          continue;
        }
        const defNat = state.nations[defUnit.nationId];
        if (!defNat) continue;
        const evalRes = evaluateShooterIntercept(
          state,
          defUnit,
          checkPos,
          strike.profile,
          midcourseOnly,
          onlineRadarsForIntercept,
        );
        if (evalRes.eligible && evalRes.pk > 0) {
          candidates.push({
            defNation: defNat,
            originPos: defUnit.pos,
            launcherRefId: defUnit.id,
            pk: evalRes.pk,
            legacyUnit: defUnit,
          });
        }
      }

      candidates.sort((a, b) => b.pk - a.pk);
      const maxShotsThisWindow = Math.min(2, candidates.length);

      for (let s = 0; s < maxShotsThisWindow; s++) {
        const cand = candidates[s];
        if (cand.legacyUnit) {
          if (cand.legacyUnit.magazine <= 0) continue;
          if (cand.legacyUnit.type === "SAM_ABM" && cand.legacyUnit.emcon) {
            const canFireSilent =
              hasTech(cand.defNation, "AI_CHIPS_T2") &&
              hasAlliedRemoteSensorOnPoint(state, cand.legacyUnit, strike.currentPos);
            if (!canFireSilent) {
              cand.legacyUnit.emcon = false;
            }
          }
          cand.legacyUnit.magazine -= 1;
        }

        // AI_CHIPS_T3 predictive ML discriminator ignores decoys 70% of the time
        if (strike.isDecoy && hasTech(cand.defNation, "AI_CHIPS_T3")) {
          if (nextRandom(state.rngState) < 0.7) {
            continue;
          }
        }

        // Spawn visual climbing INTERCEPTOR streak from nearest defending city or Ship
        const intId = nextStrikeId(state);
        state.strikes[intId] = {
          id: intId,
          actorId: cand.defNation.id,
          targetNationId: strike.actorId,
          launcherId: cand.launcherRefId,
          origin: { ...cand.originPos },
          target: { ...strike.currentPos },
          currentPos: slerpGeo(cand.originPos, strike.currentPos, 0.32, 36),
          profile: "INTERCEPTOR",
          warhead: "CONVENTIONAL",
          speedKmh: 5600,
          apogeeKm: 48,
          progress: 0.32,
          launchDelayTicks: 0,
          evasion: 0,
          targetStrikeId: strike.id,
        };

        const effectivePk = clamp(cand.pk - strike.evasion * 0.45, 0.06, 0.88);
        if (nextRandom(state.rngState) < effectivePk) {
          // DRONES_T3 Collaborative Combat Aircraft loyal wingman absorbs first SAM hit on Air Sorties
          const isCcaAirSortie =
            (strike.launcherId.startsWith("reg_plane_") ||
              state.units[strike.launcherId]?.type === "STRIKE_WING") &&
            strike.evasion >= 0.35;
          if (isCcaAirSortie) {
            strike.evasion = 0.08;
            state.impacts.push({
              id: nextImpactId(state),
              pos: { ...strike.currentPos },
              kind: "INTERCEPT",
              createdAtTick: state.tick,
              expiresAtTick: state.tick + 6,
              radiusKm: 45,
              label: "CCA ESCORT ABSORBED",
            });
            continue;
          }

          strike.intercepted = true;
          state.impacts.push({
            id: nextImpactId(state),
            pos: { ...strike.currentPos },
            kind: "INTERCEPT",
            createdAtTick: state.tick,
            expiresAtTick: state.tick + 8,
            radiusKm: strike.warhead === "NUCLEAR" ? 115 : 64,
            label: strike.isDecoy ? "DECOY INTERCEPTED" : "INTERCEPT",
          });
          break;
        }
      }
    }

    if (strike.intercepted) {
      delete state.strikes[strike.id];
      continue;
    }

    // Terminal Detonation
    if (strike.progress >= 1.0) {
      strike.detonated = true;
      delete state.strikes[strike.id];

      if (strike.isDecoy) {
        continue;
      }

      const attackerNation = state.nations[strike.actorId];

      if (strike.warhead === "CONVENTIONAL") {
        const launcherUnit = state.units[strike.launcherId];
        const isAutoDrone =
          strike.launcherId.startsWith("reg_drone_") || launcherUnit?.type === "DRONE_SWARM";
        const isAutoPlane =
          strike.launcherId.startsWith("reg_plane_") || launcherUnit?.type === "STRIKE_WING";
        const isAutoSrbm =
          strike.launcherId.startsWith("reg_srbm_") || launcherUnit?.type === "MISSILE_COMPLEX";
        const isAutoAshm =
          strike.launcherId.startsWith("reg_ashm_") ||
          launcherUnit?.type === "CARRIER_GROUP" ||
          launcherUnit?.type === "MISSILE_SUB";

        let precisionMult =
          (hasTech(attackerNation, "AI_CHIPS_T2") ? 1.18 : 1.0) *
          (1 + (attackerNation?.satellites?.ISR ?? 0) * 0.1);
        if (strike.profile === "CRUISE" && isInEnemyGpsJam(state, strike.actorId, strike.target)) {
          precisionMult *= hasTech(attackerNation, "DRONES_T2") ? 0.85 : 0.7;
        }

        if (isAutoDrone) {
          // Drone Swarm hit: drains enemy ground/SAM/Radar org & hp
          state.impacts.push({
            id: nextImpactId(state),
            pos: { lon: strike.target.lon, lat: strike.target.lat },
            kind: "CONVENTIONAL_HIT",
            createdAtTick: state.tick,
            expiresAtTick: state.tick + 6,
            radiusKm: 46,
          });

          let bestTarget: UnitState | undefined;
          let bestDist = 115;
          for (const u of Object.values(state.units)) {
            if (u.hp <= 0 || !isStrikeVictim(state, strike.actorId, u)) continue;
            const d = haversineKm(strike.target, u.pos);
            if (d < bestDist) {
              bestDist = d;
              bestTarget = u;
            }
          }
          if (bestTarget) {
            const hitNat = state.nations[bestTarget.nationId];
            const droneT2 = hasTech(attackerNation, "DRONES_T2") ? 1.3 : 1.0;
            const isGround = UNIT_BLUEPRINTS[bestTarget.type].domain === "GROUND";
            const apsMod = isGround && hasTech(hitNat, "LOGISTICS_T2") ? 0.7 : 1.0;
            const exposure = getStrikeExposure(bestTarget);
            const hpHit = (isGround ? 4.5 : 8.5) * precisionMult * droneT2 * apsMod * exposure;
            bestTarget.org = Math.max(0, bestTarget.org - 7.5 * precisionMult * droneT2 * exposure);
            bestTarget.hp -= hpHit;
            if (bestTarget.hp <= 0) {
              markGridDirtyAt(state, bestTarget.pos);
              delete state.units[bestTarget.id];
            }
          }
          continue;
        }

        state.impacts.push({
          id: nextImpactId(state),
          pos: { lon: strike.target.lon, lat: strike.target.lat },
          kind: "CONVENTIONAL_HIT",
          createdAtTick: state.tick,
          expiresAtTick: state.tick + (isAutoPlane || isAutoAshm ? 8 : 12),
          radiusKm: isAutoPlane || isAutoAshm ? 68 : 90,
        });

        // Damage nearby hostile units within 125 km
        const nearbyHostiles: Array<{ unit: UnitState; dist: number; prio: number }> = [];
        for (const u of Object.values(state.units)) {
          if (u.hp <= 0 || !isStrikeVictim(state, strike.actorId, u)) continue;
          const d = haversineKm(strike.target, u.pos);
          if (d > 125) continue;
          const prio =
            u.type === "OTH_RADAR"
              ? 0
              : u.type === "SAM_ABM"
                ? 1
                : u.type === "MISSILE_COMPLEX"
                  ? 2
                  : u.type === "CARRIER_GROUP"
                    ? 3
                    : 4;
          nearbyHostiles.push({ unit: u, dist: d, prio });
        }

        nearbyHostiles.sort((a, b) => a.prio - b.prio || a.dist - b.dist);

        const baseStrikeDmg =
          (isAutoAshm
            ? 14
            : isAutoPlane
              ? 18
              : strike.profile === "HYPERSONIC"
                ? 34
                : strike.profile === "BALLISTIC"
                  ? 28
                  : 24) * precisionMult;

        for (let idx = 0; idx < Math.min(3, nearbyHostiles.length); idx++) {
          const hitUnit = nearbyHostiles[idx].unit;
          const splash = idx === 0 ? 1.0 : 0.35;
          if (idx > 0 && nearbyHostiles[idx].dist > 60) continue;

          const hitNat = state.nations[hitUnit.nationId];
          const hitBp = UNIT_BLUEPRINTS[hitUnit.type];
          const exposure = getStrikeExposure(hitUnit);
          let dmg = baseStrikeDmg * splash * exposure;
          if (hitBp.domain === "GROUND") {
            dmg *= isAutoPlane ? 0.65 : 0.52;
            if (hasTech(hitNat, "LOGISTICS_T2")) {
              dmg *= 0.7;
            }
          }

          hitUnit.hp -= dmg;
          hitUnit.org = Math.max(0, hitUnit.org - (isAutoPlane ? 14 : 18) * splash * precisionMult * exposure);

          if (hitUnit.hp <= 0) {
            const wasHighValue =
              hitUnit.type === "OTH_RADAR" ||
              hitUnit.type === "SAM_ABM" ||
              hitUnit.type === "MISSILE_COMPLEX" ||
              hitUnit.type === "CARRIER_GROUP";
            markGridDirtyAt(state, hitUnit.pos);
            delete state.units[hitUnit.id];
            if (wasHighValue && seadKillsAnnouncedThisTick < 2) {
              seadKillsAnnouncedThisTick += 1;
              pushNews(
                state,
                "CONFLICT",
                `${attackerNation?.name ?? strike.actorId} precision strike destroys ${hitUnit.name}!`,
                hitUnit.pos,
                strike.actorId,
              );
            }
          }
        }

        // Inflict city supplyDamage & nodeHealth hit
        if (!isAutoAshm) {
          let hitCity: CityState | undefined;
          let hitCityDist = 110;
          for (const city of Object.values(state.cities)) {
            if (!areHostileOrAtWar(state, strike.actorId, city.controllerId)) continue;
            const d = haversineKm(strike.target, city.pos);
            if (d < hitCityDist) {
              hitCityDist = d;
              hitCity = city;
            }
          }
          if (hitCity) {
            const cityNat = state.nations[hitCity.controllerId];
            const hardening = hasTech(cityNat, "LOGISTICS_T4") ? 0.5 : 1.0;
            const fortShield = Math.max(0.2, 1 - 0.2 * clamp(hitCity.fortLevel ?? 0, 0, 3));
            const supplyHit = isAutoPlane ? 0.16 : isAutoSrbm ? 0.24 : 0.35;
            const nodeHit = isAutoPlane ? 0.035 : isAutoSrbm ? 0.055 : 0.08;
            hitCity.supplyDamage = clamp(
              hitCity.supplyDamage + supplyHit * hardening * fortShield * precisionMult,
              0,
              1.0,
            );
            hitCity.nodeHealth = clamp(
              hitCity.nodeHealth - nodeHit * hardening * fortShield * precisionMult,
              0.1,
              1.0,
            );
          }
        }

        if (!isAutoPlane && !isAutoSrbm && !isAutoAshm) {
          state.globalEscalation = clamp(
            state.globalEscalation + (strike.profile === "CRUISE" ? 0.25 : 0.7),
            0,
            100,
          );
        }
      } else {
        // NUCLEAR DETONATION (DEFCON 1)
        let groundZeroLabel = `${strike.target.lat.toFixed(1)}°, ${strike.target.lon.toFixed(1)}°`;
        const struckNations = new Set<NationId>();
        if (strike.targetNationId) struckNations.add(strike.targetNationId);

        for (const city of Object.values(state.cities)) {
          const d = haversineKm(strike.target, city.pos);
          if (d <= 220) {
            if (d <= 90) groundZeroLabel = city.name;
            city.baseGdpB = Math.max(0.5, Number((city.baseGdpB * 0.35).toFixed(2)));
            city.popM = Math.max(0.05, Number((city.popM * 0.65).toFixed(2)));
            city.nodeHealth = 0.1;
            city.supplyDamage = 1.0;
            city.nuclearFalloutTicks = 240;
            struckNations.add(city.controllerId);
          }
        }

        state.impacts.push({
          id: nextImpactId(state),
          pos: { lon: strike.target.lon, lat: strike.target.lat },
          kind: "NUCLEAR_HIT",
          createdAtTick: state.tick,
          expiresAtTick: state.tick + 48,
          radiusKm: 320,
          label: `NUCLEAR STRIKE // ${groundZeroLabel.toUpperCase()}`,
        });

        // Devastate nearby units (-85% HP)
        for (const u of Object.values(state.units)) {
          const d = haversineKm(strike.target, u.pos);
          if (d <= 320) {
            if (u.type === "MISSILE_SUB" && d > 110) continue;
            u.hp -= u.maxHp * 0.85;
            u.org = Math.min(u.org, 8);
            if (u.hp <= 2) {
              markGridDirtyAt(state, u.pos);
              delete state.units[u.id];
            }
          }
        }

        state.worldFlags.nuclear_used = true;
        state.globalEscalation = 100;
        state.defcon = 1;

        for (const vicId of struckNations) {
          const vic = state.nations[vicId];
          if (!vic || vicId === strike.actorId) continue;
          vic.gdpB = Math.max(1, Number((vic.gdpB * 0.84).toFixed(2)));
          vic.stability = clamp(vic.stability - 22, 0, 100);
          vic.warExhaustion = clamp(vic.warExhaustion + 24, 0, 100);
          vic.warSupport = clamp(vic.warSupport - 0.18, 0.05, 1.0);
        }

        pushNews(
          state,
          "DEFCON",
          `DEFCON 1 // ${attackerNation?.name ?? strike.actorId} detonates thermonuclear warhead over ${groundZeroLabel}!`,
          strike.target,
          strike.actorId,
        );

        // Trigger Launch-on-Warning Nuclear Retaliation from target nation if nuclear-armed
        for (const vicId of struckNations) {
          if (vicId !== strike.actorId) {
            triggerLaunchOnWarningRetaliation(state, vicId, strike.actorId);
          }
        }
      }
    }
  }
}

function samplePointsAlongSpline(spline: readonly GeoPoint[], count: number): GeoPoint[] {
  if (spline.length === 0 || count <= 0) return [];
  if (spline.length === 1) {
    return Array.from({ length: count }, () => ({ ...spline[0] }));
  }

  const segLengths: number[] = [];
  let totalLen = 0;
  for (let i = 1; i < spline.length; i++) {
    const d = haversineKm(spline[i - 1], spline[i]);
    segLengths.push(d);
    totalLen += d;
  }

  if (totalLen < 1) {
    return Array.from({ length: count }, () => ({ ...spline[0] }));
  }

  const out: GeoPoint[] = [];
  for (let k = 0; k < count; k++) {
    const t = count === 1 ? 0.5 : k / (count - 1);
    const targetDist = t * totalLen;
    let acc = 0;
    let placed = false;
    for (let s = 0; s < segLengths.length; s++) {
      const seg = segLengths[s];
      if (acc + seg >= targetDist || s === segLengths.length - 1) {
        const localT = seg > 0.01 ? clamp((targetDist - acc) / seg, 0, 1) : 0;
        out.push(slerpGeo(spline[s], spline[s + 1], localT));
        placed = true;
        break;
      }
      acc += seg;
    }
    if (!placed) {
      out.push({ ...spline[spline.length - 1] });
    }
  }
  return out;
}

export function executeWarfareCommand(
  state: GameState,
  actorId: NationId,
  cmd: GameCommand,
): boolean {
  const nation = state.nations[actorId];
  if (!nation || !nation.alive) return false;

  switch (cmd.type) {
    case "MOVE_UNITS": {
      const movable = cmd.unitIds
        .map((id) => state.units[id])
        .filter(
          (u): u is UnitState =>
            Boolean(u && u.nationId === actorId && UNIT_BLUEPRINTS[u.type].speedKmh > 0),
        );
      if (movable.length === 0) return false;

      if (cmd.frontlineSpline && cmd.frontlineSpline.length >= 2) {
        const start = cmd.frontlineSpline[0];
        const end = cmd.frontlineSpline[cmd.frontlineSpline.length - 1];
        const axisBrng = bearingRad(start, end);

        // Sort units along spline axis to minimize crossing paths
        const sorted = [...movable].sort((a, b) => {
          const da = haversineKm(start, a.pos) * Math.cos(bearingRad(start, a.pos) - axisBrng);
          const db = haversineKm(start, b.pos) * Math.cos(bearingRad(start, b.pos) - axisBrng);
          return da - db || a.id.localeCompare(b.id);
        });

        const splineIdsSet = new Set(sorted.map((u) => u.id));
        const midSpline = cmd.frontlineSpline[Math.floor(cmd.frontlineSpline.length / 2)];
        const occupiedLandSlots = collectOccupiedFriendlyLandPoints(
          state,
          actorId,
          midSpline,
          splineIdsSet,
          420,
        );
        const occupiedSeaSlots = collectOccupiedFriendlyOceanPoints(
          state,
          actorId,
          midSpline,
          splineIdsSet,
          450,
        );

        const slots = samplePointsAlongSpline(cmd.frontlineSpline, sorted.length);
        let anyAssigned = false;

        for (let i = 0; i < sorted.length; i++) {
          const u = sorted[i];
          const bp = UNIT_BLUEPRINTS[u.type];
          const slot = slots[i];
          const approach = haversineKm(u.pos, slot) > 1 ? bearingRad(u.pos, slot) : axisBrng;

          if (bp.domain === "NAVAL") {
            const openSea =
              findOpenOceanSlotNear(
                slot,
                occupiedSeaSlots,
                70,
                approach,
                slot,
                getOceanBasinAt(u.pos),
              ) ?? slot;
            const oceanPath = computeOceanPath(u.pos, openSea, state, actorId, splineIdsSet);
            if (oceanPath.length === 0) continue;
            occupiedSeaSlots.push(oceanPath[oceanPath.length - 1]);
            u.waypoints = oceanPath;
          } else if (bp.domain === "AIR") {
            if (!isAirDestinationPermitted(state, actorId, slot)) continue;
            u.waypoints = [{ lon: normalizeLon(slot.lon), lat: clampLat(slot.lat), altKm: 0 }];
          } else {
            const srcOwner = u.atSea ? null : getEffectiveLandOwnerAtPoint(state, u.pos);
            const openSlot = findOpenLandSlotNear(
              state,
              actorId,
              slot,
              occupiedLandSlots,
              44,
              approach,
              slot,
              125,
              srcOwner,
            );
            if (!openSlot) continue;
            let landPath = computeLandPath(state, actorId, u.pos, openSlot, splineIdsSet);
            if (landPath.length === 0) {
              landPath = computeAmphibiousPath(state, actorId, u.pos, openSlot, splineIdsSet);
            }
            if (landPath.length === 0) continue;
            occupiedLandSlots.push(landPath[landPath.length - 1]);
            u.waypoints = landPath;
          }

          u.posture = "FRONTLINE";
          u.targetCityId = cmd.targetCityId;
          u.targetUnitId = cmd.targetUnitId;
          anyAssigned = true;
        }
        return anyAssigned;
      }

      let baseWaypoints: GeoPoint[] = cmd.waypoints.map((p) => ({
        lon: normalizeLon(p.lon),
        lat: clampLat(p.lat),
        altKm: p.altKm ?? 0,
      }));

      if (baseWaypoints.length === 0 && cmd.targetCityId && state.cities[cmd.targetCityId]) {
        baseWaypoints = [{ ...state.cities[cmd.targetCityId].pos }];
      } else if (baseWaypoints.length === 0 && cmd.targetUnitId && state.units[cmd.targetUnitId]) {
        baseWaypoints = [{ ...state.units[cmd.targetUnitId].pos }];
      }
      if (baseWaypoints.length === 0) return false;

      let anyMoved = false;
      const finalDest = baseWaypoints[baseWaypoints.length - 1];

      const computeGroupCentroid = (group: readonly UnitState[]): GeoPoint => {
        let sinSum = 0;
        let cosSum = 0;
        let latSum = 0;
        for (const u of group) {
          const rad = (u.pos.lon * Math.PI) / 180;
          sinSum += Math.sin(rad);
          cosSum += Math.cos(rad);
          latSum += u.pos.lat;
        }
        return {
          lon: normalizeLon((Math.atan2(sinSum, cosSum) * 180) / Math.PI),
          lat: clampLat(latSum / Math.max(1, group.length)),
        };
      };

      const navalGroup = movable.filter((u) => UNIT_BLUEPRINTS[u.type].domain === "NAVAL");
      const airGroup = movable.filter((u) => UNIT_BLUEPRINTS[u.type].domain === "AIR");
      const landGroup = movable.filter((u) => {
        const d = UNIT_BLUEPRINTS[u.type].domain;
        return d === "GROUND" || d === "STRATEGIC";
      });

      // 1) Naval Abreast Battle-Line Formation (deconflicted against parked friendly ships & sibling slots)
      if (navalGroup.length > 0) {
        let orderedNaval = navalGroup;
        const centroid = computeGroupCentroid(navalGroup);
        const pushBrng = haversineKm(centroid, finalDest) > 1 ? bearingRad(centroid, finalDest) : 0;
        const perpBrng = pushBrng + Math.PI / 2;
        if (navalGroup.length >= 2) {
          orderedNaval = [...navalGroup].sort((a, b) => {
            const pa = haversineKm(centroid, a.pos) * Math.cos(bearingRad(centroid, a.pos) - perpBrng);
            const pb = haversineKm(centroid, b.pos) * Math.cos(bearingRad(centroid, b.pos) - perpBrng);
            return pa - pb || a.id.localeCompare(b.id);
          });
        }

        const navalIdsSet = new Set(orderedNaval.map((u) => u.id));
        const occupiedOceanSlots = collectOccupiedFriendlyOceanPoints(
          state,
          actorId,
          finalDest,
          navalIdsSet,
          340,
        );
        for (let idx = 0; idx < orderedNaval.length; idx++) {
          const u = orderedNaval[idx];
          let rawSlot = finalDest;
          if (orderedNaval.length >= 2) {
            const n = orderedNaval.length;
            const rankIdx = Math.floor(idx / 5);
            const inRank = n <= 5 ? n : idx < 5 ? 5 : n - 5;
            const col = idx % 5;
            const lateralKm = (col - (inRank - 1) / 2) * 105;
            const rankAnchor =
              rankIdx > 0 ? destinationGeo(finalDest, pushBrng + Math.PI, 92 * rankIdx) : finalDest;
            rawSlot =
              lateralKm >= 0
                ? destinationGeo(rankAnchor, perpBrng, lateralKm)
                : destinationGeo(rankAnchor, perpBrng + Math.PI, -lateralKm);
          }

          const slotDest =
            cmd.targetUnitId && orderedNaval.length === 1
              ? finalDest
              : (findOpenOceanSlotNear(
                  rawSlot,
                  occupiedOceanSlots,
                  74,
                  pushBrng,
                  finalDest,
                  getOceanBasinAt(u.pos),
                ) ?? rawSlot);

          const targetGoals = [...baseWaypoints.slice(0, -1), slotDest];
          const fullOceanPath: GeoPoint[] = [];
          let fromPt = u.pos;
          let validAll = true;
          for (const dest of targetGoals) {
            const leg = computeOceanPath(fromPt, dest, state, actorId, navalIdsSet);
            if (leg.length === 0) {
              validAll = false;
              break;
            }
            fullOceanPath.push(...leg);
            fromPt = leg[leg.length - 1];
          }
          if (!validAll || fullOceanPath.length === 0) continue;
          occupiedOceanSlots.push(fullOceanPath[fullOceanPath.length - 1]);
          u.waypoints = fullOceanPath;
          u.posture = cmd.posture;
          u.targetCityId = cmd.targetCityId;
          u.targetUnitId = cmd.targetUnitId;
          anyMoved = true;
        }
      }

      // 2) Air Units
      for (const u of airGroup) {
        const airWps = baseWaypoints.map((p) => ({ ...p }));
        if (!airWps.every((wp) => isAirDestinationPermitted(state, actorId, wp))) {
          continue;
        }
        u.waypoints = airWps;
        u.posture = cmd.posture;
        u.targetCityId = cmd.targetCityId;
        u.targetUnitId = cmd.targetUnitId;
        anyMoved = true;
      }

      // 3) Land Abreast Battle-Line Formation (deconflicted against parked friendly divisions & sibling slots!)
      if (landGroup.length > 0) {
        const finalDestCountry = getCountryAtPoint(finalDest);
        if (!finalDestCountry || !canLandUnitEnterPoint(state, actorId, finalDest, finalDestCountry)) {
          return anyMoved;
        }
        let orderedLand = landGroup;
        const centroid = computeGroupCentroid(landGroup);
        const pushBrng = haversineKm(centroid, finalDest) > 1 ? bearingRad(centroid, finalDest) : 0;
        const perpBrng = pushBrng + Math.PI / 2;
        if (landGroup.length >= 2) {
          orderedLand = [...landGroup].sort((a, b) => {
            const pa = haversineKm(centroid, a.pos) * Math.cos(bearingRad(centroid, a.pos) - perpBrng);
            const pb = haversineKm(centroid, b.pos) * Math.cos(bearingRad(centroid, b.pos) - perpBrng);
            return pa - pb || a.id.localeCompare(b.id);
          });
        }

        const landIdsSet = new Set(orderedLand.map((u) => u.id));
        const occupiedLandSlots = collectOccupiedFriendlyLandPoints(
          state,
          actorId,
          finalDest,
          landIdsSet,
          260,
        );
        const maxAnchorRadiusKm = cmd.targetCityId ? 92 : 165;

        for (let idx = 0; idx < orderedLand.length; idx++) {
          const u = orderedLand[idx];
          let rawSlot = finalDest;

          if (orderedLand.length >= 2) {
            const n = orderedLand.length;
            const rankIdx = Math.floor(idx / 5);
            const inRank = n <= 5 ? n : idx < 5 ? 5 : n - 5;
            const col = idx % 5;
            const lateralKm = (col - (inRank - 1) / 2) * (cmd.targetCityId ? 68 : 82);
            const rankAnchor =
              rankIdx > 0 ? destinationGeo(finalDest, pushBrng + Math.PI, 68 * rankIdx) : finalDest;
            rawSlot =
              lateralKm >= 0
                ? destinationGeo(rankAnchor, perpBrng, lateralKm)
                : destinationGeo(rankAnchor, perpBrng + Math.PI, -lateralKm);
          }

          const srcOwner = u.atSea ? null : getEffectiveLandOwnerAtPoint(state, u.pos);
          const slotDest =
            cmd.targetUnitId && orderedLand.length === 1
              ? finalDest
              : (findOpenLandSlotNear(
                  state,
                  actorId,
                  rawSlot,
                  occupiedLandSlots,
                  48,
                  pushBrng,
                  finalDest,
                  maxAnchorRadiusKm,
                  srcOwner,
                ) ?? finalDest);

          const targetGoals = [...baseWaypoints.slice(0, -1), slotDest];
          const fullLandPath: GeoPoint[] = [];
          let fromPt = u.pos;
          let validAll = true;
          for (let wIdx = 0; wIdx < targetGoals.length; wIdx++) {
            let leg = computeLandPath(state, actorId, fromPt, targetGoals[wIdx], landIdsSet);
            if (leg.length === 0 && wIdx === targetGoals.length - 1) {
              leg = computeLandPath(state, actorId, fromPt, baseWaypoints[wIdx], landIdsSet);
            }
            // No overland route exists -> automatically plot Amphibious Naval Invasion sea-lift route!
            if (leg.length === 0) {
              leg = computeAmphibiousPath(state, actorId, fromPt, targetGoals[wIdx], landIdsSet);
              if (leg.length === 0 && wIdx === targetGoals.length - 1) {
                leg = computeAmphibiousPath(state, actorId, fromPt, baseWaypoints[wIdx], landIdsSet);
              }
            }
            if (leg.length === 0) {
              validAll = false;
              break;
            }
            fullLandPath.push(...leg);
            fromPt = leg[leg.length - 1];
          }
          if (!validAll || fullLandPath.length === 0) continue;

          occupiedLandSlots.push(fullLandPath[fullLandPath.length - 1]);
          u.waypoints = fullLandPath;
          u.posture = cmd.posture;
          u.targetCityId = cmd.targetCityId;
          u.targetUnitId = cmd.targetUnitId;
          anyMoved = true;
        }
      }
      return anyMoved;
    }

    case "PARADROP_UNIT": {
      const unit = state.units[cmd.unitId];
      if (!unit || unit.nationId !== actorId || unit.type !== "SPEC_OPS") return false;
      if (unit.org < 25 || unit.supplyStock < 0.25) return false;

      const maxRangeKm = 1200 + (hasTech(nation, "LOGISTICS_T1") ? 500 : 0);
      const targetPos: GeoPoint = {
        lon: normalizeLon(cmd.target.lon),
        lat: clampLat(cmd.target.lat),
      };
      if (haversineKm(unit.pos, targetPos) > maxRangeKm) return false;
      if (
        !isPointOnLand(targetPos) ||
        !canLandUnitEnterPoint(state, actorId, targetPos)
      ) {
        return false;
      }
      const paraDestOwner = getEffectiveLandOwnerAtPoint(state, targetPos);
      if (
        paraDestOwner &&
        areHostileOrAtWar(state, actorId, paraDestOwner) &&
        !canLaunchAttackFromPoint(state, actorId, unit.pos, paraDestOwner)
      ) {
        return false;
      }

      markGridDirtyAt(state, unit.pos);
      unit.headingRad = bearingRad(unit.pos, targetPos);
      unit.pos = targetPos;
      unit.waypoints = [];
      unit.posture = "ATTACK";
      unit.entrenchment = 0.05;
      unit.org = Math.max(20, unit.org - 18);
      unit.supplyStock = Math.max(0.2, unit.supplyStock - 0.18);
      unit.revealUntilTick = Math.max(unit.revealUntilTick, state.tick + 8);
      markGridDirtyAt(state, unit.pos);
      return true;
    }

    case "TOGGLE_UNIT_MODE": {
      let changed = false;
      for (const id of cmd.unitIds) {
        const u = state.units[id];
        if (!u || u.nationId !== actorId) continue;
        if (cmd.emcon !== undefined) {
          // emcon toggles silent ambush on SAM_ABM and Hold-Fire / Silent on ranged auto-launchers
          u.emcon = cmd.emcon;
          changed = true;
        }
        if (cmd.airStance !== undefined && u.type === "STRIKE_WING") {
          u.airStance = cmd.airStance;
          changed = true;
        }
      }
      return changed;
    }

    case "SET_REGIONAL_POSTURE": {
      const reg = ensureNationRegional(nation);
      reg.srbmAutoFire = Boolean(cmd.srbmAutoFire);
      return true;
    }

    case "AUTHORIZE_NUCLEAR": {
      if (nation.nuclearWarheads <= 0) return false;
      if (!cmd.authorized) {
        nation.nuclearAuthorized = false;
        return true;
      }
      if (!canActorLaunchNuclear(state, actorId).ok) {
        return false;
      }
      nation.nuclearAuthorized = true;
      pushNews(
        state,
        "DEFCON",
        `${nation.name} National Command Authority authorizes strategic nuclear release codes.`,
        undefined,
        actorId,
      );

      // Optional automated SIOP execution when plan + targetNationId provided (against active conflict enemy)
      if (
        cmd.plan &&
        cmd.targetNationId &&
        cmd.targetNationId !== actorId &&
        areHostileOrAtWar(state, actorId, cmd.targetNationId)
      ) {
        const planTargets: GeoPoint[] = [];
        if (cmd.plan === "COUNTER_FORCE") {
          for (const u of Object.values(state.units)) {
            if (u.nationId === cmd.targetNationId && u.type === "CARRIER_GROUP") {
              planTargets.push(u.pos);
            }
          }
        }
        const cities = Object.values(state.cities)
          .filter((c) => c.controllerId === cmd.targetNationId)
          .sort((a, b) => b.vp - a.vp);
        for (const c of cities) planTargets.push(c.pos);

        const strikeVolleys = Math.min(4, planTargets.length, Math.ceil(nation.nuclearWarheads / 2));
        for (let i = 0; i < strikeVolleys; i++) {
          executeWarfareCommand(state, actorId, {
            type: "LAUNCH_STRIKE",
            launcherIds: [],
            target: planTargets[i % planTargets.length],
            salvoSize: 2,
            warhead: "NUCLEAR",
            synchronizeToT: true,
          });
        }
      }
      return true;
    }

    case "LAUNCH_STRIKE": {
      const targetPos: GeoPoint = {
        lon: normalizeLon(cmd.target.lon),
        lat: clampLat(cmd.target.lat),
      };
      const targetNationId = resolveTargetNationAt(state, actorId, targetPos);
      if (!targetNationId || !areHostileOrAtWar(state, actorId, targetNationId)) {
        return false;
      }
      const landCountry = getCountryAtPoint(targetPos);
      if (landCountry) {
        const landController = getTerritoryControllerAt(state, targetPos) ?? landCountry;
        if (cmd.warhead === "CONVENTIONAL") {
          if (
            !canLandUnitEnterPoint(state, actorId, targetPos, landCountry) &&
            !canEnterHostileLandAtPoint(state, actorId, landController, targetPos) &&
            !canEngageAtPoint(state, actorId, landController, targetPos)
          ) {
            return false;
          }
        } else if (!areHostileOrAtWar(state, actorId, landController)) {
          return false;
        }
      }

      if (cmd.warhead === "CONVENTIONAL") {
        if (!canEngageAtPoint(state, actorId, targetNationId, targetPos)) {
          return false;
        }
      } else {
        if (
          !nation.nuclearAuthorized ||
          nation.nuclearWarheads <= 0 ||
          !canActorLaunchNuclear(state, actorId).ok
        ) {
          return false;
        }
      }

      const hasHypersonicsT2 = hasTech(nation, "HYPERSONICS_T2");
      const hasMirvT4 = hasTech(nation, "HYPERSONICS_T4");
      const hasCcaT3 = hasTech(nation, "DRONES_T3");
      const reg = ensureNationRegional(nation);

      interface EligibleLauncher {
        unit: UnitState;
        distKm: number;
        profile: "CRUISE" | "BALLISTIC" | "HYPERSONIC";
        useWaypoint: boolean;
        speedKmh: number;
        apogeeKm: number;
        flightTicks: number;
      }

      const eligible: EligibleLauncher[] = [];

      const candidateLauncherIds =
        cmd.launcherIds.length > 0
          ? cmd.launcherIds
          : Object.values(state.units)
              .filter(
                (u) =>
                  u.nationId === actorId &&
                  u.hp > 0 &&
                  u.magazine > 0 &&
                  UNIT_BLUEPRINTS[u.type].strikeRangeKm > 0,
              )
              .map((u) => u.id);

      for (const lid of candidateLauncherIds) {
        const u = state.units[lid];
        if (!u || u.nationId !== actorId || u.magazine <= 0 || u.hp <= 0) continue;
        const bp = UNIT_BLUEPRINTS[u.type];
        if (bp.strikeRangeKm <= 0) continue;

        if (
          cmd.warhead === "NUCLEAR" &&
          u.type !== "MISSILE_COMPLEX" &&
          u.type !== "MISSILE_SUB" &&
          u.type !== "STRIKE_WING" &&
          u.type !== "CARRIER_GROUP"
        ) {
          continue;
        }

        let maxRangeKm =
          cmd.warhead === "NUCLEAR" && (u.type === "MISSILE_COMPLEX" || u.type === "MISSILE_SUB")
            ? 13500
            : bp.strikeRangeKm;
        if (u.type === "STRIKE_WING" && hasCcaT3) {
          maxRangeKm += 350;
        }

        if (!canLaunchAttackFromPoint(state, actorId, u.pos, targetNationId)) {
          continue;
        }
        if (
          cmd.warhead === "CONVENTIONAL" &&
          !canEngageAtPoint(state, actorId, targetNationId, u.pos, targetPos)
        ) {
          continue;
        }

        const directDistKm = haversineKm(u.pos, targetPos);
        const canCruise =
          u.type === "DRONE_SWARM" ||
          u.type === "STRIKE_WING" ||
          u.type === "CARRIER_GROUP" ||
          (u.type === "MISSILE_SUB" && cmd.warhead === "CONVENTIONAL" && directDistKm <= 2400);

        const useWaypoint = Boolean(cmd.waypoint && canCruise && !hasHypersonicsT2);
        const distKm =
          useWaypoint && cmd.waypoint
            ? haversineKm(u.pos, cmd.waypoint) + haversineKm(cmd.waypoint, targetPos)
            : directDistKm;

        if (distKm > maxRangeKm) continue;

        let profile: "CRUISE" | "BALLISTIC" | "HYPERSONIC";
        if (u.type === "DRONE_SWARM") {
          profile = "CRUISE";
        } else if (hasHypersonicsT2) {
          profile = "HYPERSONIC";
        } else if (canCruise) {
          profile = "CRUISE";
        } else {
          profile = "BALLISTIC";
        }

        const speedKmh =
          profile === "HYPERSONIC"
            ? 9240
            : profile === "BALLISTIC"
              ? 4200
              : u.type === "DRONE_SWARM"
                ? 380
                : 920;
        const apogeeKm =
          profile === "HYPERSONIC"
            ? clamp(distKm * 0.035, 65, 220)
            : profile === "BALLISTIC"
              ? clamp(distKm * 0.14, 180, 1150)
              : 8;

        const stepProg = computeStrikeStepProgress(
          {
            origin: u.pos,
            waypoint: useWaypoint ? cmd.waypoint : undefined,
            target: targetPos,
            speedKmh,
            profile,
          },
          3,
        );
        const flightTicks = Math.max(1, Math.ceil(1 / stepProg));

        eligible.push({
          unit: u,
          distKm,
          profile,
          useWaypoint,
          speedKmh,
          apogeeKm,
          flightTicks,
        });
      }

      // Regional / Zero-Map-Launcher Fallback (supports empty launcherIds: [] AND regional SRBM / Nuclear 1-click strikes!)
      if (eligible.length === 0) {
        const canFireRegionalNuclear = cmd.warhead === "NUCLEAR" && nation.nuclearWarheads > 0;
        const canFireRegionalConv =
          cmd.warhead === "CONVENTIONAL" && (reg.SRBM > 0 || reg.PLANES > 0 || reg.DRONES > 0);

        if (!canFireRegionalNuclear && !canFireRegionalConv) {
          return false;
        }

        const maxRegionalRangeKm =
          canFireRegionalNuclear || reg.SRBM > 0
            ? 13500
            : reg.PLANES > 0
              ? 1350 + (hasCcaT3 ? 350 : 0)
              : 750;

        // Find nearest controlled city or living Ship within range of targetPos
        let bestOriginPos: GeoPoint | undefined;
        let bestDistKm = maxRegionalRangeKm;

        for (const c of Object.values(state.cities)) {
          if (c.controllerId !== actorId || c.nodeHealth < 0.1) continue;
          if (
            cmd.warhead === "CONVENTIONAL" &&
            !canEngageAtPoint(state, actorId, targetNationId, c.pos, targetPos)
          ) {
            continue;
          }
          const d = haversineKm(c.pos, targetPos);
          if (d <= bestDistKm) {
            bestDistKm = d;
            bestOriginPos = c.pos;
          }
        }
        for (const u of Object.values(state.units)) {
          if (u.nationId !== actorId || u.hp <= 0 || u.type !== "CARRIER_GROUP") continue;
          if (
            cmd.warhead === "CONVENTIONAL" &&
            !canEngageAtPoint(state, actorId, targetNationId, u.pos, targetPos)
          ) {
            continue;
          }
          const d = haversineKm(u.pos, targetPos);
          if (d <= bestDistKm) {
            bestDistKm = d;
            bestOriginPos = u.pos;
          }
        }
        if (!bestOriginPos) return false;

        const profile: "CRUISE" | "BALLISTIC" | "HYPERSONIC" = hasHypersonicsT2
          ? "HYPERSONIC"
          : canFireRegionalNuclear || reg.SRBM > 0
            ? "BALLISTIC"
            : "CRUISE";

        const useWaypoint = Boolean(cmd.waypoint && profile === "CRUISE");
        const distKm =
          useWaypoint && cmd.waypoint
            ? haversineKm(bestOriginPos, cmd.waypoint) + haversineKm(cmd.waypoint, targetPos)
            : bestDistKm;

        const speedKmh =
          profile === "HYPERSONIC" ? 9240 : profile === "BALLISTIC" ? 4200 : 1200;
        const apogeeKm =
          profile === "HYPERSONIC"
            ? clamp(distKm * 0.035, 65, 240)
            : profile === "BALLISTIC"
              ? clamp(distKm * 0.14, 180, 1150)
              : 10;

        const maxTubes = canFireRegionalNuclear
          ? Math.min(12, nation.nuclearWarheads)
          : Math.max(2, reg.SRBM * 2 + reg.PLANES + reg.DRONES);
        const salvoCount = clamp(Math.floor(cmd.salvoSize), 1, Math.min(16, maxTubes));
        const isMirvCapable = hasMirvT4 && (canFireRegionalNuclear || reg.SRBM > 0);

        for (let t = 0; t < salvoCount; t++) {
          if (cmd.warhead === "NUCLEAR" && nation.nuclearWarheads <= 0) break;
          const tubeDelay = cmd.synchronizeToT ? 0 : Math.floor(t / 2);
          const warheadSplits =
            isMirvCapable && (cmd.warhead === "CONVENTIONAL" || nation.nuclearWarheads >= 2)
              ? 2
              : 1;

          for (let w = 0; w < warheadSplits; w++) {
            if (cmd.warhead === "NUCLEAR") {
              if (nation.nuclearWarheads <= 0) break;
              nation.nuclearWarheads -= 1;
            }
            const aimPos =
              w === 0 && t === 0
                ? targetPos
                : destinationGeo(
                    targetPos,
                    nextRandom(state.rngState) * Math.PI * 2,
                    w > 0 ? 14 : 6,
                  );

            const strikeId = nextStrikeId(state);
            state.strikes[strikeId] = {
              id: strikeId,
              actorId,
              targetNationId,
              launcherId: `reg_cmd_${actorId}`,
              origin: { ...bestOriginPos },
              waypoint:
                useWaypoint && cmd.waypoint
                  ? { lon: normalizeLon(cmd.waypoint.lon), lat: clampLat(cmd.waypoint.lat) }
                  : undefined,
              target: { lon: aimPos.lon, lat: aimPos.lat },
              currentPos: { ...bestOriginPos },
              profile,
              warhead: cmd.warhead,
              speedKmh,
              apogeeKm,
              progress: 0,
              launchDelayTicks: tubeDelay,
              evasion: profile === "HYPERSONIC" ? 0.12 : hasCcaT3 && profile === "CRUISE" ? 0.35 : 0.08,
            };
          }

          if (isMirvCapable) {
            const decoyAim = destinationGeo(
              targetPos,
              nextRandom(state.rngState) * Math.PI * 2,
              20,
            );
            const decoyId = nextStrikeId(state);
            state.strikes[decoyId] = {
              id: decoyId,
              actorId,
              targetNationId,
              launcherId: `reg_cmd_${actorId}`,
              origin: { ...bestOriginPos },
              target: { lon: decoyAim.lon, lat: decoyAim.lat },
              currentPos: { ...bestOriginPos },
              profile,
              warhead: "CONVENTIONAL",
              speedKmh,
              apogeeKm,
              progress: 0,
              launchDelayTicks: tubeDelay,
              evasion: 0.05,
              isDecoy: true,
            };
          }
        }

        if (cmd.warhead === "NUCLEAR") {
          state.worldFlags.nuclear_used = true;
          state.defcon = 1;
          nation.defcon = 1;
          state.globalEscalation = 100;
          ensureDeclaredWar(state, actorId, targetNationId, actorId);
        }
        return true;
      }

      const requestedTubes = Math.max(eligible.length, clamp(Math.floor(cmd.salvoSize), 1, 32));
      const tubesPerLauncher = new Array<number>(eligible.length).fill(0);
      let allocated = 0;

      for (let pass = 0; pass < 16 && allocated < requestedTubes; pass++) {
        let addedInPass = false;
        for (let i = 0; i < eligible.length && allocated < requestedTubes; i++) {
          if (tubesPerLauncher[i] < eligible[i].unit.magazine) {
            if (cmd.warhead === "NUCLEAR" && allocated >= nation.nuclearWarheads) break;
            tubesPerLauncher[i] += 1;
            allocated += 1;
            addedInPass = true;
          }
        }
        if (!addedInPass) break;
      }

      if (allocated === 0) return false;

      const maxFlightTicks = cmd.synchronizeToT
        ? Math.max(...eligible.filter((_, i) => tubesPerLauncher[i] > 0).map((e) => e.flightTicks))
        : 0;

      const resolvedEnemyId = targetNationId;

      for (let i = 0; i < eligible.length; i++) {
        const tubes = tubesPerLauncher[i];
        if (tubes <= 0) continue;
        const entry = eligible[i];
        const launcher = entry.unit;

        if (launcher.type === "MISSILE_SUB") {
          launcher.revealUntilTick = Math.max(launcher.revealUntilTick, state.tick + 12);
        }

        const baseDelay = cmd.synchronizeToT
          ? Math.max(0, maxFlightTicks - entry.flightTicks)
          : 0;

        for (let t = 0; t < tubes; t++) {
          if (launcher.magazine <= 0) break;
          if (cmd.warhead === "NUCLEAR" && nation.nuclearWarheads <= 0) break;

          launcher.magazine -= 1;
          const tubeDelay = baseDelay + (cmd.synchronizeToT ? 0 : Math.floor(t / 2));

          const isMirvCapable =
            hasMirvT4 && (launcher.type === "MISSILE_COMPLEX" || launcher.type === "MISSILE_SUB");
          const warheadSplits =
            isMirvCapable && (cmd.warhead === "CONVENTIONAL" || nation.nuclearWarheads >= 2)
              ? 2
              : 1;

          for (let w = 0; w < warheadSplits; w++) {
            if (cmd.warhead === "NUCLEAR") {
              if (nation.nuclearWarheads <= 0) break;
              nation.nuclearWarheads -= 1;
            }

            const aimPos =
              w === 0 && t === 0
                ? targetPos
                : destinationGeo(
                    targetPos,
                    nextRandom(state.rngState) * Math.PI * 2,
                    w > 0 ? 14 : 6,
                  );

            const evasion =
              launcher.type === "STRIKE_WING" && hasCcaT3
                ? 0.4
                : entry.profile === "HYPERSONIC"
                  ? 0.12
                  : 0.08;

            const strikeId = nextStrikeId(state);
            state.strikes[strikeId] = {
              id: strikeId,
              actorId,
              targetNationId: resolvedEnemyId,
              launcherId: launcher.id,
              origin: { ...launcher.pos },
              waypoint:
                entry.useWaypoint && cmd.waypoint
                  ? { lon: normalizeLon(cmd.waypoint.lon), lat: clampLat(cmd.waypoint.lat) }
                  : undefined,
              target: { lon: aimPos.lon, lat: aimPos.lat },
              currentPos: { ...launcher.pos },
              profile: entry.profile,
              warhead: cmd.warhead,
              speedKmh: entry.speedKmh,
              apogeeKm: entry.apogeeKm,
              progress: 0,
              launchDelayTicks: tubeDelay,
              evasion,
            };
          }

          if (isMirvCapable) {
            const decoyAim = destinationGeo(
              targetPos,
              nextRandom(state.rngState) * Math.PI * 2,
              20,
            );
            const decoyId = nextStrikeId(state);
            state.strikes[decoyId] = {
              id: decoyId,
              actorId,
              targetNationId: resolvedEnemyId,
              launcherId: launcher.id,
              origin: { ...launcher.pos },
              target: { lon: decoyAim.lon, lat: decoyAim.lat },
              currentPos: { ...launcher.pos },
              profile: entry.profile,
              warhead: "CONVENTIONAL",
              speedKmh: entry.speedKmh,
              apogeeKm: entry.apogeeKm,
              progress: 0,
              launchDelayTicks: tubeDelay,
              evasion: 0.05,
              isDecoy: true,
            };
          }
        }
      }

      if (cmd.warhead === "NUCLEAR") {
        state.worldFlags.nuclear_used = true;
        state.defcon = 1;
        nation.defcon = 1;
        state.globalEscalation = 100;
        ensureDeclaredWar(state, actorId, resolvedEnemyId, actorId);
      }

      return true;
    }

    case "CAST_CYBER": {
      const spec = CYBER_ABILITIES[cmd.ability];
      if (!spec) return false;
      if (state.defcon > spec.minDefcon) return false;
      if (spec.requiredTech && !hasTech(nation, spec.requiredTech)) return false;
      if (nation.cyberBandwidth < spec.costBandwidth) return false;
      const readyAt = nation.cyberCooldowns[cmd.ability] ?? 0;
      if (readyAt > state.tick) return false;

      const center: GeoPoint = {
        lon: normalizeLon(cmd.target.lon),
        lat: clampLat(cmd.target.lat),
      };
      const endPos: GeoPoint | undefined = cmd.endPos
        ? { lon: normalizeLon(cmd.endPos.lon), lat: clampLat(cmd.endPos.lat) }
        : undefined;

      let radiusKm = spec.radiusKm;
      let cooldownTicks = spec.cooldownTicks;
      let durationTicks = spec.durationTicks;
      if (cmd.ability === "SAT_RECON" && hasTech(nation, "CYBER_T3")) {
        radiusKm = Math.round(radiusKm * 1.6);
        cooldownTicks = Math.round(cooldownTicks * 0.7);
      } else if (cmd.ability === "CYBER_BLACKOUT" && hasTech(nation, "CYBER_T4")) {
        radiusKm = 950;
        durationTicks = 192; // 24 days!
      }

      let targetNationId: NationId | undefined =
        cmd.targetNationId ?? resolveTargetNationAt(state, actorId, center);

      if (cmd.ability !== "SAT_RECON") {
        // Offensive cyber (GPS_JAM, GHOST_SALVO, CYBER_BLACKOUT) requires an engageable conflict target in range (full war or Conflict Zone AoE)!
        if (cmd.targetNationId && !areHostileOrAtWar(state, actorId, cmd.targetNationId)) {
          return false;
        }

        let warEnemyInRange: NationId | undefined =
          cmd.targetNationId && areHostileOrAtWar(state, actorId, cmd.targetNationId)
            ? cmd.targetNationId
            : undefined;
        let hasWarAssetInRange = false;

        const centerCountry = getCountryAtPoint(center);
        const centerCtrl = centerCountry
          ? (getTerritoryControllerAt(state, center) ?? centerCountry)
          : undefined;
        if (centerCtrl && canEngageAtPoint(state, actorId, centerCtrl, center)) {
          if (!warEnemyInRange || warEnemyInRange === centerCtrl) {
            warEnemyInRange = centerCtrl;
            hasWarAssetInRange = true;
          }
        } else if (centerCountry && canEngageAtPoint(state, actorId, centerCountry, center)) {
          if (!warEnemyInRange || warEnemyInRange === centerCountry) {
            warEnemyInRange = centerCountry;
            hasWarAssetInRange = true;
          }
        }

        if (!hasWarAssetInRange) {
          for (const u of Object.values(state.units)) {
            if (!canEngageAtPoint(state, actorId, u.nationId, center, u.pos)) continue;
            if (warEnemyInRange && u.nationId !== warEnemyInRange) continue;
            if (haversineKm(center, u.pos) <= radiusKm) {
              warEnemyInRange = u.nationId;
              hasWarAssetInRange = true;
              break;
            }
          }
        }

        if (!hasWarAssetInRange) {
          for (const city of Object.values(state.cities)) {
            if (!canEngageAtPoint(state, actorId, city.controllerId, center, city.pos)) continue;
            if (warEnemyInRange && city.controllerId !== warEnemyInRange) continue;
            if (haversineKm(center, city.pos) <= radiusKm) {
              warEnemyInRange = city.controllerId;
              hasWarAssetInRange = true;
              break;
            }
          }
        }

        if (
          !hasWarAssetInRange ||
          !warEnemyInRange ||
          !areHostileOrAtWar(state, actorId, warEnemyInRange)
        ) {
          return false;
        }

        targetNationId = warEnemyInRange;
        const targetNation = state.nations[targetNationId];
        if (targetNation && targetNation.firewallImmunityUntilTick > state.tick) {
          return false;
        }
      }

      nation.cyberBandwidth = clamp(nation.cyberBandwidth - spec.costBandwidth, 0, 100);
      nation.cyberCooldowns[cmd.ability] = state.tick + cooldownTicks;

      const expiresAtTick = state.tick + durationTicks;
      let cybSeq = state.cyberEffects.length + 1;
      let cybId = `cyb_${state.tick}_${cybSeq}`;
      while (state.cyberEffects.some((e) => e.id === cybId)) {
        cybSeq += 1;
        cybId = `cyb_${state.tick}_${cybSeq}`;
      }

      state.cyberEffects.push({
        id: cybId,
        ability: cmd.ability,
        actorId,
        targetNationId,
        center,
        endPos,
        radiusKm,
        expiresAtTick,
      });

      if (cmd.ability === "SAT_RECON") {
        for (const u of Object.values(state.units)) {
          if (areAllied(state, actorId, u.nationId)) continue;
          const d = endPos
            ? distanceToSegmentGeoKm(u.pos, center, endPos)
            : haversineKm(u.pos, center);
          if (d <= radiusKm) {
            u.revealUntilTick = Math.max(u.revealUntilTick, expiresAtTick);
          }
        }
      } else if (cmd.ability === "GHOST_SALVO") {
        // Inject 5 phantom decoy missile tracks toward target sector
        let originPos: GeoPoint | undefined;
        let bestOriginDist = Infinity;
        for (const u of Object.values(state.units)) {
          if (u.nationId !== actorId) continue;
          if (
            u.type === "MISSILE_COMPLEX" ||
            u.type === "STRIKE_WING" ||
            u.type === "CARRIER_GROUP" ||
            u.type === "OTH_RADAR"
          ) {
            const d = haversineKm(u.pos, center);
            if (d < bestOriginDist) {
              bestOriginDist = d;
              originPos = u.pos;
            }
          }
        }
        if (!originPos) {
          const cap = Object.values(state.cities).find(
            (c) => c.controllerId === actorId && c.isCapital,
          );
          originPos = cap ? cap.pos : destinationGeo(center, 0, 1100);
        }

        const ghostProfile = hasTech(nation, "HYPERSONICS_T2") ? "HYPERSONIC" : "BALLISTIC";
        const ghostSpeed = ghostProfile === "HYPERSONIC" ? 9240 : 4200;
        const ghostDist = haversineKm(originPos, center);
        const ghostApogee =
          ghostProfile === "HYPERSONIC"
            ? clamp(ghostDist * 0.035, 65, 220)
            : clamp(ghostDist * 0.14, 180, 950);

        for (let g = 0; g < 5; g++) {
          const scatter = destinationGeo(
            center,
            (g / 5) * Math.PI * 2 + nextRandom(state.rngState) * 0.4,
            18 + nextRandom(state.rngState) * 32,
          );
          const sid = nextStrikeId(state);
          state.strikes[sid] = {
            id: sid,
            actorId,
            targetNationId: targetNationId ?? "",
            launcherId: `ghost_${actorId}`,
            origin: { ...originPos },
            target: scatter,
            currentPos: { ...originPos },
            profile: ghostProfile,
            warhead: "CONVENTIONAL",
            speedKmh: ghostSpeed,
            apogeeKm: ghostApogee,
            progress: 0,
            launchDelayTicks: g % 2,
            evasion: 0.04,
            isDecoy: true,
          };
        }
      } else if (cmd.ability === "CYBER_BLACKOUT") {
        if (targetNationId && state.nations[targetNationId]) {
          state.nations[targetNationId].firewallImmunityUntilTick = Math.max(
            state.nations[targetNationId].firewallImmunityUntilTick,
            state.tick + 40,
          );
        }
        for (const u of Object.values(state.units)) {
          if (!canEngageAtPoint(state, actorId, u.nationId, center, u.pos) || u.hp <= 0) continue;
          if (haversineKm(center, u.pos) <= radiusKm) {
            u.org = Math.max(12, u.org - 22);
          }
        }
        for (const city of Object.values(state.cities)) {
          if (!canEngageAtPoint(state, actorId, city.controllerId, center, city.pos)) continue;
          if (haversineKm(center, city.pos) <= radiusKm) {
            city.supplyDamage = clamp(city.supplyDamage + 0.35, 0, 1.0);
          }
        }
        pushNews(
          state,
          "CONFLICT",
          `CYBER BLACKOUT: ${nation.name} paralyzes air defenses, radar links & power grids across ${state.nations[targetNationId ?? ""]?.name ?? "enemy"} front!`,
          center,
          actorId,
        );
        state.globalEscalation = clamp(state.globalEscalation + 2.0, 0, 100);
      }

      return true;
    }

    case "QUEUE_PRODUCTION": {
      const bp = UNIT_BLUEPRINTS[cmd.unitType];
      if (!bp) return false;
      if (bp.domain === "NAVAL" && !isNationCoastal(actorId)) return false;
      if (bp.requiredTech && !hasTech(nation, bp.requiredTech)) return false;
      if (nation.productionQueue.length >= 24) return false;

      const hasControlledCity = Object.values(state.cities).some(
        (c) => c.controllerId === actorId,
      );
      if (!hasControlledCity) return false;

      const requestedCity = cmd.deployCityId ? state.cities[cmd.deployCityId] : undefined;
      const deployCityId: CityId =
        requestedCity && requestedCity.controllerId === actorId
          ? requestedCity.id
          : "__SPAWN__";

      let totalIC = bp.costMilIC;
      if (cmd.unitType === "DRONE_SWARM" && hasTech(nation, "DRONES_T1")) {
        totalIC = Number((totalIC * 0.8).toFixed(2));
      }

      const qty = clamp(Math.floor(cmd.quantity), 1, 10);
      for (let i = 0; i < qty && nation.productionQueue.length < 24; i++) {
        const itemId = `pq_${actorId}_${state.tick}_${nation.productionQueue.length + 1}_${i}`;
        nation.productionQueue.push({
          id: itemId,
          unitType: cmd.unitType,
          progressIC: 0,
          totalIC,
          deployCityId,
        });
      }
      return true;
    }

    case "SET_SPAWN_POINT": {
      const rawPt: GeoPoint = {
        lon: normalizeLon(cmd.pos.lon),
        lat: clampLat(cmd.pos.lat),
      };
      // Must land on territory controlled by actorId (own sovereign or occupied/puppet territory, never enemy!)
      let chosenPt: GeoPoint | null = null;
      if (isPointOnLand(rawPt)) {
        const ctrl = getTerritoryControllerAt(state, rawPt) ?? getCountryAtPoint(rawPt);
        if (ctrl === actorId || (ctrl && state.nations[ctrl]?.puppetOf === actorId)) {
          chosenPt = rawPt;
        }
      }
      if (!chosenPt) {
        const snapped = snapToNearestPermittedLand(state, actorId, rawPt, 8);
        if (snapped) {
          const ctrl = getTerritoryControllerAt(state, snapped.point) ?? getCountryAtPoint(snapped.point);
          if (ctrl === actorId || (ctrl && state.nations[ctrl]?.puppetOf === actorId)) {
            chosenPt = { lon: snapped.point.lon, lat: snapped.point.lat };
          }
        }
      }
      if (!chosenPt) return false;

      let closestCity: CityState | undefined;
      let closestDist = Infinity;
      for (const c of Object.values(state.cities)) {
        if (c.controllerId !== actorId && state.nations[c.controllerId]?.puppetOf !== actorId) {
          continue;
        }
        const d = haversineKm(chosenPt, c.pos);
        if (d < closestDist) {
          closestDist = d;
          closestCity = c;
        }
      }

      const latTag = `${Math.abs(chosenPt.lat).toFixed(1)}°${chosenPt.lat >= 0 ? "N" : "S"}`;
      const lonTag = `${Math.abs(chosenPt.lon).toFixed(1)}°${chosenPt.lon >= 0 ? "E" : "W"}`;
      nation.spawnPoint = chosenPt;
      nation.spawnLabel =
        closestCity && closestDist <= 55
          ? closestCity.name
          : closestCity && closestDist <= 220
            ? `Near ${closestCity.name}`
            : `${latTag} ${lonTag}`;
      return true;
    }

    case "BUILD_NUCLEAR_WARHEAD": {
      if (!canNationBuildNuclearWarheads(nation)) return false;
      nation.warheadQueue ??= [];
      if (nation.warheadQueue.length >= 6) return false;

      const qty = clamp(Math.floor(cmd.quantity ?? 1), 1, 4);
      let queued = 0;
      for (let i = 0; i < qty && nation.warheadQueue.length < 6; i++) {
        // Strictly require cash on hand ($45B) — no infinite warhead queueing at $0!
        if (nation.treasuryB < WARHEAD_BUILD_COST_B) {
          break;
        }
        if (nation.resourceShortage.MIN > 0.6 || nation.resourceShortage.CHIP > 0.6) {
          break;
        }

        nation.treasuryB = Math.round((nation.treasuryB - WARHEAD_BUILD_COST_B) * 100) / 100;

        nation.stockpile.MIN = Math.max(
          0,
          Math.round((nation.stockpile.MIN - WARHEAD_BUILD_MIN) * 100) / 100,
        );
        nation.stockpile.CHIP = Math.max(
          0,
          Math.round((nation.stockpile.CHIP - WARHEAD_BUILD_CHIP) * 100) / 100,
        );

        const itemId = `wh_${actorId}_${state.tick}_${nation.warheadQueue.length + 1}_${i}`;
        nation.warheadQueue.push({
          id: itemId,
          progressIC: 0,
          totalIC: WARHEAD_BUILD_MIL_IC,
        });
        queued += 1;
      }
      return queued > 0;
    }

    case "LAUNCH_SATELLITE": {
      nation.satellites ??= { ISR: 0, GPS: 0, SBIRS: 0 };
      const cur = nation.satellites[cmd.kind] ?? 0;
      if (cur >= SATELLITE_MAX_PER_KIND) return false;
      if (nation.treasuryB < SATELLITE_COST_B) return false;
      if (nation.cyberBandwidth < SATELLITE_COST_BW) return false;
      if ((nation.cyberCooldowns.SAT_LAUNCH ?? 0) > state.tick) return false;

      nation.treasuryB = Math.round((nation.treasuryB - SATELLITE_COST_B) * 100) / 100;
      nation.stockpile.CHIP = Math.max(
        0,
        Math.round((nation.stockpile.CHIP - SATELLITE_COST_CHIP) * 100) / 100,
      );
      nation.cyberBandwidth = clamp(nation.cyberBandwidth - SATELLITE_COST_BW, 0, 100);
      nation.cyberCooldowns.SAT_LAUNCH = state.tick + 8 * 15; // 15-day launch pad turnaround
      nation.satellites[cmd.kind] = cur + 1;

      const satLabel =
        cmd.kind === "ISR"
          ? "Orbital Recon Constellation"
          : cmd.kind === "GPS"
            ? "Precision GPS Targeting Mesh"
            : "SBIRS Missile-Warning Satellite";
      pushNews(
        state,
        "WIRE",
        `ORBITAL LAUNCH: ${nation.name} deploys ${satLabel} (${nation.satellites[cmd.kind]}/${SATELLITE_MAX_PER_KIND}).`,
        undefined,
        actorId,
      );
      return true;
    }

    case "EXEC_CYBER_OP": {
      const check = checkStrategicCyberOpEligibility(state, actorId, cmd.targetNationId, cmd.op);
      if (!check.ok) return false;
      const target = state.nations[cmd.targetNationId];
      if (!target) return false;

      if (cmd.op === "SIPHON_FUNDS") {
        nation.cyberBandwidth = clamp(nation.cyberBandwidth - check.costBw, 0, 100);
        nation.cyberCooldowns.SIPHON_FUNDS = state.tick + 8 * 35; // 35d cooldown

        const rawSteal = Math.max(12, Math.min(45, Math.round(target.treasuryB * 0.14 + target.gdpB * 0.004)));
        const actualFromCash = Math.min(target.treasuryB, rawSteal);
        target.treasuryB = Math.max(0, Math.round((target.treasuryB - actualFromCash) * 100) / 100);
        if (rawSteal > actualFromCash) {
          target.debtB = Math.round((target.debtB + (rawSteal - actualFromCash)) * 100) / 100;
        }
        target.inflation = clamp(target.inflation + 0.015, -0.02, 0.9);
        target.flags.cyber_tax_drag = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 30,
        };
        nation.treasuryB = Math.round((nation.treasuryB + rawSteal) * 100) / 100;

        pushNews(
          state,
          "MARKET",
          `CYBER HEIST: State hackers siphon $${rawSteal}B from ${target.name} financial clearing and disrupt tax systems!`,
          undefined,
          actorId,
        );
        return true;
      }

      if (cmd.op === "STUXNET_SABOTAGE") {
        nation.cyberBandwidth = clamp(nation.cyberBandwidth - check.costBw, 0, 100);
        nation.cyberCooldowns.STUXNET_SABOTAGE = state.tick + 8 * 45; // 45d cooldown

        target.flags.cyber_sabotaged = {
          value: true,
          setOnDay: state.day,
          expiresOnDay: state.day + 45,
        };
        if (target.activeResearch) {
          target.activeResearch.progressRD = Math.max(
            0,
            target.activeResearch.progressRD - target.activeResearch.totalRD * 0.22,
          );
        }
        if (target.warheadQueue && target.warheadQueue.length > 0) {
          target.warheadQueue[0].progressIC = Math.max(
            0,
            target.warheadQueue[0].progressIC - target.warheadQueue[0].totalIC * 0.25,
          );
        }

        pushNews(
          state,
          "WIRE",
          `STUXNET SABOTAGE: Zero-day industrial malware cripples ${target.name} defense factories, R&D labs & centrifuges for 45 days!`,
          undefined,
          actorId,
        );
        return true;
      }

      if (cmd.op === "ASAT_STRIKE") {
        target.satellites ??= { ISR: 0, GPS: 0, SBIRS: 0 };
        const hitKind: "SBIRS" | "GPS" | "ISR" | null =
          target.satellites.SBIRS > 0
            ? "SBIRS"
            : target.satellites.GPS > 0
              ? "GPS"
              : target.satellites.ISR > 0
                ? "ISR"
                : null;
        if (!hitKind) return false;

        nation.cyberBandwidth = clamp(nation.cyberBandwidth - check.costBw, 0, 100);
        nation.cyberCooldowns.ASAT_STRIKE = state.tick + 8 * 45;
        target.satellites[hitKind] = Math.max(0, target.satellites[hitKind] - 1);
        state.globalEscalation = clamp(state.globalEscalation + 4, 0, 100);

        pushNews(
          state,
          "CONFLICT",
          `ASAT INTERCEPT: ${nation.name} direct-ascent kill vehicle destroys ${target.name} ${hitKind} satellite in low-Earth orbit!`,
          undefined,
          actorId,
        );
        return true;
      }

      return false;
    }

    case "CANCEL_NUCLEAR_WARHEAD": {
      if (!nation.warheadQueue || nation.warheadQueue.length === 0) return false;
      const idx = cmd.itemId
        ? nation.warheadQueue.findIndex((w) => w.id === cmd.itemId)
        : nation.warheadQueue.length - 1;
      if (idx < 0) return false;
      const removed = nation.warheadQueue[idx];
      nation.warheadQueue.splice(idx, 1);
      if (removed.progressIC / Math.max(1, removed.totalIC) < 0.5) {
        nation.treasuryB = Math.round((nation.treasuryB + WARHEAD_BUILD_COST_B * 0.5) * 100) / 100;
      }
      return true;
    }

    case "CANCEL_PRODUCTION": {
      const idx = nation.productionQueue.findIndex((item) => item.id === cmd.queueItemId);
      if (idx < 0) return false;
      nation.productionQueue.splice(idx, 1);
      return true;
    }

    case "START_TECH": {
      const tech = TECH_BY_ID[cmd.techId];
      if (!tech) return false;
      if (nation.researchedTechs.includes(tech.id)) return false;
      if (nation.activeResearch?.techId === tech.id) return false;

      if (tech.tier > 1) {
        const prereqId = `${tech.track}_T${tech.tier - 1}`;
        if (!nation.researchedTechs.includes(prereqId)) {
          return false;
        }
      }

      nation.activeResearch = {
        techId: tech.id,
        progressRD: 0,
        totalRD: tech.costRD,
      };
      return true;
    }

    default:
      return false;
  }
}
