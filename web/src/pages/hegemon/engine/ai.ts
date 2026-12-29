import {
  CYBER_ABILITIES,
  TECH_CATALOG,
  UNIT_BLUEPRINTS,
} from "../data/scenario-2024";
import { evaluateTradeDeals } from "./ai-trade";
import {
  areAtFullWar,
  areHostileOrAtWar,
  areInHostilities,
  canEngageAtPoint,
  canEnterHostileLandAtPoint,
  checkEscalateToTotalWar,
  checkNationDefconEligibility,
  getNationDefcon,
  getNationDynamicNeighbors,
  getNationWarLossStatus,
  getWorldHighestNuclearDefcon,
  hasNuclearArsenal,
  isInConflictZoneAoE,
} from "./conflict";
import { bearingRad, clamp, destinationGeo, fastTangentKm, haversineKm, slerpGeo } from "./geo";
import {
  canLandUnitEnterPoint,
  computeAmphibiousPath,
  computeLandPath,
  getCountryAtPoint,
  getOceanBasinAt,
  isNationCoastal,
  isPointOnLand,
  snapToNearestOcean,
  snapToNearestPermittedLand,
} from "./nav";
import { withStableBorders } from "./stable-borders";
import type {
  AIDoctrineArchetype,
  CityState,
  CyberAbilityId,
  GameCommand,
  GameState,
  GeoPoint,
  MobilizationTier,
  NationId,
  NationState,
  TechDefinition,
  TechTrackId,
  UnitState,
  UnitType,
} from "./types";
import { areAllied, createDetector, findFallbackPath } from "./warfare";

export interface ScheduledAICommand {
  actorId: NationId;
  command: GameCommand;
}

const DOCTRINE_TRACK_WEIGHTS: Readonly<Record<AIDoctrineArchetype, Readonly<Record<TechTrackId, number>>>> = {
  HEGEMON_EXPEDITIONARY: {
    AI_CHIPS: 1.35,
    HYPERSONICS: 1.25,
    LOGISTICS: 1.2,
    CYBER: 1.1,
    DRONES: 1.0,
  },
  FORTRESS_DETERRENCE: {
    HYPERSONICS: 1.4,
    CYBER: 1.2,
    LOGISTICS: 1.15,
    DRONES: 1.1,
    AI_CHIPS: 1.0,
  },
  ASYMMETRIC_DENIAL: {
    DRONES: 1.45,
    CYBER: 1.3,
    HYPERSONICS: 1.15,
    AI_CHIPS: 1.05,
    LOGISTICS: 0.95,
  },
  ECONOMIC_TECHNOCRAT: {
    AI_CHIPS: 1.5,
    LOGISTICS: 1.25,
    CYBER: 1.15,
    DRONES: 1.0,
    HYPERSONICS: 0.9,
  },
  OPPORTUNIST_REGIONAL: {
    DRONES: 1.35,
    LOGISTICS: 1.2,
    HYPERSONICS: 1.15,
    CYBER: 1.05,
    AI_CHIPS: 0.95,
  },
};

const DOCTRINE_UNIT_MIX: Readonly<
  Record<
    AIDoctrineArchetype,
    Readonly<
      Record<
        | "MECH_ARMOR"
        | "SPEC_OPS"
        | "CARRIER_GROUP"
        | "SAM_ABM"
        | "DRONE_SWARM"
        | "STRIKE_WING"
        | "MISSILE_COMPLEX",
        number
      >
    >
  >
> = {
  HEGEMON_EXPEDITIONARY: {
    MECH_ARMOR: 0.22,
    SPEC_OPS: 0.1,
    CARRIER_GROUP: 0.1,
    STRIKE_WING: 0.22,
    SAM_ABM: 0.14,
    DRONE_SWARM: 0.12,
    MISSILE_COMPLEX: 0.1,
  },
  FORTRESS_DETERRENCE: {
    MECH_ARMOR: 0.25,
    SPEC_OPS: 0.1,
    CARRIER_GROUP: 0.03,
    SAM_ABM: 0.24,
    MISSILE_COMPLEX: 0.14,
    DRONE_SWARM: 0.14,
    STRIKE_WING: 0.1,
  },
  ASYMMETRIC_DENIAL: {
    DRONE_SWARM: 0.3,
    SAM_ABM: 0.22,
    MECH_ARMOR: 0.18,
    SPEC_OPS: 0.14,
    CARRIER_GROUP: 0.0,
    MISSILE_COMPLEX: 0.09,
    STRIKE_WING: 0.07,
  },
  ECONOMIC_TECHNOCRAT: {
    SAM_ABM: 0.26,
    STRIKE_WING: 0.22,
    MECH_ARMOR: 0.2,
    SPEC_OPS: 0.1,
    CARRIER_GROUP: 0.04,
    DRONE_SWARM: 0.13,
    MISSILE_COMPLEX: 0.05,
  },
  OPPORTUNIST_REGIONAL: {
    MECH_ARMOR: 0.28,
    SPEC_OPS: 0.13,
    CARRIER_GROUP: 0.03,
    DRONE_SWARM: 0.23,
    STRIKE_WING: 0.13,
    SAM_ABM: 0.12,
    MISSILE_COMPLEX: 0.08,
  },
};

/** Pure deterministic 0..1 pseudo-random value without mutating lockstep simulation RNG. */
function deterministicRoll(tick: number, nationId: NationId, salt: number): number {
  let h = (0x811c9dc5 ^ tick ^ Math.imul(salt, 0x9e3779b9)) >>> 0;
  for (let i = 0; i < nationId.length; i++) {
    h ^= nationId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

function hasTech(nation: NationState, techId: string): boolean {
  return nation.researchedTechs.includes(techId);
}

interface WorldIndex {
  readonly unitsByNation: Map<NationId, UnitState[]>;
  readonly citiesByController: Map<NationId, CityState[]>;
  readonly coreCitiesByCountry: Map<NationId, CityState[]>;
  readonly warsByNation: Map<NationId, NationId[]>;
  readonly fullWarsByNation: Map<NationId, NationId[]>;
  readonly militaryStrengthByNation: Map<NationId, number>;
}

function buildWorldIndex(state: GameState, sortedNationIds: readonly NationId[]): WorldIndex {
  const unitsByNation = new Map<NationId, UnitState[]>();
  const citiesByController = new Map<NationId, CityState[]>();
  const coreCitiesByCountry = new Map<NationId, CityState[]>();
  const warsByNation = new Map<NationId, NationId[]>();
  const fullWarsByNation = new Map<NationId, NationId[]>();
  const militaryStrengthByNation = new Map<NationId, number>();

  for (const u of Object.values(state.units)) {
    let list = unitsByNation.get(u.nationId);
    if (!list) {
      list = [];
      unitsByNation.set(u.nationId, list);
    }
    list.push(u);

    const bp = UNIT_BLUEPRINTS[u.type];
    const unitPower =
      (bp.attack + bp.defense + bp.costMilIC * 0.5) *
      (0.4 + 0.6 * (u.hp / Math.max(1, u.maxHp)));
    militaryStrengthByNation.set(
      u.nationId,
      (militaryStrengthByNation.get(u.nationId) ?? 0) + unitPower,
    );
  }

  for (const c of Object.values(state.cities)) {
    let ctrlList = citiesByController.get(c.controllerId);
    if (!ctrlList) {
      ctrlList = [];
      citiesByController.set(c.controllerId, ctrlList);
    }
    ctrlList.push(c);

    let coreList = coreCitiesByCountry.get(c.countryId);
    if (!coreList) {
      coreList = [];
      coreCitiesByCountry.set(c.countryId, coreList);
    }
    coreList.push(c);
  }

  const addPair = (map: Map<NationId, NationId[]>, a: NationId, b: NationId) => {
    let listA = map.get(a);
    if (!listA) {
      listA = [];
      map.set(a, listA);
    }
    if (!listA.includes(b)) listA.push(b);

    let listB = map.get(b);
    if (!listB) {
      listB = [];
      map.set(b, listB);
    }
    if (!listB.includes(a)) listB.push(a);
  };

  for (let i = 0; i < sortedNationIds.length; i++) {
    const id = sortedNationIds[i];
    const nat = state.nations[id];
    if (!nat || !nat.alive) continue;
    const reg = nat.regional;
    if (reg) {
      const regPower =
        reg.DRONES * 22 + reg.PLANES * 44 + reg.AIR_DEFENSE * 36 + reg.SRBM * 50;
      if (regPower > 0) {
        militaryStrengthByNation.set(
          id,
          (militaryStrengthByNation.get(id) ?? 0) + regPower,
        );
      }
    }
    for (const [peerId, edge] of Object.entries(nat.relations)) {
      if (!state.nations[peerId]?.alive) continue;
      if (edge.stance === "DECLARED_WAR" || edge.stance === "PROXY_HOSTILITY") {
        addPair(warsByNation, id, peerId);
        if (edge.stance === "DECLARED_WAR") {
          addPair(fullWarsByNation, id, peerId);
        }
      }
    }
  }

  return {
    unitsByNation,
    citiesByController,
    coreCitiesByCountry,
    warsByNation,
    fullWarsByNation,
    militaryStrengthByNation,
  };
}

function computeMaxThreat(nation: NationState): { maxThreat: number; hasProxyHostility: boolean } {
  let maxThreat = 0;
  let hasProxyHostility = false;
  for (const edge of Object.values(nation.relations)) {
    if (edge.threat > maxThreat) maxThreat = edge.threat;
    if (edge.stance === "PROXY_HOSTILITY") hasProxyHostility = true;
  }
  return { maxThreat, hasProxyHostility };
}

function evaluateMacroPolicy(
  state: GameState,
  nation: NationState,
  atWar: boolean,
  coreCities: readonly CityState[],
): GameCommand | null {
  const { maxThreat, hasProxyHostility } = computeMaxThreat(nation);

  let coreLost = false;
  for (const c of coreCities) {
    if (c.controllerId !== nation.id && !areAllied(state, nation.id, c.controllerId)) {
      coreLost = true;
      break;
    }
  }

  // 1. Central Bank Interest Rate vs Inflation
  let targetRate = nation.interestRate;
  if (nation.inflation > 0.055) {
    targetRate = clamp(nation.inflation * 1.2 + 0.015, 0.04, 0.15);
  } else if (nation.inflation > 0.036) {
    targetRate = clamp(nation.inflation * 1.05 + 0.01, 0.03, 0.12);
  } else if (nation.inflation < 0.02 && !atWar) {
    targetRate = 0.025;
  }

  // 2. Military Spend Share & R&D Split by Doctrine + Threat/War
  let targetMilShare = nation.milSpendShare;
  let targetMobTier: MobilizationTier = nation.mobilizationTier;
  let targetRdShare = nation.rdShareOfMil;

  if (atWar) {
    const emergencyBoost = coreLost ? 0.06 : 0;
    switch (nation.aiArchetype) {
      case "FORTRESS_DETERRENCE":
      case "ASYMMETRIC_DENIAL":
        targetMilShare = clamp(0.14 + emergencyBoost, 0.08, 0.28);
        break;
      case "HEGEMON_EXPEDITIONARY":
        targetMilShare = clamp(0.09 + emergencyBoost, 0.06, 0.22);
        break;
      default:
        targetMilShare = clamp(0.11 + emergencyBoost, 0.07, 0.24);
        break;
    }
    targetMobTier = coreLost || nation.manpowerPoolK < 35 ? 3 : 2;
    targetRdShare = 0.18;
  } else if (hasProxyHostility || maxThreat >= 60 || state.globalEscalation >= 68) {
    switch (nation.aiArchetype) {
      case "FORTRESS_DETERRENCE":
        targetMilShare = 0.068;
        targetRdShare = 0.24;
        break;
      case "ASYMMETRIC_DENIAL":
        targetMilShare = 0.058;
        targetRdShare = 0.26;
        break;
      case "HEGEMON_EXPEDITIONARY":
        targetMilShare = 0.052;
        targetRdShare = 0.3;
        break;
      case "OPPORTUNIST_REGIONAL":
        targetMilShare = 0.05;
        targetRdShare = 0.22;
        break;
      case "ECONOMIC_TECHNOCRAT":
        targetMilShare = 0.036;
        targetRdShare = 0.38;
        break;
    }
    if (hasProxyHostility && nation.mobilizationTier >= 2) {
      targetMilShare = Math.max(nation.milSpendShare, targetMilShare);
      targetMobTier = nation.mobilizationTier;
    } else {
      targetMobTier = maxThreat >= 78 ? 1 : nation.mobilizationTier > 1 ? 1 : nation.mobilizationTier;
    }
  } else {
    // Peacetime doctrine posture
    switch (nation.aiArchetype) {
      case "ECONOMIC_TECHNOCRAT":
        targetMilShare = clamp(nation.milSpendShare, 0.016, 0.03);
        targetRdShare = 0.4;
        break;
      case "HEGEMON_EXPEDITIONARY":
        targetMilShare = clamp(nation.milSpendShare, 0.03, 0.048);
        targetRdShare = 0.32;
        break;
      case "FORTRESS_DETERRENCE":
        targetMilShare = clamp(nation.milSpendShare, 0.035, 0.075);
        targetRdShare = 0.25;
        break;
      case "ASYMMETRIC_DENIAL":
        targetMilShare = clamp(nation.milSpendShare, 0.028, 0.055);
        targetRdShare = 0.28;
        break;
      case "OPPORTUNIST_REGIONAL":
        targetMilShare = clamp(nation.milSpendShare, 0.025, 0.045);
        targetRdShare = 0.24;
        break;
    }
    if (nation.mobilizationTier > 1) {
      targetMobTier = 0;
    }
  }

  // Ease military spend if severe debt crisis during peacetime
  if (!atWar && (nation.creditRating === "JUNK" || nation.dsi > 0.32)) {
    targetMilShare = Math.max(0.015, targetMilShare * 0.78);
  }

  const rateChanged = Math.abs(targetRate - nation.interestRate) >= 0.006;
  const milChanged = Math.abs(targetMilShare - nation.milSpendShare) >= 0.007;
  const rdChanged = Math.abs(targetRdShare - nation.rdShareOfMil) >= 0.04;
  const mobChanged = targetMobTier !== nation.mobilizationTier;

  if (!rateChanged && !milChanged && !rdChanged && !mobChanged) {
    return null;
  }

  return {
    type: "SET_POLICY",
    interestRate: rateChanged ? Number(targetRate.toFixed(4)) : undefined,
    milSpendShare: milChanged ? Number(targetMilShare.toFixed(4)) : undefined,
    rdShareOfMil: rdChanged ? Number(targetRdShare.toFixed(3)) : undefined,
    mobilizationTier: mobChanged ? targetMobTier : undefined,
  };
}

function selectNextTech(
  state: GameState,
  nation: NationState,
  enemies: readonly NationId[],
): GameCommand | null {
  if (nation.activeResearch) return null;

  const trackWeights = DOCTRINE_TRACK_WEIGHTS[nation.aiArchetype];
  let bestTech: TechDefinition | undefined;
  let bestScore = -Infinity;

  // Check if enemies wield ballistic/hypersonic missiles while we lack ABM
  let needsTerminalAbm = false;
  for (const enemyId of enemies) {
    const enemy = state.nations[enemyId];
    if (enemy && (enemy.nuclearWarheads > 0 || enemy.researchedTechs.includes("HYPERSONICS_T2"))) {
      needsTerminalAbm = true;
      break;
    }
  }

  for (const tech of TECH_CATALOG) {
    if (hasTech(nation, tech.id)) continue;
    if (tech.tier > 1 && !hasTech(nation, `${tech.track}_T${tech.tier - 1}`)) {
      continue;
    }

    let score = (trackWeights[tech.track] ?? 1.0) * (120 / Math.max(25, tech.costRD));

    // Strategic counter boosts
    if (tech.id === "HYPERSONICS_T1" && (needsTerminalAbm || enemies.length > 0)) {
      score *= 1.65;
    }
    if (tech.id === "AI_CHIPS_T1" && nation.resourceShortage.CHIP > 0.15) {
      score *= 1.6;
    }
    if (tech.id === "DRONES_T1" && enemies.length > 0) {
      score *= 1.45;
    }
    if (tech.id === "LOGISTICS_T2" && enemies.length > 0) {
      score *= 1.3;
    }

    if (score > bestScore) {
      bestScore = score;
      bestTech = tech;
    }
  }

  if (!bestTech) return null;
  return { type: "START_TECH", techId: bestTech.id };
}

/** A worn-out brigade withdraws only from enemies closer than this. */
const WITHDRAW_THREAT_KM = 135;

/** Brigades a country at war tries to keep, on top of the square root of its population in millions. */
const WAR_BRIGADES_BASE = 4;

function selectProductionCommand(
  state: GameState,
  nation: NationState,
  ownUnits: readonly UnitState[],
  controlledCities: readonly CityState[],
  atWar: boolean,
): GameCommand | null {
  const permittedCities = controlledCities.filter((c) =>
    canLandUnitEnterPoint(state, nation.id, c.pos, c.countryId),
  );
  if (permittedCities.length === 0) return null;

  const maxQueue = atWar ? 4 : nation.isMajor ? 2 : 1;
  if (nation.productionQueue.length >= maxQueue) return null;
  if (nation.manpowerPoolK < 12) return null;
  if (!atWar && nation.creditRating === "JUNK" && nation.treasuryB <= 5) return null;

  const peaceForceCap = nation.isMajor
    ? Math.min(28, 8 + Math.floor(nation.gdpB / 1100))
    : Math.min(9, 2 + Math.floor(nation.gdpB / 220));
  const warForceCap = Math.max(peaceForceCap + 6, 14 + Math.floor(nation.gdpB / 450));
  const totalStandingAndQueued = ownUnits.length + nation.productionQueue.length;
  if (!atWar && totalStandingAndQueued >= peaceForceCap) return null;
  // At war, replacing lost brigades comes first, however many aircraft, radars and batteries are standing
  const isBrigade = (type: UnitType): boolean => type === "MECH_ARMOR" || type === "SPEC_OPS";
  const brigades =
    ownUnits.filter((u) => isBrigade(u.type)).length +
    nation.productionQueue.filter((q) => isBrigade(q.unitType)).length;
  const needsBrigades = atWar && brigades < WAR_BRIGADES_BASE + Math.floor(Math.sqrt(nation.popM));
  if (atWar && !needsBrigades && totalStandingAndQueued >= warForceCap) return null;

  // Count active maneuver units + regional support arsenal + queued builds
  const counts: Record<UnitType, number> = {
    MECH_ARMOR: 0,
    SPEC_OPS: 0,
    STRIKE_WING: nation.regional?.PLANES ?? 0,
    DRONE_SWARM: nation.regional?.DRONES ?? 0,
    CARRIER_GROUP: 0,
    MISSILE_SUB: 0,
    SAM_ABM: nation.regional?.AIR_DEFENSE ?? 0,
    OTH_RADAR: 0,
    MISSILE_COMPLEX: nation.regional?.SRBM ?? 0,
  };
  for (const u of ownUnits) counts[u.type] += 1;
  for (const q of nation.productionQueue) counts[q.unitType] += 1;

  const coastal = isNationCoastal(nation.id);
  const totalCore =
    counts.MECH_ARMOR +
    counts.SPEC_OPS +
    counts.CARRIER_GROUP +
    counts.SAM_ABM +
    counts.DRONE_SWARM +
    counts.STRIKE_WING +
    counts.MISSILE_COMPLEX;

  let chosenType: UnitType = "MECH_ARMOR";

  if (counts.MECH_ARMOR === 0) {
    chosenType = "MECH_ARMOR";
  } else if (needsBrigades && totalStandingAndQueued >= warForceCap) {
    chosenType = counts.SPEC_OPS * 3 < counts.MECH_ARMOR ? "SPEC_OPS" : "MECH_ARMOR";
  } else if ((nation.isMajor || atWar) && counts.SAM_ABM === 0 && nation.dailyMilIC >= 0.7) {
    chosenType = "SAM_ABM";
  } else if (
    (nation.isMajor || atWar) &&
    counts.SAM_ABM >= 1 &&
    counts.OTH_RADAR === 0 &&
    nation.dailyMilIC >= 0.85
  ) {
    // Pair SAM batteries with a stationary OTH Radar Station for long-range missile defense!
    chosenType = "OTH_RADAR";
  } else {
    const desiredMix = DOCTRINE_UNIT_MIX[nation.aiArchetype];
    const pool: Array<
      | "MECH_ARMOR"
      | "SPEC_OPS"
      | "CARRIER_GROUP"
      | "SAM_ABM"
      | "DRONE_SWARM"
      | "STRIKE_WING"
      | "MISSILE_COMPLEX"
    > = [
      "MECH_ARMOR",
      "SPEC_OPS",
      "CARRIER_GROUP",
      "SAM_ABM",
      "DRONE_SWARM",
      "STRIKE_WING",
      "MISSILE_COMPLEX",
    ];

    let bestDeficit = -Infinity;
    for (const ut of pool) {
      if (ut === "CARRIER_GROUP") {
        if (!coastal || nation.dailyMilIC < 2.8 || counts.CARRIER_GROUP >= 4) continue;
      }
      const bp = UNIT_BLUEPRINTS[ut];
      // Small economies avoid queuing expensive strategic/carrier builds they cannot finish in reasonable time
      if (
        !atWar &&
        bp.costMilIC > Math.max(16, nation.dailyMilIC * 32) &&
        ut !== "MECH_ARMOR" &&
        ut !== "SPEC_OPS" &&
        ut !== "DRONE_SWARM"
      ) {
        continue;
      }
      if (nation.manpowerPoolK < bp.manpowerK * 1.15) continue;

      const currentShare = totalCore > 0 ? counts[ut] / totalCore : 0;
      let targetShare = desiredMix[ut];
      if (atWar && (ut === "MECH_ARMOR" || ut === "SPEC_OPS" || ut === "DRONE_SWARM")) {
        targetShare += 0.06;
      }
      const deficit = targetShare - currentShare;
      if (deficit > bestDeficit) {
        bestDeficit = deficit;
        chosenType = ut;
      }
    }
  }

  if (UNIT_BLUEPRINTS[chosenType].domain === "NAVAL" && !isNationCoastal(nation.id)) {
    chosenType = "MECH_ARMOR";
  }

  // Pick safe controlled deployment city (capital or highest-VP city not under heavy siege)
  let deployCity = permittedCities[0];
  for (const c of permittedCities) {
    if (c.siegeProgress > 0.3) continue;
    if (c.isCapital) {
      deployCity = c;
      break;
    }
    if (c.vp > deployCity.vp) {
      deployCity = c;
    }
  }

  return {
    type: "QUEUE_PRODUCTION",
    unitType: chosenType,
    quantity: 1,
    deployCityId: deployCity.id,
  };
}

function evaluateOperationalWarfare(
  state: GameState,
  nation: NationState,
  ownUnits: readonly UnitState[],
  controlledCities: readonly CityState[],
  enemies: readonly NationId[],
  world: WorldIndex,
): GameCommand[] {
  const cmds: GameCommand[] = [];
  if (enemies.length === 0) return cmds;

  // Keep regional SRBM auto-fire active during wartime
  if (nation.regional && !nation.regional.srbmAutoFire && nation.regional.SRBM > 0) {
    cmds.push({ type: "SET_REGIONAL_POSTURE", srbmAutoFire: true });
  }

  // All physical map units are maneuverable; ground/naval push fronts while ranged units auto-fire within range!
  const ownManeuverUnits = ownUnits;

  // Gather engageable enemy units (detected or in AoE) & enemy-held cities inside valid Conflict Zone AoEs
  const enemyCities: CityState[] = [];
  const enemyGround: UnitState[] = [];
  const enemyShips: UnitState[] = [];
  const detectedEnemyRadarsAndSams: UnitState[] = [];
  const isDetected = createDetector(state, nation.id);

  for (const enemyId of enemies) {
    const fullWar = areAtFullWar(state, nation.id, enemyId);
    const eCities = world.citiesByController.get(enemyId) ?? [];
    for (const c of eCities) {
      if (
        fullWar ||
        canEngageAtPoint(state, nation.id, enemyId, c.pos) ||
        canEnterHostileLandAtPoint(state, nation.id, enemyId, c.pos)
      ) {
        enemyCities.push(c);
      }
    }

    const eUnits = world.unitsByNation.get(enemyId) ?? [];
    for (const eu of eUnits) {
      if (!fullWar && !isInConflictZoneAoE(state, nation.id, enemyId, eu.pos)) {
        continue;
      }
      if (eu.type === "MECH_ARMOR" || eu.type === "SPEC_OPS") {
        enemyGround.push(eu);
      } else if (eu.type === "CARRIER_GROUP" && isDetected(eu)) {
        enemyShips.push(eu);
      } else if (
        (eu.type === "OTH_RADAR" || eu.type === "SAM_ABM" || eu.type === "MISSILE_COMPLEX") &&
        isDetected(eu)
      ) {
        detectedEnemyRadarsAndSams.push(eu);
      }
    }
  }

  if (ownManeuverUnits.length === 0 && nation.cyberBandwidth < 25) return cmds;

  // 1. Pull worn-out brigades a short way back, but let those already clear of the enemy rest where they are
  const retreatingIds: string[] = [];

  for (const u of ownManeuverUnits) {
    if (u.type !== "MECH_ARMOR" && u.type !== "SPEC_OPS") continue;
    if (u.org >= 26 || u.posture === "RETREAT" || u.waypoints.length > 0) continue;
    if (!enemyGround.some((eg) => haversineKm(eg.pos, u.pos) < WITHDRAW_THREAT_KM)) continue;
    const path = findFallbackPath(state, u);
    if (path.length === 0) continue;
    retreatingIds.push(u.id);
    cmds.push({ type: "MOVE_UNITS", unitIds: [u.id], waypoints: [path[path.length - 1]], posture: "MOVE" });
  }

  // 2. Push idle healthy combat brigades (Tank / Infantry) toward frontline enemy threats & enemy cities
  const availableBrigades = ownManeuverUnits.filter((u) => {
    if (u.type !== "MECH_ARMOR" && u.type !== "SPEC_OPS") return false;
    if (retreatingIds.includes(u.id)) return false;
    if (u.org < 42 || u.supplyStock < 0.3 || u.waypoints.length > 0 || u.engagedWithId) return false;
    // Do not pull brigades off an active frontline ZoC contact (<= 118 km from enemy ground forces)
    for (const eg of enemyGround) {
      if (fastTangentKm(u.pos.lon, u.pos.lat, eg.pos.lon, eg.pos.lat) <= 125) {
        if (haversineKm(u.pos, eg.pos) <= 118) return false;
      }
    }
    return true;
  });

  // Keep 1 dedicated capital guard brigade during active wars whenever nation has >= 2 ground units
  // (preferring home garrison units over foreign Volunteer brigades so volunteer tanks march to the front!)
  const ownGroundUnits = ownManeuverUnits.filter(
    (u) => u.type === "MECH_ARMOR" || u.type === "SPEC_OPS",
  );
  const capital = controlledCities.find((c) => c.isCapital && c.countryId === nation.id);
  let capitalGuardId: string | undefined;
  let capitalGuardActualDist = Infinity;
  if (capital && ownGroundUnits.length >= 2) {
    let bestGuardScore = Infinity;
    for (const g of ownGroundUnits) {
      if (retreatingIds.includes(g.id)) continue;
      const d = haversineKm(g.pos, capital.pos);
      const volunteerPenalty = g.name.includes("Volunteers") ? 650 : 0;
      const score = d + volunteerPenalty;
      if (score < bestGuardScore) {
        bestGuardScore = score;
        capitalGuardActualDist = d;
        capitalGuardId = g.id;
      }
    }
    if (capitalGuardId) {
      const guardUnit = state.units[capitalGuardId];
      if (
        guardUnit &&
        capitalGuardActualDist > 55 &&
        guardUnit.waypoints.length === 0 &&
        !guardUnit.engagedWithId &&
        canLandUnitEnterPoint(state, nation.id, capital.pos, capital.countryId)
      ) {
        cmds.push({
          type: "MOVE_UNITS",
          unitIds: [guardUnit.id],
          waypoints: [capital.pos],
          posture: "MOVE",
        });
      }
    }
  }

  const offensiveBrigades = availableBrigades.filter((b) => b.id !== capitalGuardId);

  if (offensiveBrigades.length > 0) {
    const MAX_BRIGADE_BATCH = 6;
    const coastalNation = isNationCoastal(nation.id);
    const capturedObjectives = controlledCities.filter((c) => c.countryId !== nation.id);

    const isHoldingUndefendedCapturedObjective = (bde: UnitState): boolean => {
      for (const cc of capturedObjectives) {
        if (fastTangentKm(bde.pos.lon, bde.pos.lat, cc.pos.lon, cc.pos.lat) > 52) continue;
        if (haversineKm(bde.pos, cc.pos) > 45) continue;
        let otherGuards = 0;
        for (const og of ownGroundUnits) {
          if (og.id === bde.id || retreatingIds.includes(og.id) || og.waypoints.length > 0) continue;
          if (
            fastTangentKm(og.pos.lon, og.pos.lat, cc.pos.lon, cc.pos.lat) <= 52 &&
            haversineKm(og.pos, cc.pos) <= 45
          ) {
            otherGuards += 1;
            break;
          }
        }
        if (otherGuards === 0) return true;
      }
      return false;
    };

    const sortBrigadesForObjective = (
      brigades: readonly UnitState[],
      goalPos: GeoPoint,
    ): UnitState[] => {
      const holdingMap = new Map<string, number>();
      const distMap = new Map<string, number>();
      for (const b of brigades) {
        holdingMap.set(b.id, isHoldingUndefendedCapturedObjective(b) ? 1 : 0);
        distMap.set(b.id, haversineKm(b.pos, goalPos));
      }
      return [...brigades].sort(
        (a, b) =>
          (holdingMap.get(a.id) ?? 0) - (holdingMap.get(b.id) ?? 0) ||
          (distMap.get(a.id) ?? 0) - (distMap.get(b.id) ?? 0) ||
          a.id.localeCompare(b.id),
      );
    };

    const verifyBrigadePath = (
      bde: UnitState,
      goalPos: GeoPoint,
      targetOwnerId: NationId,
      allowAmphib: boolean,
    ): "LAND" | "AMPHIB" | null => {
      if (computeLandPath(state, nation.id, bde.pos, goalPos).length > 0) {
        return "LAND";
      }
      if (
        allowAmphib &&
        coastalNation &&
        areAtFullWar(state, nation.id, targetOwnerId) &&
        computeAmphibiousPath(state, nation.id, bde.pos, goalPos).length > 0
      ) {
        return "AMPHIB";
      }
      return null;
    };

    // Score enemy cities by VP, liberation bonus, proximity, and weak defense (strictly permitted conflict territory!)
    interface ScoredTargetCity {
      city: CityState;
      defenders: number;
      score: number;
    }

    const centroidLon =
      offensiveBrigades.reduce((acc, u) => acc + u.pos.lon, 0) / offensiveBrigades.length;
    const centroidLat =
      offensiveBrigades.reduce((acc, u) => acc + u.pos.lat, 0) / offensiveBrigades.length;
    const centroid: GeoPoint = { lon: centroidLon, lat: centroidLat };

    const maxGroundReachKm = coastalNation ? 4600 : 2400;
    const scoredCities: ScoredTargetCity[] = [];
    for (const ec of enemyCities) {
      if (!canLandUnitEnterPoint(state, nation.id, ec.pos, ec.countryId)) continue;
      if (!canEngageAtPoint(state, nation.id, ec.controllerId, ec.pos)) continue;
      const distKm = haversineKm(centroid, ec.pos);
      if (distKm > maxGroundReachKm) continue;

      let defenders = 0;
      for (const eg of enemyGround) {
        if (fastTangentKm(ec.pos.lon, ec.pos.lat, eg.pos.lon, eg.pos.lat) <= 105) {
          defenders += 1;
        }
      }

      const liberationBonus = ec.countryId === nation.id ? 50 : 0;
      const capitalBonus = ec.isCapital ? 18 : 0;
      const value = ec.vp * 3.2 + liberationBonus + capitalBonus + ec.siegeProgress * 18;
      const depthPenalty = distKm > 550 ? Math.pow(distKm / 550, 1.8) : 1.0;
      const score = value / ((1 + distKm / 180) * depthPenalty * (1 + defenders * 1.15));
      scoredCities.push({ city: ec, defenders, score });
    }
    scoredCities.sort((a, b) => b.score - a.score);

    // Widen homeland invader scan across ALL enemy ground units standing on nation.id-owned territory
    // or within 420 km of any controlled city — ALL AI archetypes prioritize repelling homeland invaders!
    interface UrgentInvaderCandidate {
      unit: UnitState;
      onHomeland: boolean;
      minCityDist: number;
      priority: number;
    }
    const urgentInvaders: UrgentInvaderCandidate[] = [];
    for (const eg of enemyGround) {
      const invCountry = getCountryAtPoint(eg.pos);
      if (!canLandUnitEnterPoint(state, nation.id, eg.pos, invCountry)) continue;
      if (!canEngageAtPoint(state, nation.id, eg.nationId, eg.pos)) continue;

      const onHomeland =
        invCountry === nation.id ||
        (invCountry !== null && state.nations[invCountry]?.puppetOf === nation.id);

      let minCityDist = Infinity;
      for (const c of controlledCities) {
        const approx = fastTangentKm(c.pos.lon, c.pos.lat, eg.pos.lon, eg.pos.lat);
        if (approx > 520 && approx >= minCityDist * 1.25) continue;
        const d = haversineKm(c.pos, eg.pos);
        if (d < minCityDist) minCityDist = d;
      }

      if (!onHomeland && minCityDist > 420) continue;

      const priority =
        (onHomeland ? 1000 : 0) +
        (!eg.engagedWithId ? 320 : 0) +
        Math.max(0, 480 - Math.min(480, minCityDist));
      urgentInvaders.push({ unit: eg, onHomeland, minCityDist, priority });
    }
    urgentInvaders.sort(
      (a, b) => b.priority - a.priority || a.unit.id.localeCompare(b.unit.id),
    );

    const topInvader = urgentInvaders[0];
    const shouldInterceptInvader =
      topInvader !== undefined &&
      (topInvader.onHomeland ||
        !topInvader.unit.engagedWithId ||
        topInvader.minCityDist <= 280 ||
        scoredCities.length === 0);

    let dispatchedBrigades = 0;

    if (shouldInterceptInvader && topInvader) {
      const sortedForDefense = sortBrigadesForObjective(offensiveBrigades, topInvader.unit.pos);
      let amphibPlotted = 0;
      const interceptorIdsByTarget = new Map<string, string[]>();

      for (let i = 0; i < sortedForDefense.length && dispatchedBrigades < MAX_BRIGADE_BATCH; i++) {
        const bde = sortedForDefense[i];
        const inv = urgentInvaders[dispatchedBrigades % Math.min(2, urgentInvaders.length)].unit;
        const mode = verifyBrigadePath(bde, inv.pos, inv.nationId, amphibPlotted < 2);
        if (!mode) continue;
        if (mode === "AMPHIB") amphibPlotted += 1;
        dispatchedBrigades += 1;

        let list = interceptorIdsByTarget.get(inv.id);
        if (!list) {
          list = [];
          interceptorIdsByTarget.set(inv.id, list);
        }
        list.push(bde.id);
      }

      for (const [invId, unitIds] of interceptorIdsByTarget.entries()) {
        const inv = state.units[invId];
        if (!inv || unitIds.length === 0) continue;
        cmds.push({
          type: "MOVE_UNITS",
          unitIds,
          waypoints: [inv.pos],
          posture: "FRONTLINE",
          targetUnitId: inv.id,
        });
      }
    }

    if (dispatchedBrigades === 0 && scoredCities.length > 0) {
      const primaryTarget = scoredCities[0];

      // Check for operational SpecOps airborne drop onto an undefended war-enemy city within range (160..520 km)
      const specOps = offensiveBrigades.find(
        (u) => u.type === "SPEC_OPS" && u.org >= 75 && u.supplyStock >= 0.55,
      );
      const maxDropRange = Math.min(520, 1200 + (hasTech(nation, "LOGISTICS_T1") ? 500 : 0));
      const raidCity = scoredCities.find(
        (sc) =>
          sc.defenders === 0 &&
          !sc.city.isCapital &&
          specOps !== undefined &&
          isPointOnLand(sc.city.pos) &&
          canLandUnitEnterPoint(state, nation.id, sc.city.pos) &&
          haversineKm(specOps.pos, sc.city.pos) >= 160 &&
          haversineKm(specOps.pos, sc.city.pos) <= maxDropRange,
      );

      let usedSpecOpsId: string | undefined;
      if (specOps && raidCity && deterministicRoll(state.tick, nation.id, 77) < 0.45) {
        usedSpecOpsId = specOps.id;
        cmds.push({
          type: "PARADROP_UNIT",
          unitId: specOps.id,
          target: raidCity.city.pos,
        });
      }

      const candidateMarchers = sortBrigadesForObjective(
        offensiveBrigades.filter((u) => u.id !== usedSpecOpsId),
        primaryTarget.city.pos,
      );

      if (candidateMarchers.length > 0) {
        let rawFrontPoints: GeoPoint[] = [primaryTarget.city.pos];
        if (candidateMarchers.length >= 3 && scoredCities.length >= 2) {
          const cA = scoredCities[0].city;
          const cB = scoredCities[1].city;
          if (haversineKm(cA.pos, cB.pos) <= 480) {
            const mid = slerpGeo(cA.pos, cB.pos, 0.5);
            rawFrontPoints = [cA.pos, mid, cB.pos];
          } else {
            const brng = bearingRad(centroid, primaryTarget.city.pos);
            const leftFlank = destinationGeo(primaryTarget.city.pos, brng - Math.PI / 2, 55);
            const rightFlank = destinationGeo(primaryTarget.city.pos, brng + Math.PI / 2, 55);
            rawFrontPoints = [leftFlank, primaryTarget.city.pos, rightFlank];
          }
        }

        const permittedFrontPoints = rawFrontPoints
          .map((pt) => snapToNearestPermittedLand(state, nation.id, pt, 4)?.point)
          .filter((pt): pt is GeoPoint => Boolean(pt));

        let amphibPlotted = 0;

        if (permittedFrontPoints.length >= 2 && candidateMarchers.length >= 3) {
          for (
            let mIdx = 0;
            mIdx < candidateMarchers.length && dispatchedBrigades < MAX_BRIGADE_BATCH;
            mIdx++
          ) {
            const bde = candidateMarchers[mIdx];
            let assignedGoal: GeoPoint | undefined;
            for (let pTry = 0; pTry < permittedFrontPoints.length; pTry++) {
              const slotGoal =
                permittedFrontPoints[(dispatchedBrigades + pTry) % permittedFrontPoints.length];
              if (haversineKm(bde.pos, slotGoal) <= 22) continue;
              const mode = verifyBrigadePath(
                bde,
                slotGoal,
                primaryTarget.city.controllerId,
                amphibPlotted < 2,
              );
              if (mode) {
                if (mode === "AMPHIB") amphibPlotted += 1;
                assignedGoal = slotGoal;
                break;
              }
            }
            if (!assignedGoal) continue;

            dispatchedBrigades += 1;
            cmds.push({
              type: "MOVE_UNITS",
              unitIds: [bde.id],
              waypoints: [assignedGoal],
              posture: "FRONTLINE",
              targetCityId: primaryTarget.city.id,
            });
          }
        } else {
          for (
            let mIdx = 0;
            mIdx < candidateMarchers.length && dispatchedBrigades < MAX_BRIGADE_BATCH;
            mIdx++
          ) {
            const bde = candidateMarchers[mIdx];
            for (let sIdx = 0; sIdx < Math.min(3, scoredCities.length); sIdx++) {
              const candidateCity = scoredCities[sIdx].city;
              if (haversineKm(bde.pos, candidateCity.pos) <= 22) continue;
              const mode = verifyBrigadePath(
                bde,
                candidateCity.pos,
                candidateCity.controllerId,
                amphibPlotted < 2,
              );
              if (!mode) continue;
              if (mode === "AMPHIB") amphibPlotted += 1;
              dispatchedBrigades += 1;
              cmds.push({
                type: "MOVE_UNITS",
                unitIds: [bde.id],
                waypoints: [candidateCity.pos],
                posture: "ATTACK",
                targetCityId: candidateCity.id,
              });
              break;
            }
          }
        }
      }
    }

    // Fallback frontline engagement when no enemy city is reachable (e.g. border skirmish without cities in 270 km strip)
    if (dispatchedBrigades === 0 && enemyGround.length > 0) {
      const engageableFoes = enemyGround.filter((eg) => {
        const cid = getCountryAtPoint(eg.pos);
        return (
          canLandUnitEnterPoint(state, nation.id, eg.pos, cid) &&
          canEngageAtPoint(state, nation.id, eg.nationId, eg.pos)
        );
      });
      if (engageableFoes.length > 0) {
        engageableFoes.sort((a, b) => haversineKm(centroid, a.pos) - haversineKm(centroid, b.pos));
        const leadFoe = engageableFoes[0];
        const sortedForFoe = sortBrigadesForObjective(offensiveBrigades, leadFoe.pos);
        let amphibPlotted = 0;
        const marcherIds: string[] = [];

        for (let i = 0; i < sortedForFoe.length && dispatchedBrigades < MAX_BRIGADE_BATCH; i++) {
          const bde = sortedForFoe[i];
          const mode = verifyBrigadePath(bde, leadFoe.pos, leadFoe.nationId, amphibPlotted < 2);
          if (!mode) continue;
          if (mode === "AMPHIB") amphibPlotted += 1;
          dispatchedBrigades += 1;
          marcherIds.push(bde.id);
        }

        if (marcherIds.length > 0) {
          cmds.push({
            type: "MOVE_UNITS",
            unitIds: marcherIds,
            waypoints: [leadFoe.pos],
            posture: "FRONTLINE",
            targetUnitId: leadFoe.id,
          });
        }
      }
    }
  }

  // 3b. Naval Carrier Task Force Ocean Maneuvering (strictly ocean-only via computeOceanPath, max 1 fleet plot/tick to prevent burst spikes)
  if (enemyCities.length > 0 || enemyShips.length > 0) {
    let carriersDispatched = 0;
    for (const u of ownManeuverUnits) {
      if (carriersDispatched >= 1) break;
      if (
        u.type !== "CARRIER_GROUP" ||
        u.waypoints.length > 0 ||
        u.engagedWithId ||
        u.org < 45 ||
        u.hp < u.maxHp * 0.45
      ) {
        continue;
      }

      const shipOceanStart = snapToNearestOcean(u.pos, 16);
      if (!shipOceanStart) continue;
      const shipBasin = getOceanBasinAt(shipOceanStart);

      // Prioritize intercepting detected enemy naval fleets within 3500 km in the same connected ocean basin,
      // else project toward an enemy coastline reachable in the same ocean basin (never landlocked lakes!)
      let targetPos: GeoPoint | undefined;
      let bestShipDist = 3500;
      for (const es of enemyShips) {
        if (shipBasin >= 0 && getOceanBasinAt(es.pos) !== shipBasin) continue;
        const d = haversineKm(u.pos, es.pos);
        if (d > 280 && d < bestShipDist) {
          bestShipDist = d;
          targetPos = es.pos;
        }
      }

      if (!targetPos) {
        let nearestCoastPos: GeoPoint | undefined;
        let nearestDist = Infinity;
        for (const ec of enemyCities) {
          if (
            !areAtFullWar(state, nation.id, ec.controllerId) &&
            !isInConflictZoneAoE(state, nation.id, ec.controllerId, ec.pos)
          ) {
            continue;
          }
          const d = haversineKm(u.pos, ec.pos);
          if (d <= 1100 || d > 9500 || d >= nearestDist) continue;
          const offshore = snapToNearestOcean(ec.pos, 12, shipBasin);
          if (!offshore) continue;
          nearestDist = d;
          nearestCoastPos = offshore;
        }
        if (nearestCoastPos) {
          targetPos = nearestCoastPos;
        }
      }

      if (targetPos) {
        carriersDispatched += 1;
        cmds.push({
          type: "MOVE_UNITS",
          unitIds: [u.id],
          waypoints: [targetPos],
          posture: "MOVE",
        });
      }
    }
  }

  // 4. Offensive Cyber Abilities (SEAD Blackout / Ghost Salvo on enemy air-defense hubs or ships / Frontline GPS Jam / Recon)
  const canCast = (ab: CyberAbilityId, enemyId?: NationId, targetPos?: GeoPoint): boolean => {
    const spec = CYBER_ABILITIES[ab];
    if (state.defcon > spec.minDefcon) return false;
    if (spec.requiredTech && !hasTech(nation, spec.requiredTech)) return false;
    if (nation.cyberBandwidth < spec.costBandwidth) return false;
    if ((nation.cyberCooldowns[ab] ?? 0) > state.tick) return false;
    if (ab !== "SAT_RECON") {
      if (!enemyId || !targetPos || !canEngageAtPoint(state, nation.id, enemyId, targetPos)) {
        return false;
      }
      const en = state.nations[enemyId];
      if (en && en.firewallImmunityUntilTick > state.tick) return false;
    }
    return true;
  };

  // Pick high-value enemy Radar / SAM / SRBM site, carrier group, or city for cyber SEAD
  const primarySeadUnit = detectedEnemyRadarsAndSams[0] ?? enemyShips[0];
  const defendedEnemyCity = enemyCities.sort((a, b) => b.vp - a.vp)[0];
  const cyberTargetPos = primarySeadUnit?.pos ?? defendedEnemyCity?.pos;
  const cyberTargetNationId = primarySeadUnit?.nationId ?? defendedEnemyCity?.controllerId;

  if (cyberTargetPos && cyberTargetNationId) {
    if (canCast("CYBER_BLACKOUT", cyberTargetNationId, cyberTargetPos)) {
      cmds.push({
        type: "CAST_CYBER",
        ability: "CYBER_BLACKOUT",
        target: cyberTargetPos,
        targetNationId: cyberTargetNationId,
      });
    } else if (
      canCast("GHOST_SALVO", cyberTargetNationId, cyberTargetPos) &&
      nation.cyberBandwidth >= 55
    ) {
      cmds.push({
        type: "CAST_CYBER",
        ability: "GHOST_SALVO",
        target: cyberTargetPos,
        targetNationId: cyberTargetNationId,
      });
    }
  } else if (
    enemyGround.length >= 2 &&
    canCast("GPS_JAM", enemyGround[0].nationId, enemyGround[0].pos)
  ) {
    cmds.push({
      type: "CAST_CYBER",
      ability: "GPS_JAM",
      target: enemyGround[0].pos,
      targetNationId: enemyGround[0].nationId,
    });
  } else if (nation.cyberBandwidth >= 78 && enemyCities.length > 0 && canCast("SAT_RECON")) {
    cmds.push({
      type: "CAST_CYBER",
      ability: "SAT_RECON",
      target: enemyCities[0].pos,
    });
  }

  return cmds;
}

function isTargetProtectedByDeterrence(
  state: GameState,
  nation: NationState,
  target: NationState,
  ownStrength: number,
  targetStrength: number,
  world: WorldIndex,
): boolean {
  for (const [protectorId, prot] of Object.entries(state.nations)) {
    if (!prot.alive || protectorId === target.id || protectorId === nation.id) continue;
    const protToTarget = prot.relations[target.id];
    const targetToProt = target.relations[protectorId];
    const hasPact =
      protToTarget?.stance === "ALLY" ||
      targetToProt?.stance === "ALLY" ||
      protToTarget?.guarantee === true;
    if (!hasPact || prot.credibility < 0.5) continue;

    const protStrength = world.militaryStrengthByNation.get(protectorId) ?? 0;
    if (
      prot.isMajor ||
      prot.nuclearWarheads > 0 ||
      protStrength + targetStrength >= ownStrength * 0.85
    ) {
      return true;
    }
  }
  return false;
}

function evaluateNuclearDefcon(state: GameState, nation: NationState): GameCommand | null {
  if (!hasNuclearArsenal(nation)) return null;

  const curDefcon = getNationDefcon(nation);
  const loss = getNationWarLossStatus(state, nation.id);
  const worldHighest = getWorldHighestNuclearDefcon(state, nation.id);

  if (
    loss.inConflict &&
    loss.severelyLosingWar &&
    loss.coreHeldRatio <= 0.65 &&
    checkNationDefconEligibility(state, nation.id, 1).ok
  ) {
    if (curDefcon > 1) {
      if (loss.coreHeldRatio <= 0.55 || deterministicRoll(state.tick, nation.id, 501) < 0.6) {
        return { type: "SET_DEFCON", level: 1 };
      }
      if (curDefcon > 2 && checkNationDefconEligibility(state, nation.id, 2).ok) {
        return { type: "SET_DEFCON", level: 2 };
      }
    }
    return null;
  }

  if (
    loss.inConflict &&
    loss.losingWar &&
    (loss.coreHeldRatio <= 0.88 || loss.lostCoreCities >= 1) &&
    checkNationDefconEligibility(state, nation.id, 2).ok
  ) {
    if (curDefcon > 2) {
      return { type: "SET_DEFCON", level: 2 };
    }
    return null;
  }

  if (loss.inConflict && curDefcon > 3 && checkNationDefconEligibility(state, nation.id, 3).ok) {
    return { type: "SET_DEFCON", level: 3 };
  }

  if (
    !loss.inConflict &&
    worldHighest >= 4 &&
    curDefcon < 4 &&
    checkNationDefconEligibility(state, nation.id, 4).ok
  ) {
    return { type: "SET_DEFCON", level: 4 };
  }

  return null;
}

function evaluateOpportunisticDiplomacy(
  state: GameState,
  nation: NationState,
  inConflict: boolean,
  inFullWar: boolean,
  coreCities: readonly CityState[],
  world: WorldIndex,
): GameCommand | null {
  if (nation.puppetOf) return null;

  // 1. Major powers send military aid to besieged partners / bloc allies in active conflicts
  if (!inFullWar && nation.isMajor && nation.treasuryB > 25 && nation.politicalPower >= 25) {
    for (const [peerId, wars] of world.warsByNation.entries()) {
      if (peerId === nation.id) continue;
      const peer = state.nations[peerId];
      if (!peer || !peer.alive) continue;

      const edge = nation.relations[peerId];
      if (edge && edge.cooldownUntilTick > state.tick) continue;

      const aligned =
        areAllied(state, nation.id, peerId) ||
        (peer.bloc === nation.bloc && nation.bloc !== "NON_ALIGNED") ||
        (edge !== undefined && edge.relation >= 42);
      if (!aligned) continue;

      // Ensure we are not allied to peer's enemy
      const fightingRival = wars.some((enemyId) => !areAllied(state, nation.id, enemyId));
      if (!fightingRival) continue;

      if (deterministicRoll(state.tick, nation.id, 301) < 0.35) {
        return {
          type: "DIPLO_ACTION",
          targetNationId: peerId,
          action: nation.gdpB >= 2000 ? "SEND_ARMS_T2" : "SEND_ARMS_T1",
        };
      }
    }
  }

  // 2. Sanction or tariff high-threat warring aggressors from opposing bloc
  if (nation.isMajor && nation.politicalPower >= 30) {
    for (const [aggressorId, wars] of world.warsByNation.entries()) {
      if (aggressorId === nation.id || areAllied(state, nation.id, aggressorId)) continue;
      const aggressor = state.nations[aggressorId];
      if (!aggressor || !aggressor.alive) continue;

      const edge = nation.relations[aggressorId];
      if (!edge || edge.cooldownUntilTick > state.tick) continue;
      if (edge.threat < 62 || Math.abs(nation.alignX - aggressor.alignX) < 75) continue;

      const attackingPartner = wars.some((vicId) => {
        const vic = state.nations[vicId];
        return (
          areAllied(state, nation.id, vicId) ||
          (vic !== undefined && Math.abs(nation.alignX - vic.alignX) < 45)
        );
      });
      if (!attackingPartner) continue;

      if (
        nation.reserveCurrencyMod >= 1.3 &&
        !aggressor.swiftSanctioned &&
        edge.threat >= 78 &&
        edge.stance !== "DECLARED_WAR"
      ) {
        return {
          type: "DIPLO_ACTION",
          targetNationId: aggressorId,
          action: "SANCTION_SWIFT",
        };
      }
      if (edge.stance === "NEUTRAL") {
        return {
          type: "DIPLO_ACTION",
          targetNationId: aggressorId,
          action: "IMPOSE_TARIFF",
        };
      }
    }
  }

  // 3. Restrained Escalation: AI NEVER declares Total War out of the blue from peace!
  //    3a) Escalate existing PROXY_HOSTILITY -> DECLARE_WAR only after >= 60 days, severe hostility, low exhaustion & strong advantage / core city loss
  if (
    inConflict &&
    !inFullWar &&
    state.day >= 60 &&
    nation.politicalPower >= 35 &&
    nation.stability >= 48 &&
    nation.warExhaustion < 32
  ) {
    const ownStrength = world.militaryStrengthByNation.get(nation.id) ?? 0;
    const conflicts = world.warsByNation.get(nation.id) ?? [];

    for (const enemyId of conflicts) {
      if (!areInHostilities(state, nation.id, enemyId)) continue;
      const enemy = state.nations[enemyId];
      if (!enemy || !enemy.alive) continue;
      if (enemy.nuclearWarheads > 0 && nation.nuclearWarheads === 0) continue;
      if (!checkEscalateToTotalWar(state, nation.id, enemyId).ok) continue;

      const edge = nation.relations[enemyId];
      const revEdge = enemy.relations[nation.id];
      const rel = Math.min(edge?.relation ?? 0, revEdge?.relation ?? 0);
      if (rel > -75) continue;
      if ((edge?.cooldownUntilTick ?? 0) > state.tick) continue;

      const enemyStrength = world.militaryStrengthByNation.get(enemyId) ?? 1;
      const strongAdvantage = ownStrength >= enemyStrength * 1.85;
      const losingCoreCity =
        coreCities.some((c) => c.controllerId === enemyId) && ownStrength >= enemyStrength * 0.85;
      if (!strongAdvantage && !losingCoreCity) continue;

      if (isTargetProtectedByDeterrence(state, nation, enemy, ownStrength, enemyStrength, world)) {
        continue;
      }

      if (deterministicRoll(state.tick, nation.id, 913) < 0.1) {
        return {
          type: "DIPLO_ACTION",
          targetNationId: enemyId,
          action: "DECLARE_WAR",
        };
      }
    }
  }

  //    3b) Opportunistic Regional Border Conflict Initiation (ENTER_PROXY_HOSTILITY first, never sudden Total War!)
  if (
    !inConflict &&
    nation.aiArchetype === "OPPORTUNIST_REGIONAL" &&
    state.day >= 45 &&
    nation.politicalPower >= 25 &&
    nation.stability >= 55 &&
    nation.warExhaustion < 18
  ) {
    const neighbors = getNationDynamicNeighbors(state, nation.id);
    const ownStrength = world.militaryStrengthByNation.get(nation.id) ?? 0;

    for (const neighborId of neighbors) {
      const target = state.nations[neighborId];
      if (!target || !target.alive || target.puppetOf === nation.id) continue;
      if (areAllied(state, nation.id, neighborId) || areHostileOrAtWar(state, nation.id, neighborId)) {
        continue;
      }
      if (target.nuclearWarheads > 0) continue;

      const edge = nation.relations[neighborId];
      if (
        !edge ||
        edge.relation > -55 ||
        edge.truceUntilTick > state.tick ||
        edge.cooldownUntilTick > state.tick
      ) {
        continue;
      }

      const targetStrength = world.militaryStrengthByNation.get(neighborId) ?? 1;
      if (ownStrength < targetStrength * 2.25) continue;

      if (isTargetProtectedByDeterrence(state, nation, target, ownStrength, targetStrength, world)) {
        continue;
      }

      if (deterministicRoll(state.tick, nation.id, 911) < 0.08) {
        return {
          type: "DIPLO_ACTION",
          targetNationId: neighborId,
          action: "ENTER_PROXY_HOSTILITY",
        };
      }
    }
  }

  return null;
}

/** Decides what every computer-run nation orders this tick, pausing after each nation that planned something. */
export function* planAICommands(state: GameState): Generator<void, ScheduledAICommand[]> {
  const out: ScheduledAICommand[] = [];
  const sortedNationIds = Object.keys(state.nations).sort();
  const world = buildWorldIndex(state, sortedNationIds);

  for (let idx = 0; idx < sortedNationIds.length; idx++) {
    const nationId = sortedNationIds[idx];
    if (nationId === state.playerNationId) continue;

    const nation = state.nations[nationId];
    if (!nation || !nation.alive) continue;

    const inConflict = (world.warsByNation.get(nationId)?.length ?? 0) > 0;
    const isOperationalTier = nation.isMajor || inConflict || hasNuclearArsenal(nation);

    // Hierarchical zero-lag scheduling:
    // - Minor peaceful nations: once every 32 ticks
    // - Major powers, nuclear powers & nations in conflict: every 4 ticks
    if (isOperationalTier) {
      if ((idx + state.tick) % 4 !== 0) continue;
    } else {
      if ((idx + state.tick) % 32 !== 0) continue;
    }

    withStableBorders(state, () => planNation(state, nation, idx, isOperationalTier, world, out));
    yield;
  }

  return out;
}

function planNation(
  state: GameState,
  nation: NationState,
  idx: number,
  isOperationalTier: boolean,
  world: WorldIndex,
  out: ScheduledAICommand[],
): void {
  const nationId = nation.id;
  const enemies = world.warsByNation.get(nationId) ?? [];
  const inConflict = enemies.length > 0;
  const inFullWar = (world.fullWarsByNation.get(nationId)?.length ?? 0) > 0;
  const ownUnits = world.unitsByNation.get(nationId) ?? [];
  const controlledCities = world.citiesByController.get(nationId) ?? [];
  const coreCities = world.coreCitiesByCountry.get(nationId) ?? [];

  // Macro / R&D / Production / DEFCON / Diplomacy evaluation (every 16 ticks for operational tier, every 32 for minors)
  const runMacroThisTick = !isOperationalTier || ((idx + state.tick) % 16 === 0);

  if (runMacroThisTick) {
    const defconCmd = evaluateNuclearDefcon(state, nation);
    if (defconCmd) {
      out.push({ actorId: nationId, command: defconCmd });
    }

    const policyCmd = evaluateMacroPolicy(state, nation, inFullWar, coreCities);
    if (policyCmd) {
      out.push({ actorId: nationId, command: policyCmd });
    }

    const techCmd = selectNextTech(state, nation, enemies);
    if (techCmd) {
      out.push({ actorId: nationId, command: techCmd });
    }

    const prodCmd = selectProductionCommand(
      state,
      nation,
      ownUnits,
      controlledCities,
      inConflict,
    );
    if (prodCmd) {
      out.push({ actorId: nationId, command: prodCmd });
    }

    const diploCmd = evaluateOpportunisticDiplomacy(
      state,
      nation,
      inConflict,
      inFullWar,
      coreCities,
      world,
    );
    if (diploCmd) {
      out.push({ actorId: nationId, command: diploCmd });
    } else {
      const tradeCmd = evaluateTradeDeals(state, nation);
      if (tradeCmd) {
        out.push({ actorId: nationId, command: tradeCmd });
      }
    }
  } else if (!nation.activeResearch) {
    // Keep R&D active immediately if a tech just completed
    const techCmd = selectNextTech(state, nation, enemies);
    if (techCmd) {
      out.push({ actorId: nationId, command: techCmd });
    }
  }

  // Operational combat, frontline maneuvers, cyber & saturation SEAD missile salvos (every 4 ticks)
  if (inConflict) {
    const warCmds = evaluateOperationalWarfare(
      state,
      nation,
      ownUnits,
      controlledCities,
      enemies,
      world,
    );
    for (const command of warCmds) {
      out.push({ actorId: nationId, command });
    }
  }
}
