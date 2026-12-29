import {
  isRegionalSupportUnitType,
  MAJOR_POWERS,
  TECH_BY_ID,
  UNIT_BLUEPRINTS,
} from "../data/scenario-2024";
import {
  areHostileOrAtWar,
  countWarshipsInChokepointAoE,
  getChokepointAoERadiusKm,
} from "./conflict";
import {
  isNationAtWar,
  pickUnitDeployPosition,
  pushNewsWire,
  spawnUnitForNation,
} from "./diplomacy";
import { computeArmyUse, getCivilianUse } from "./consumption";
import { clamp, haversineKm } from "./geo";
import {
  fadePriceShocks,
  INCOME_STAT,
  pruneNationModifiers,
  sumNationModifiers,
} from "./modifiers";
import {
  ensureOccupationRecord,
  getSiteResistance,
  getSiteYield,
  isOccupiedSite,
  syncHeldSites,
} from "./occupation";
import { computeTradeFlows, pruneTradeDeals } from "./trade";
import { addRegionalSupportForUnitType, upgradeNationUnits } from "./warfare";
import type {
  CityState,
  CreditRating,
  GameCommand,
  GameState,
  MobilizationTier,
  NationId,
  NationState,
  ResourceKey,
  UnitType,
} from "./types";

const RESOURCE_KEYS: readonly ResourceKey[] = ["ENG", "MIN", "CHIP"];

export const BASE_SPOT_PRICES: Readonly<Record<ResourceKey, number>> = {
  ENG: 80,
  MIN: 65,
  CHIP: 140,
};

// Converts (resourceUnits * spotPrice) into daily sovereign fiscal $B impact
const TRADE_UNIT_TO_DAILY_B = 0.00007;
const MOBILIZATION_IC_BONUS: readonly [number, number, number, number] = [1.0, 1.25, 1.65, 2.15];
export const MOBILIZATION_POP_RATIO: readonly [number, number, number, number] = [
  0.005,
  0.012,
  0.028,
  0.06,
];
export const MAX_PARALLEL_BUILD_LINES = 3;
/** Daily imports of each resource that the open market always covers when goods can get through. */
const MARKET_FULL_COVER = 1.5;
const MARKET_COVER_SHARE = 0.62;
/** How much the market prices in stock held back from sale. Keeps a normal day near base prices. */
const PRICE_TIGHTNESS = 1.2;
/** Running dry always hurts a little, however small the gap. */
const MIN_SHORTAGE = 0.2;
const VALID_TARIFF_TIERS: readonly (0 | 0.1 | 0.25 | 0.5)[] = [0, 0.1, 0.25, 0.5];

function isCyberFlagActive(nation: NationState, flagKey: string, currentDay: number): boolean {
  const f = nation.flags[flagKey];
  if (!f || !f.value) return false;
  return f.expiresOnDay === undefined || currentDay < f.expiresOnDay;
}

/** Occupied people barely enlist: 1% of normal at full resistance, 2% as it nears zero. */
function getOccupiedRecruitShare(resistance: number): number {
  return resistance <= 0 ? 1 : 0.02 - 0.01 * (resistance / 100);
}

/** Who lives where and who already serves, summed once for the whole world. */
interface PeopleIndex {
  readonly cityPopByCountry: Map<NationId, number>;
  readonly homePopHeld: Map<NationId, number>;
  readonly citiesHeldAbroad: Map<NationId, CityState[]>;
  readonly fieldedK: Map<NationId, number>;
}

function indexPeople(state: GameState): PeopleIndex {
  const index: PeopleIndex = {
    cityPopByCountry: new Map(),
    homePopHeld: new Map(),
    citiesHeldAbroad: new Map(),
    fieldedK: new Map(),
  };
  const add = (sums: Map<NationId, number>, id: NationId, amount: number): void => {
    sums.set(id, (sums.get(id) ?? 0) + amount);
  };
  for (const city of Object.values(state.cities)) {
    add(index.cityPopByCountry, city.countryId, city.popM);
    if (city.controllerId === city.countryId) {
      add(index.homePopHeld, city.countryId, city.popM);
    } else {
      const held = index.citiesHeldAbroad.get(city.controllerId);
      if (held) held.push(city);
      else index.citiesHeldAbroad.set(city.controllerId, [city]);
    }
  }
  for (const u of Object.values(state.units)) {
    const bp = UNIT_BLUEPRINTS[u.type];
    if (!bp || u.hp <= 0 || u.isInsurgent) continue;
    add(index.fieldedK, u.nationId, bp.manpowerK * clamp(u.hp / Math.max(1, u.maxHp), 0.25, 1));
  }
  return index;
}

export function computeNationManpowerCapK(state: GameState, nation: NationState, people = indexPeople(state)): number {
  const corePopTotalM = people.cityPopByCountry.get(nation.id) ?? 0;
  const corePopHeldM = people.homePopHeld.get(nation.id) ?? 0;
  let foreignPopM = 0;
  for (const city of people.citiesHeldAbroad.get(nation.id) ?? []) {
    // A city stands for its share of the whole country's people, the same way home cities do.
    const countryPopM = state.nations[city.countryId]?.popM ?? city.popM;
    const share = city.popM / Math.max(0.01, people.cityPopByCountry.get(city.countryId) ?? city.popM);
    foreignPopM += countryPopM * share * getOccupiedRecruitShare(getSiteResistance(state, city));
  }
  const coreRatio = corePopTotalM > 0 ? clamp(corePopHeldM / corePopTotalM, 0.15, 1) : 1;
  const effectivePopM = Math.max(0.2, nation.popM * coreRatio + foreignPopM);
  const ratio = MOBILIZATION_POP_RATIO[nation.mobilizationTier] ?? 0.005;
  const totalMobilizableK = effectivePopM * 1000 * ratio;

  return Math.max(8, Math.round(totalMobilizableK - (people.fieldedK.get(nation.id) ?? 0)));
}

interface InternalMacroMetrics {
  readonly targetInflation: number;
  readonly targetStability: number;
  readonly estDailySurplusB: number;
  readonly estAnnualGrowth: number;
  readonly dsi: number;
  readonly effectiveYield: number;
  readonly moneyPrintRatio: number;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function safeNum(v: number, fallback = 0): number {
  return Number.isFinite(v) ? v : fallback;
}

export function dsiToCreditRating(dsi: number): CreditRating {
  if (dsi < 0.55) return "AAA";
  if (dsi < 0.9) return "AA";
  if (dsi < 1.25) return "A";
  if (dsi < 1.8) return "BBB";
  return "JUNK";
}

const CREDIT_LADDER: readonly CreditRating[] = ["AAA", "AA", "A", "BBB", "JUNK"];

function lowerCreditRating(rating: CreditRating, notches: number): CreditRating {
  const idx = CREDIT_LADDER.indexOf(rating) + Math.max(0, Math.round(notches));
  return CREDIT_LADDER[Math.min(CREDIT_LADDER.length - 1, idx)];
}

function computeFiscalTradeRevenueB(nation: NationState, state: GameState, gdpB: number): number {
  // 1. Customs & tariff revenue with Laffer import-contraction elasticity
  let extraTariffSum = 0;
  let extraTariffPeers = 0;
  for (const edge of Object.values(nation.relations)) {
    if (edge.tariffExtra > 0) {
      extraTariffSum += edge.tariffExtra;
      extraTariffPeers++;
    }
  }
  const avgExtraTariff = extraTariffPeers > 0 ? Math.min(0.4, (extraTariffSum / 12) * 0.25) : 0;
  const effTariff = clamp(safeNum(nation.baseTariff, 0) + avgExtraTariff, 0, 0.75);
  const dailyImportBaseB = (gdpB * 0.14) / 365;
  const tradeVolumeFactor =
    Math.max(0.32, 1 - effTariff * 1.1) * (nation.swiftSanctioned ? 0.55 : 1.0);
  const tariffRevB = dailyImportBaseB * effTariff * tradeVolumeFactor;

  // 2. Customs income on goods moving under signed trade deals
  let dealVolume = 0;
  for (const edge of Object.values(nation.relations)) {
    const deal = edge.tradeDeal;
    if (!deal) continue;
    dealVolume +=
      deal.givesAmount * safeNum(state.spotPrices?.[deal.gives], BASE_SPOT_PRICES[deal.gives]) +
      deal.getsAmount * safeNum(state.spotPrices?.[deal.gets], BASE_SPOT_PRICES[deal.gets]);
  }
  const dealCustomsB = dealVolume * 0.5 * TRADE_UNIT_TO_DAILY_B;

  // 3. Net strategic resource export windfall / import fiscal burden
  const exportSanctionDiscount = nation.swiftSanctioned ? 0.65 : 1.0;
  let netResourceExportRevB = 0;
  for (const r of RESOURCE_KEYS) {
    const supply = safeNum(nation.resourceSupply?.[r], 0);
    const demand = safeNum(nation.resourceDemand?.[r], 0);
    const net = supply - demand;
    const spot = Math.max(1, safeNum(state.spotPrices?.[r], BASE_SPOT_PRICES[r]));
    if (net >= 0) {
      netResourceExportRevB += net * spot * TRADE_UNIT_TO_DAILY_B * exportSanctionDiscount;
    } else {
      netResourceExportRevB += net * spot * TRADE_UNIT_TO_DAILY_B * 0.45;
    }
  }

  return tariffRevB + dealCustomsB + netResourceExportRevB;
}

function computeMacroMetrics(
  nation: NationState,
  state: GameState,
  atWarOverride?: boolean,
): InternalMacroMetrics {
  const gdpB = Math.max(1, safeNum(nation.gdpB, 1));
  const debtB = Math.max(0, safeNum(nation.debtB, 0));
  const treasuryB = safeNum(nation.treasuryB, 0);
  const taxRate = clamp(safeNum(nation.taxRate, 0.25), 0.1, 0.5);
  const interestRate = clamp(safeNum(nation.interestRate, 0.045), 0, 0.15);
  const milSpendShare = clamp(safeNum(nation.milSpendShare, 0.03), 0.01, 0.35);
  const socialSpendShare = clamp(safeNum(nation.socialSpendShare, 0.15), 0.05, 0.3);
  const baseTariff = clamp(safeNum(nation.baseTariff, 0), 0, 0.5);
  const mobilizationTier = clamp(safeNum(nation.mobilizationTier, 0), 0, 3);
  const stability = clamp(safeNum(nation.stability, 65), 5, 98);
  const inflation = clamp(safeNum(nation.inflation, 0.024), -0.05, 1.0);
  const warExhaustion = clamp(safeNum(nation.warExhaustion, 0), 0, 100);
  const reserveCurrencyMod = Math.max(0.35, safeNum(nation.reserveCurrencyMod, 1));
  const engShortage = clamp(safeNum(nation.resourceShortage?.ENG, 0), 0, 1);

  const hasAgiT4 = nation.researchedTechs?.includes("AI_CHIPS_T4") ?? false;
  const atWar = atWarOverride ?? isNationAtWar(state, nation.id);

  // Annual real GDP growth equilibrium
  const rawGrowth =
    0.024 +
    (0.25 - taxRate) * 0.08 +
    (0.045 - interestRate) * 0.11 -
    Math.max(0, milSpendShare - 0.04) * 0.1 +
    (socialSpendShare - 0.15) * 0.04 -
    baseTariff * 0.025 +
    (hasAgiT4 ? 0.015 : 0) -
    engShortage * 0.03 -
    mobilizationTier * 0.012;
  const estAnnualGrowth = clamp(
    rawGrowth + sumNationModifiers(nation, "GROWTH", state.day),
    -0.25,
    0.18,
  );

  // Debt Stress Index (DSI) & Sovereign Bond Yield
  const rawDsi =
    debtB / Math.max(1, gdpB) / reserveCurrencyMod +
    2.8 * Math.max(0, inflation) +
    (atWar ? 0.2 : 0) +
    (nation.swiftSanctioned ? 0.4 : 0) -
    0.3 * (stability / 100);
  const dsi = clamp(rawDsi, 0, 8);
  const effectiveYield = clamp(
    Math.max(
      0.005,
      interestRate +
        Math.max(0, (dsi - 0.8) * 0.065) +
        sumNationModifiers(nation, "BOND_YIELD", state.day),
    ),
    0.005,
    0.45,
  );

  // Daily fiscal balance ($B/day)
  const cyberTaxMod = isCyberFlagActive(nation, "cyber_tax_drag", state.day) ? 0.8 : 1.0;
  const taxCollectionEfficiency = (0.7 + 0.3 * (stability / 100)) * cyberTaxMod;
  const taxRevB = (gdpB * taxRate * taxCollectionEfficiency) / 365;
  const tradeAndResourceRevB = computeFiscalTradeRevenueB(nation, state, gdpB);
  const dailyRevenueB = taxRevB + tradeAndResourceRevB;

  const primarySpendB = (gdpB * (milSpendShare + socialSpendShare)) / 365;
  const debtServiceB = (debtB * effectiveYield) / 365;
  const dailySpendB = primarySpendB + debtServiceB;

  const estDailySurplusB = dailyRevenueB - dailySpendB;

  // Debt monetization / money printing when JUNK-rated, running a deficit, and out of reserves
  let moneyPrintRatio = 0;
  if (dsi >= 1.8 && estDailySurplusB < 0 && treasuryB <= 0.5) {
    const dailyGdpB = Math.max(1, gdpB) / 365;
    moneyPrintRatio = clamp(-estDailySurplusB / (dailyGdpB * 0.15), 0, 2.0);
  }

  const targetInflation = clamp(
    0.02 +
      0.35 * moneyPrintRatio +
      0.22 * engShortage +
      0.14 * baseTariff -
      0.15 * (taxRate - 0.25) -
      0.58 * (interestRate - 0.045),
    -0.01,
    0.85,
  );

  const targetStability = clamp(
    66 -
      75 * (taxRate - 0.25) +
      110 * (socialSpendShare - 0.15) -
      115 * Math.max(0, inflation - 0.03) -
      0.45 * warExhaustion -
      mobilizationTier * 5,
    5,
    98,
  );

  return {
    targetInflation,
    targetStability,
    estDailySurplusB,
    estAnnualGrowth,
    dsi,
    effectiveYield,
    moneyPrintRatio,
  };
}

export function previewMacroEquilibrium(
  nation: NationState,
  state: GameState,
): {
  targetInflation: number;
  targetStability: number;
  estDailySurplusB: number;
  estAnnualGrowth: number;
} {
  const m = computeMacroMetrics(nation, state);
  return {
    targetInflation: m.targetInflation,
    targetStability: m.targetStability,
    estDailySurplusB: m.estDailySurplusB,
    estAnnualGrowth: m.estAnnualGrowth,
  };
}

function updateChokepointDisruptions(state: GameState): void {
  const navalUnits = Object.values(state.units).filter(
    (u) => u.hp > 0 && (u.type === "CARRIER_GROUP" || u.type === "MISSILE_SUB"),
  );

  for (const cp of Object.values(state.chokepoints)) {
    cp.disruptors ??= [];
    if (cp.blockadedBy && !cp.disruptors.includes(cp.blockadedBy)) {
      cp.disruptors.push(cp.blockadedBy);
    }
    cp.disruptors = cp.disruptors.filter((nid) => {
      const nat = state.nations[nid];
      if (!nat?.alive) return false;
      const lifted = nat.flags[`cp_lifted_${cp.id}`];
      if (lifted?.value && (lifted.expiresOnDay === undefined || state.day < lifted.expiresOnDay)) {
        return false;
      }
      return true;
    });
    cp.blockadedBy = cp.disruptors[0];

    // A disruptor in cp.disruptors ONLY generates disruption from actual warships physically inside AoE
    let disruptorTarget = 0;
    for (const disruptorId of cp.disruptors) {
      const ships = countWarshipsInChokepointAoE(state, cp, disruptorId);
      const dVal = ships >= 3 ? 0.9 : ships === 2 ? 0.68 : ships === 1 ? 0.38 : 0;
      disruptorTarget = clamp(
        Math.max(disruptorTarget, dVal) + Math.min(disruptorTarget, dVal) * 0.35,
        0,
        0.95,
      );
    }

    // Active hostile warships contesting littorals or engaging each other inside the chokepoint AoE
    const aoeKm = getChokepointAoERadiusKm(cp);
    let combatDisruption = 0;
    const nationsInZone: NationId[] = [];
    for (const ship of navalUnits) {
      if (haversineKm(ship.pos, cp.pos) > aoeKm) continue;
      if (!nationsInZone.includes(ship.nationId)) {
        nationsInZone.push(ship.nationId);
      }
      const hostileToLittoral = cp.littorals.some((lit) =>
        areHostileOrAtWar(state, ship.nationId, lit),
      );
      if (hostileToLittoral) {
        combatDisruption += ship.type === "CARRIER_GROUP" ? 0.28 : 0.18;
      }
    }
    if (nationsInZone.length >= 2) {
      for (let i = 0; i < nationsInZone.length; i++) {
        for (let j = i + 1; j < nationsInZone.length; j++) {
          if (areHostileOrAtWar(state, nationsInZone[i], nationsInZone[j])) {
            combatDisruption += 0.38;
          }
        }
      }
    }

    // Clean up legacy crisis flags so empty disruptors + no hostile ships in AoE decay cleanly to 0
    if (cp.disruptors.length === 0 && combatDisruption === 0) {
      if (cp.id === "HORMUZ" && state.worldFlags.hormuz_closed) {
        state.worldFlags.hormuz_closed = false;
      }
      if (cp.id === "TAIWAN_STRAIT" && state.worldFlags.taiwan_quarantine) {
        state.worldFlags.taiwan_quarantine = false;
      }
      if (cp.id === "BAB_EL_MANDEB" && state.worldFlags.red_sea_crisis) {
        state.worldFlags.red_sea_crisis = false;
      }
    }

    const targetDisruption = clamp(Math.max(disruptorTarget, combatDisruption), 0, 0.95);
    if (targetDisruption >= cp.disruption) {
      cp.disruption = clamp(Math.round(targetDisruption * 1000) / 1000, 0, 0.95);
    } else {
      const next = cp.disruption + (targetDisruption - cp.disruption) * 0.55;
      cp.disruption = next < 0.02 ? 0 : clamp(Math.round(next * 1000) / 1000, 0, 0.95);
    }
  }
}

export function stepDailyEconomy(state: GameState): void {
  // 1. Update all 7 maritime chokepoints
  updateChokepointDisruptions(state);
  fadePriceShocks(state);
  syncHeldSites(state);

  // 2. Single pass over active units for upkeep
  const upkeepByNation: Record<NationId, number> = {};
  for (const unit of Object.values(state.units)) {
    const bp = UNIT_BLUEPRINTS[unit.type];
    if (!bp) continue;
    if (!unit.isInsurgent) {
      upkeepByNation[unit.nationId] = (upkeepByNation[unit.nationId] ?? 0) + bp.upkeepMilIC;
    }
  }

  // Reset per-nation aggregated GDP & resource supplies before summing cities
  for (const nation of Object.values(state.nations)) {
    const reg = nation.regional;
    const regionalUpkeep = reg
      ? 0.08 * reg.DRONES + 0.18 * reg.PLANES + 0.14 * reg.AIR_DEFENSE + 0.22 * reg.SRBM
      : 0;
    nation.activeUpkeepIC =
      Math.round(((upkeepByNation[nation.id] ?? 0) + regionalUpkeep) * 100) / 100;
    pruneNationModifiers(nation, state.day);
    nation.gdpB = 0;
    nation.resourceSupply.ENG = 0;
    nation.resourceSupply.MIN = 0;
    nation.resourceSupply.CHIP = 0;
  }

  // 3. Compound daily real GDP growth on core cities & aggregate controlled cities per nation
  const infraMilIcBonusByNation: Record<NationId, number> = {};

  for (const city of Object.values(state.cities)) {
    const controller = state.nations[city.controllerId];
    if (!controller || !controller.alive) continue;

    const isSettled = !isOccupiedSite(state, city) || getSiteResistance(state, city) <= 0;
    if (isSettled) {
      const dailyGrowthFactor = 1 + clamp(safeNum(controller.gdpGrowthAnnual, 0.02), -0.2, 0.16) / 365;
      city.baseGdpB = Math.max(0.1, city.baseGdpB * dailyGrowthFactor);
    }

    const falloutMod = city.nuclearFalloutTicks > 0 ? 0.25 : 1.0;
    const rawCityGdp = city.baseGdpB * city.infraLevel * city.nodeHealth * falloutMod;
    const supplyHealthMod = city.nodeHealth * (1 - city.supplyDamage * 0.35) * falloutMod;
    const rawInfraBonusIC =
      city.infraLevel > 1.0
        ? ((city.infraLevel - 1.0) / 0.25) * 0.8 * city.nodeHealth * falloutMod
        : 0;

    // Occupied cities pay out only what resistance leaves: 50% resistance, 50% income.
    const siteYield = getSiteYield(state, city);
    controller.gdpB += rawCityGdp * siteYield;
    for (const r of RESOURCE_KEYS) {
      controller.resourceSupply[r] += city.baseResources[r] * supplyHealthMod * siteYield;
    }
    if (rawInfraBonusIC > 0) {
      infraMilIcBonusByNation[controller.id] =
        (infraMilIcBonusByNation[controller.id] ?? 0) + rawInfraBonusIC * siteYield;
    }
  }

  for (const deposit of Object.values(state.deposits)) {
    const holder = state.nations[deposit.controllerId];
    if (!holder?.alive) continue;
    holder.resourceSupply[deposit.resource] += deposit.amount * getSiteYield(state, deposit);
  }

  // Apply tech multipliers, reshoring bonus, and compute resourceDemand per nation
  const armyUseByNation = computeArmyUse(state);
  const people = indexPeople(state);
  for (const nation of Object.values(state.nations)) {
    if (!nation.alive) {
      nation.gdpB = 0;
      nation.resourceDemand.ENG = 0;
      nation.resourceDemand.MIN = 0;
      nation.resourceDemand.CHIP = 0;
      nation.resourceNet.ENG = 0;
      nation.resourceNet.MIN = 0;
      nation.resourceNet.CHIP = 0;
      continue;
    }

    nation.gdpB = Math.max(0.5, nation.gdpB);
    if (nation.researchedTechs.includes("AI_CHIPS_T4")) {
      nation.gdpB *= 1.06;
    }

    // Slow domestic reshoring bonus when baseTariff >= 0.25
    const prevReshore =
      typeof nation.flags.reshoring_bonus?.value === "number"
        ? (nation.flags.reshoring_bonus.value as number)
        : 0;
    let nextReshore = prevReshore;
    if (nation.baseTariff >= 0.25) {
      nextReshore = clamp(
        prevReshore + (nation.baseTariff >= 0.5 ? 0.00075 : 0.00045),
        0,
        0.25,
      );
    } else if (prevReshore > 0 && nation.baseTariff === 0) {
      nextReshore = Math.max(0, prevReshore - 0.0002);
    }
    if (nextReshore > 0) {
      nation.flags.reshoring_bonus = { value: nextReshore, setOnDay: state.day };
      nation.resourceSupply.MIN *= 1 + nextReshore * 0.8;
      nation.resourceSupply.CHIP *= 1 + nextReshore;
    }

    if (nation.researchedTechs.includes("AI_CHIPS_T1")) {
      nation.resourceSupply.CHIP *= 1.3;
    }

    for (const r of RESOURCE_KEYS) {
      const bonus = sumNationModifiers(nation, INCOME_STAT[r], state.day);
      nation.resourceSupply[r] =
        Math.round(Math.max(0, nation.resourceSupply[r] + bonus) * 100) / 100;
    }

    // Resource demand: civilians + the army + unit/warhead construction + research
    const civRationMod = nation.mobilizationTier === 3 ? 0.75 : 1.0;

    let prodEng = 0;
    let prodMin = 0;
    let prodChip = 0;
    if (nation.productionQueue.length > 0) {
      const frontBp = UNIT_BLUEPRINTS[nation.productionQueue[0].unitType];
      if (frontBp) {
        const buildPace = clamp(
          Math.max(0.5, nation.dailyMilIC) / Math.max(4, frontBp.costMilIC),
          0.05,
          1.5,
        );
        prodEng += frontBp.resourceCost.ENG * buildPace * 0.35;
        prodMin += frontBp.resourceCost.MIN * buildPace * 0.45;
        prodChip += frontBp.resourceCost.CHIP * buildPace * 0.45;
      }
    }
    if ((nation.warheadQueue?.length ?? 0) > 0) {
      const activeCentrifuges = Math.min(2, nation.warheadQueue!.length);
      prodEng += 2.0 * activeCentrifuges;
      prodMin += 3.5 * activeCentrifuges;
      prodChip += 2.5 * activeCentrifuges;
    }

    const civil = getCivilianUse(nation.gdpB);
    const army = armyUseByNation[nation.id];
    const research = nation.activeResearch ? 0.35 + nation.dailyRD * 0.14 : nation.dailyRD * 0.06;
    nation.resourceDemand.ENG = round2(civil.ENG * civRationMod + army.ENG + prodEng);
    nation.resourceDemand.MIN = round2(civil.MIN + army.MIN + prodMin);
    nation.resourceDemand.CHIP = round2(civil.CHIP * civRationMod + army.CHIP + prodChip + research);
  }

  // 4. Clear Global Resource Trade & Automatic Stockpiles (+ stockpiles, - drains; 0 = real shortages!)
  const chokepointLossByRes: Record<ResourceKey, number> = { ENG: 0, MIN: 0, CHIP: 0 };
  for (const cp of Object.values(state.chokepoints)) {
    chokepointLossByRes.ENG += cp.disruption * cp.globalEngShare;
    chokepointLossByRes.CHIP += cp.disruption * cp.globalChipShare;
    chokepointLossByRes.MIN +=
      cp.disruption * (cp.globalEngShare * 0.45 + cp.globalChipShare * 0.25);
  }
  chokepointLossByRes.ENG = clamp(chokepointLossByRes.ENG, 0, 0.78);
  chokepointLossByRes.MIN = clamp(chokepointLossByRes.MIN, 0, 0.65);
  chokepointLossByRes.CHIP = clamp(chokepointLossByRes.CHIP, 0, 0.82);

  const majorIds = Object.keys(state.nations).filter(
    (id) => state.nations[id]?.alive && (state.nations[id].isMajor || MAJOR_POWERS.has(id)),
  );
  const sanctionDragByNation: Record<NationId, number> = {};
  for (const nation of Object.values(state.nations)) {
    if (!nation.alive) continue;
    let embargoes = 0;
    for (const mId of majorIds) {
      if (mId === nation.id) continue;
      const st = state.nations[mId]?.relations[nation.id]?.stance;
      if (st === "SANCTIONED_EMBARGOED" || st === "DECLARED_WAR") embargoes++;
    }
    sanctionDragByNation[nation.id] = clamp(
      (nation.swiftSanctioned ? 0.38 : 0) + embargoes * 0.1,
      0,
      0.75,
    );
  }

  // Signed deals move income between countries before anyone turns to the open market
  pruneTradeDeals(state);
  const tradeFlows = computeTradeFlows(state);
  for (const nation of Object.values(state.nations)) {
    const flow = tradeFlows[nation.id];
    nation.resourceFlow = {
      ENG: { home: 0, dealsIn: 0, dealsOut: 0, market: 0, army: 0 },
      MIN: { home: 0, dealsIn: 0, dealsOut: 0, market: 0, army: 0 },
      CHIP: { home: 0, dealsIn: 0, dealsOut: 0, market: 0, army: 0 },
    };
    if (!nation.alive) continue;
    for (const r of RESOURCE_KEYS) {
      const home = nation.resourceSupply[r];
      nation.resourceFlow[r] = {
        home,
        dealsIn: round2(flow.dealsIn[r]),
        dealsOut: round2(flow.dealsOut[r]),
        market: 0,
        army: round2(armyUseByNation[nation.id][r]),
      };
      nation.resourceSupply[r] = Math.max(0, home - flow.dealsOut[r] + flow.dealsIn[r]);
    }
  }

  for (const r of RESOURCE_KEYS) {
    let globalDemand = 0;
    let rawAccessibleSupply = 0;
    let globalExportPool = 0;
    let globalImportWant = 0;

    for (const nation of Object.values(state.nations)) {
      if (!nation.alive) continue;
      const supply = nation.resourceSupply[r];
      const demand = nation.resourceDemand[r];
      const drag = sanctionDragByNation[nation.id] ?? 0;
      const exportAccess = 1 - drag * 0.55;

      globalDemand += demand;
      rawAccessibleSupply += supply * exportAccess;

      const domesticSurplus = supply - demand;
      if (domesticSurplus > 0) {
        globalExportPool += domesticSurplus * exportAccess;
      } else if (domesticSurplus < 0) {
        globalImportWant += -domesticSurplus;
      }
    }

    const transitKeep = 1 - chokepointLossByRes[r];
    const accessibleSupply = Math.max(1, rawAccessibleSupply * transitKeep);
    const effectiveExportPool = globalExportPool * transitKeep;

    const priceMult = clamp(Math.pow((globalDemand * PRICE_TIGHTNESS) / Math.max(1, accessibleSupply), 1.4), 0.55, 4.5);
    const spotPrice =
      Math.round(BASE_SPOT_PRICES[r] * priceMult * (state.priceShocks?.[r] ?? 1) * 100) / 100;
    state.spotPrices[r] = spotPrice;

    const globalImportFillRatio =
      globalImportWant <= 0.01 ? 1 : clamp(effectiveExportPool / Math.max(1, globalImportWant), 0, 1);

    for (const nation of Object.values(state.nations)) {
      if (!nation.alive) continue;
      const domesticSupply = nation.resourceSupply[r];
      const demand = nation.resourceDemand[r];

      const drag = sanctionDragByNation[nation.id] ?? 0;
      let tradeAccess = globalImportFillRatio * (1 - drag * 0.85) * (1 - nation.baseTariff * 0.35);
      if (nation.creditRating === "JUNK" && nation.treasuryB <= 0.5) {
        tradeAccess *= 0.3;
      }
      tradeAccess = clamp(tradeAccess, 0, 1);

      // Merchants cover small needs in full and part of anything larger. The rest takes a deal, or drains the stockpile.
      const rawGap = Math.max(0, demand - domesticSupply);
      const smallNeed = Math.min(rawGap, MARKET_FULL_COVER);
      const commercialImports = (smallNeed + (rawGap - smallNeed) * MARKET_COVER_SHARE) * tradeAccess;
      const effectiveSupply = Math.round((domesticSupply + commercialImports) * 100) / 100;
      nation.resourceSupply[r] = effectiveSupply;
      if (nation.resourceFlow) {
        nation.resourceFlow[r].market = Math.round(commercialImports * 100) / 100;
      }

      const net = Math.round((effectiveSupply - demand) * 100) / 100;
      nation.resourceNet[r] = net;

      const cap = Math.max(0, nation.stockpileCap[r]);
      const curStock = clamp(nation.stockpile[r], 0, cap);

      if (net >= 0) {
        // Positive rate (+): automatically stockpiles up to capacity
        nation.stockpile[r] = Math.round(clamp(curStock + net, 0, cap) * 100) / 100;
        nation.resourceShortage[r] = 0;
      } else {
        // Negative rate (-): automatically drains from stockpile; hitting 0 triggers legitimate shortages!
        const deficit = -net;
        if (curStock >= deficit) {
          nation.stockpile[r] = Math.round((curStock - deficit) * 100) / 100;
          nation.resourceShortage[r] = 0;
        } else {
          const unmet = deficit - curStock;
          nation.stockpile[r] = 0;
          const rawShortage = demand <= 0.01 ? 0 : unmet / Math.max(0.5, demand);
          nation.resourceShortage[r] = clamp(
            Math.round(Math.max(MIN_SHORTAGE, rawShortage) * 1000) / 1000,
            0,
            1,
          );
        }
      }
    }
  }

  // 5. Update sovereign finances, credit rating, inflation/stability/approval, manpower, R&D, and production
  const warringNationsSet = new Set<NationId>();
  for (const nat of Object.values(state.nations)) {
    if (!nat.alive) continue;
    for (const [peerId, edge] of Object.entries(nat.relations)) {
      if (edge.stance === "DECLARED_WAR" && state.nations[peerId]?.alive) {
        warringNationsSet.add(nat.id);
        warringNationsSet.add(peerId);
      }
    }
  }

  for (const nation of Object.values(state.nations)) {
    if (!nation.alive) continue;

    const eq = computeMacroMetrics(nation, state, warringNationsSet.has(nation.id));
    const dailySurplusB = eq.estDailySurplusB;

    nation.dailySurplusB = Math.round(dailySurplusB * 1000) / 1000;
    nation.gdpGrowthAnnual = Math.round(eq.estAnnualGrowth * 10000) / 10000;
    nation.dsi = Math.round(eq.dsi * 1000) / 1000;
    nation.effectiveYield = Math.round(eq.effectiveYield * 10000) / 10000;
    nation.creditRating = lowerCreditRating(
      dsiToCreditRating(eq.dsi),
      sumNationModifiers(nation, "CREDIT_NOTCHES", state.day),
    );

    if (dailySurplusB >= 0) {
      if (nation.debtB > 0 && eq.dsi > 0.85) {
        const debtPaydown = Math.min(nation.debtB, dailySurplusB * 0.2);
        nation.debtB -= debtPaydown;
        nation.treasuryB += dailySurplusB - debtPaydown;
      } else {
        nation.treasuryB += dailySurplusB;
      }
    } else {
      const deficitB = -dailySurplusB;
      if (eq.dsi >= 1.8) {
        // JUNK credit: bond markets shut, forced to burn treasury down toward monetization
        if (nation.treasuryB >= deficitB) {
          nation.treasuryB -= deficitB;
        } else {
          const uncovered = deficitB - Math.max(0, nation.treasuryB);
          nation.treasuryB = 0;
          nation.debtB += uncovered * 0.4;
        }
      } else if (nation.treasuryB > Math.max(5, nation.gdpB * 0.015)) {
        const fromCash = Math.min(nation.treasuryB - 0.5, deficitB * 0.35);
        nation.treasuryB -= Math.max(0, fromCash);
        nation.debtB += deficitB - Math.max(0, fromCash);
      } else {
        const fromCash = nation.treasuryB > 1 ? Math.min(nation.treasuryB - 1, deficitB * 0.1) : 0;
        nation.treasuryB -= fromCash;
        nation.debtB += deficitB - fromCash;
      }
    }

    nation.treasuryB = Math.max(0, Math.round(nation.treasuryB * 100) / 100);
    nation.debtB = Math.max(0, Math.round(nation.debtB * 100) / 100);

    // Lerp inflation, stability, and approval smoothly
    nation.inflation = clamp(
      nation.inflation + (eq.targetInflation - nation.inflation) * 0.08,
      -0.02,
      0.9,
    );
    nation.stability = clamp(
      nation.stability + (eq.targetStability - nation.stability) * 0.06,
      5,
      98,
    );

    const targetApproval = clamp(
      22 +
        nation.stability * 0.62 +
        (nation.gdpGrowthAnnual - 0.02) * 240 -
        Math.max(0, nation.inflation - 0.035) * 85 -
        nation.warExhaustion * 0.35,
      5,
      96,
    );
    nation.approval = clamp(nation.approval + (targetApproval - nation.approval) * 0.06, 5, 96);

    // Posture-driven Manpower Pool mobilization (% of controlled population)
    const targetCapK = computeNationManpowerCapK(state, nation, people);
    nation.manpowerCapK = targetCapK;
    if (nation.manpowerPoolK < targetCapK) {
      const gap = targetCapK - nation.manpowerPoolK;
      const dailyRecruits = Math.max(0.35, gap * (0.035 + nation.mobilizationTier * 0.025));
      nation.manpowerPoolK = Math.min(
        targetCapK,
        Math.round((nation.manpowerPoolK + dailyRecruits) * 100) / 100,
      );
    } else if (nation.manpowerPoolK > targetCapK) {
      const excess = nation.manpowerPoolK - targetCapK;
      nation.manpowerPoolK = Math.max(
        targetCapK,
        Math.round((nation.manpowerPoolK - excess * 0.15) * 100) / 100,
      );
    }

    // Military Industrial Capacity (dailyMilIC) & R&D (dailyRD) output
    const cityInfraBonusIC = infraMilIcBonusByNation[nation.id] ?? 0;
    const out = computeGrossDailyMilOutput(nation, cityInfraBonusIC);
    nation.dailyRD =
      Math.round((out.dailyRD + sumNationModifiers(nation, "RD", state.day)) * 1000) / 1000;
    nation.dailyMilIC =
      Math.round((out.dailyMilIC + sumNationModifiers(nation, "MIL_IC", state.day)) * 1000) / 1000;
  }

  // 6. Passive city repair (+0.003/day, +45% w/ LOGISTICS_T1), supplyDamage & nuclearFalloutTicks decay (3x slower campaign pacing)
  for (const city of Object.values(state.cities)) {
    const controller = state.nations[city.controllerId];
    const hasLogisticsT1 = controller?.researchedTechs.includes("LOGISTICS_T1") ?? false;
    const nodeRepair = 0.003 * (hasLogisticsT1 ? 1.45 : 1.0);

    city.nodeHealth = clamp(city.nodeHealth + nodeRepair, 0.1, 1.0);
    city.supplyDamage = clamp(city.supplyDamage - 0.02, 0, 1.0);
    if (city.nuclearFalloutTicks > 0) {
      city.nuclearFalloutTicks = Math.max(0, city.nuclearFalloutTicks - 3);
    }
  }
}

/**
 * Computes gross daily Military Factory IC (`dailyMilIC`) and R&D (`dailyRD`) from defense budget
 * (`gdpB * milSpendShare`) with a sovereign arsenal base + concave industrial curve so small/medium
 * and wartime nations (Ukraine, Poland, Taiwan, Israel, etc.) always run active multi-line factories
 * while superpowers retain large industrial superiority.
 */
export function computeGrossDailyMilOutput(
  nation: Pick<
    NationState,
    "gdpB" | "milSpendShare" | "inflation" | "mobilizationTier" | "rdShareOfMil"
  >,
  cityInfraBonusIC = 0,
): { dailyMilIC: number; dailyRD: number } {
  const realPurchasingMod = 1 / (1 + Math.max(0, nation.inflation - 0.025));
  const mobBonus = MOBILIZATION_IC_BONUS[nation.mobilizationTier] ?? 1.0;
  const milBudgetB = Math.max(0.25, nation.gdpB * nation.milSpendShare);
  const dailyTotalMil =
    (1.6 + Math.pow(milBudgetB, 0.62) * 1.15) * realPurchasingMod * mobBonus;
  const rdShare = clamp(nation.rdShareOfMil, 0.1, 0.5);
  return {
    dailyRD: Math.round(dailyTotalMil * rdShare * 1000) / 1000,
    dailyMilIC: Math.round((dailyTotalMil * (1 - rdShare) + cityInfraBonusIC) * 1000) / 1000,
  };
}

/**
 * Net usable Military Factory IC/day available for building queued units.
 * Field upkeep gently dampens spare factory throughput (0.35x) and NEVER reduces factory output
 * below 45% of gross `dailyMilIC` or below 1.25 IC/day — so item #1 in a nation's build queue
 * ALWAYS builds actively and never stalls at 0%!
 */
export function computeEffectiveFactoryIC(nation: NationState, currentDay = 0): number {
  const liveGross = Math.max(nation.dailyMilIC, computeGrossDailyMilOutput(nation).dailyMilIC);
  const rawNet = liveGross - (nation.activeUpkeepIC + nation.garrisonUpkeepIC) * 0.35;
  const sabotageScale = isCyberFlagActive(nation, "cyber_sabotaged", currentDay) ? 0.45 : 1.0;
  const prodResourceScale =
    (1 - 0.6 * clamp(nation.resourceShortage.MIN, 0, 1)) *
    (1 - 0.45 * clamp(nation.resourceShortage.CHIP, 0, 1)) *
    sabotageScale;
  const usableBeforeShortage = Math.max(1.25, liveGross * 0.45, rawNet);
  return Math.max(0.35, usableBeforeShortage * prodResourceScale);
}

/**
 * Maximum Military IC a single unit assembly line can absorb per game-day, ensuring every unit
 * visibly progresses over its blueprint `buildDays` while excess national IC flows into parallel lines!
 */
export function computeUnitLineMaxDailyIC(
  nation: NationState,
  unitType: UnitType,
  totalIC: number,
): number {
  const bp = UNIT_BLUEPRINTS[unitType];
  const buildDays = Math.max(3, bp?.buildDays ?? 14);
  const lineSpeedMult =
    1 +
    nation.mobilizationTier * 0.08 +
    (nation.researchedTechs.includes("LOGISTICS_T2") ? 0.12 : 0);
  return (Math.max(1, totalIC) / buildDays) * lineSpeedMult;
}

/**
 * Smoothly advances `progressRD` and parallel unit assembly `progressIC` (safe at 60-144fps
 * every animation frame as well as on discrete 3-hour headless ticks).
 */
export function advanceProductionAndResearchProgress(state: GameState, dtHours: number): void {
  if (dtHours <= 0) return;
  const dtDays = clamp(dtHours / 24, 0, 1);

  for (const nation of Object.values(state.nations)) {
    if (!nation.alive) continue;

    if (nation.activeResearch) {
      const chipPenalty = 1 - 0.6 * clamp(nation.resourceShortage.CHIP, 0, 1);
      const aiT1Bonus = nation.researchedTechs.includes("AI_CHIPS_T1") ? 1.15 : 1.0;
      const sabotageMod = isCyberFlagActive(nation, "cyber_sabotaged", state.day) ? 0.45 : 1.0;
      const liveRD = Math.max(nation.dailyRD, computeGrossDailyMilOutput(nation).dailyRD);
      nation.activeResearch.progressRD = Math.min(
        nation.activeResearch.totalRD,
        nation.activeResearch.progressRD + liveRD * chipPenalty * aiT1Bonus * sabotageMod * dtDays,
      );
    }

    const hasWarheadsBuilding = (nation.warheadQueue?.length ?? 0) > 0;
    if (nation.productionQueue.length === 0 && !hasWarheadsBuilding) continue;

    let remainingStepIC = computeEffectiveFactoryIC(nation, state.day) * dtDays;

    // Advance active Nuclear Warhead enrichment lines first (heavy industrial sink!)
    if (nation.warheadQueue && nation.warheadQueue.length > 0) {
      const sabotageMod = isCyberFlagActive(nation, "cyber_sabotaged", state.day) ? 0.45 : 1.0;
      const warheadLineDailyIC = 3.5 * (1 + nation.mobilizationTier * 0.1) * sabotageMod;
      for (let w = 0; w < Math.min(2, nation.warheadQueue.length) && remainingStepIC > 0; w++) {
        const wh = nation.warheadQueue[w];
        if (wh.progressIC >= wh.totalIC) continue;
        const maxWhStep = warheadLineDailyIC * dtDays;
        const needed = wh.totalIC - wh.progressIC;
        const applied = Math.min(remainingStepIC, maxWhStep, needed);
        wh.progressIC += applied;
        remainingStepIC -= applied;
      }
    }

    // At most MAX_PARALLEL_BUILD_LINES (3) units can be actively constructed in parallel at once!
    let activeLinesUsed = 0;
    for (let i = 0; i < nation.productionQueue.length; i++) {
      const item = nation.productionQueue[i];
      const bp = UNIT_BLUEPRINTS[item.unitType];
      if (!bp) continue;

      if (item.totalIC <= 0) {
        const droneDiscount =
          item.unitType === "DRONE_SWARM" && nation.researchedTechs.includes("DRONES_T1")
            ? 0.8
            : 1.0;
        item.totalIC = Math.round(bp.costMilIC * droneDiscount * 100) / 100;
      }

      if (item.progressIC >= item.totalIC) continue;
      if (activeLinesUsed >= MAX_PARALLEL_BUILD_LINES) break;
      activeLinesUsed += 1;

      if (remainingStepIC > 0) {
        const maxStepLineIC =
          computeUnitLineMaxDailyIC(nation, item.unitType, item.totalIC) * dtDays;
        const needed = item.totalIC - item.progressIC;
        const applied = Math.min(remainingStepIC, maxStepLineIC, needed);
        item.progressIC += applied;
        remainingStepIC -= applied;
      }
    }
  }
}

/**
 * Deterministically completes finished R&D techs and spawns finished queued units on tick boundaries.
 */
export function completeReadyProductionAndResearch(state: GameState): void {
  for (const nation of Object.values(state.nations)) {
    if (!nation.alive) continue;

    if (
      nation.activeResearch &&
      nation.activeResearch.progressRD + 1e-6 >= nation.activeResearch.totalRD
    ) {
      const completedTechId = nation.activeResearch.techId;
      if (!nation.researchedTechs.includes(completedTechId)) {
        nation.researchedTechs.push(completedTechId);
      }
      nation.activeResearch = undefined;
      // Immediately upgrade all existing divisions, submarines, ships, wings & batteries on the map!
      upgradeNationUnits(state, nation.id);

      if (nation.id === state.playerNationId) {
        const techDef = TECH_BY_ID[completedTechId];
        if (techDef) {
          pushNewsWire(
            state,
            "WIRE",
            `R&D COMPLETE: ${techDef.name.toUpperCase()} DEPLOYED ACROSS ${nation.name.toUpperCase()} FORCES`,
            nation.id,
          );
        }
      }

      if (completedTechId === "AI_CHIPS_T4" && !state.worldFlags.agi_breakthrough_nation) {
        state.worldFlags.agi_breakthrough_nation = nation.id;
        pushNewsWire(
          state,
          "WIRE",
          `FRONTIER AGI BREAKTHROUGH: ${nation.name.toUpperCase()} ACTIVATES SOVEREIGN AGI WAR-ROOM`,
          nation.id,
        );
      }
    }

    if (nation.warheadQueue && nation.warheadQueue.length > 0) {
      for (let w = 0; w < nation.warheadQueue.length; w++) {
        const wh = nation.warheadQueue[w];
        if (wh.progressIC + 1e-6 >= wh.totalIC) {
          nation.nuclearWarheads += 1;
          nation.warheadQueue.splice(w, 1);
          w--;
          if (nation.id === state.playerNationId || nation.nuclearWarheads === 1) {
            pushNewsWire(
              state,
              "DEFCON",
              `${nation.name.toUpperCase()} COMPLETES STRATEGIC NUCLEAR WARHEAD (${nation.nuclearWarheads} READY)`,
              nation.id,
            );
          }
        }
      }
    }

    if (nation.productionQueue.length === 0) continue;

    for (let i = 0; i < nation.productionQueue.length; i++) {
      const item = nation.productionQueue[i];
      const bp = UNIT_BLUEPRINTS[item.unitType];
      if (!bp) continue;

      if (item.progressIC + 1e-6 >= item.totalIC && nation.manpowerPoolK >= bp.manpowerK) {
        const hasControlledCity = Object.values(state.cities).some(
          (c) => c.controllerId === nation.id,
        );
        if (!hasControlledCity) continue;

        nation.manpowerPoolK = Math.max(0, nation.manpowerPoolK - bp.manpowerK);
        if (isRegionalSupportUnitType(item.unitType)) {
          addRegionalSupportForUnitType(nation, item.unitType, 1);
        } else {
          const targetDeployCity = state.cities[item.deployCityId];
          if (targetDeployCity?.controllerId === nation.id && isOccupiedSite(state, targetDeployCity)) {
            ensureOccupationRecord(state, nation.id, targetDeployCity.countryId);
          }
          const deployPos = pickUnitDeployPosition(state, nation.id, item.deployCityId, bp.domain);
          spawnUnitForNation(state, nation.id, item.unitType, deployPos);
        }
        nation.productionQueue.splice(i, 1);
        i--;
      }
    }
  }
}

export function stepProductionAndResearch(state: GameState, dtHours: number): void {
  advanceProductionAndResearchProgress(state, dtHours);
  completeReadyProductionAndResearch(state);
}

function snapBaseTariff(v: number): 0 | 0.1 | 0.25 | 0.5 {
  let best: 0 | 0.1 | 0.25 | 0.5 = 0;
  let bestDist = Infinity;
  for (const tier of VALID_TARIFF_TIERS) {
    const d = Math.abs(v - tier);
    if (d < bestDist) {
      bestDist = d;
      best = tier;
    }
  }
  return best;
}

export function applyPolicyCommand(
  state: GameState,
  actorId: NationId,
  cmd: Extract<GameCommand, { type: "SET_POLICY" | "SET_STOCKPILE_MODE" | "BUILD_CITY_INFRA" }>,
): void {
  const nation = state.nations[actorId];
  if (!nation || !nation.alive) return;

  switch (cmd.type) {
    case "SET_POLICY": {
      if (cmd.taxRate !== undefined && Number.isFinite(cmd.taxRate)) {
        nation.taxRate = clamp(cmd.taxRate, 0.1, 0.5);
      }
      if (cmd.interestRate !== undefined && Number.isFinite(cmd.interestRate)) {
        nation.interestRate = clamp(cmd.interestRate, 0, 0.15);
      }
      if (cmd.milSpendShare !== undefined && Number.isFinite(cmd.milSpendShare)) {
        nation.milSpendShare = clamp(cmd.milSpendShare, 0.01, 0.35);
      }
      if (cmd.socialSpendShare !== undefined && Number.isFinite(cmd.socialSpendShare)) {
        nation.socialSpendShare = clamp(cmd.socialSpendShare, 0.05, 0.3);
      }
      if (cmd.rdShareOfMil !== undefined && Number.isFinite(cmd.rdShareOfMil)) {
        nation.rdShareOfMil = clamp(cmd.rdShareOfMil, 0.1, 0.5);
      }
      if (cmd.baseTariff !== undefined && Number.isFinite(cmd.baseTariff)) {
        nation.baseTariff = snapBaseTariff(cmd.baseTariff);
      }
      if (cmd.mobilizationTier !== undefined && Number.isFinite(cmd.mobilizationTier)) {
        const prevTier = nation.mobilizationTier;
        const nextTier = Math.round(clamp(cmd.mobilizationTier, 0, 3)) as MobilizationTier;
        nation.mobilizationTier = nextTier;
        const nextCapK = computeNationManpowerCapK(state, nation);
        nation.manpowerCapK = nextCapK;
        if (nextTier > prevTier && nextCapK > nation.manpowerPoolK) {
          const callupBoost = (nextCapK - nation.manpowerPoolK) * 0.45;
          nation.manpowerPoolK = Math.round((nation.manpowerPoolK + callupBoost) * 100) / 100;
        }
      }
      if (cmd.protectedReserveRatio !== undefined && Number.isFinite(cmd.protectedReserveRatio)) {
        const nextRatio = clamp(cmd.protectedReserveRatio, 0, 1);
        const deltaRatio = nextRatio - nation.protectedReserveRatio;
        if (deltaRatio > 0 && nation.treasuryB > 0) {
          const convertedB = nation.treasuryB * deltaRatio;
          const frictionFeeB = convertedB * 0.12;
          nation.treasuryB = Math.max(0, Math.round((nation.treasuryB - frictionFeeB) * 100) / 100);
        }
        nation.protectedReserveRatio = nextRatio;
      }
      // Immediately refresh dailyMilIC & dailyRD so Military Factory capacity updates in 0ms!
      const freshOut = computeGrossDailyMilOutput(nation);
      nation.dailyMilIC = freshOut.dailyMilIC + sumNationModifiers(nation, "MIL_IC", state.day);
      nation.dailyRD = freshOut.dailyRD + sumNationModifiers(nation, "RD", state.day);
      break;
    }

    case "SET_STOCKPILE_MODE": {
      if (
        (cmd.resource === "ENG" || cmd.resource === "MIN" || cmd.resource === "CHIP") &&
        (cmd.mode === "HOLD" || cmd.mode === "FILL" || cmd.mode === "RELEASE")
      ) {
        nation.stockpileMode[cmd.resource] = cmd.mode;
      }
      break;
    }

    case "BUILD_CITY_INFRA": {
      const city = state.cities[cmd.cityId];
      if (!city || city.controllerId !== actorId) return;

      let costB: number;
      if (cmd.kind === "INFRA") {
        if (city.infraLevel >= 2.4) return;
        costB = 20;
      } else if (cmd.kind === "ENERGY_HUB") {
        costB = 18;
      } else if (cmd.kind === "CHIP_FAB") {
        costB = 30;
      } else if (cmd.kind === "FORTIFY") {
        if ((city.fortLevel ?? 0) >= 3) return;
        costB = 15;
      } else {
        return;
      }

      // Strictly require cash on hand in Funds (treasuryB) — cannot buy city upgrades at $0!
      if (nation.treasuryB < costB) return;
      nation.treasuryB = Math.round((nation.treasuryB - costB) * 100) / 100;

      const falloutMod = city.nuclearFalloutTicks > 0 ? 0.25 : 1.0;
      const siteYield = getSiteYield(state, city);
      const supplyHealthMod =
        city.nodeHealth * (1 - city.supplyDamage * 0.35) * falloutMod * siteYield;

      if (cmd.kind === "INFRA") {
        const prevInfra = city.infraLevel;
        city.infraLevel = clamp(Math.round((city.infraLevel + 0.25) * 100) / 100, 0.5, 2.5);
        const addedInfra = city.infraLevel - prevInfra;
        nation.gdpB = Math.max(
          0.5,
          Math.round(
            (nation.gdpB + city.baseGdpB * addedInfra * city.nodeHealth * falloutMod * siteYield) * 100,
          ) / 100,
        );
        nation.dailyMilIC =
          Math.round(
            (nation.dailyMilIC + (addedInfra / 0.25) * 0.8 * city.nodeHealth * falloutMod * siteYield) *
              1000,
          ) / 1000;
        for (const r of RESOURCE_KEYS) {
          nation.stockpileCap[r] = Math.round(nation.stockpileCap[r] * 1.15 * 10) / 10;
        }
      } else if (cmd.kind === "ENERGY_HUB") {
        city.baseResources.ENG = Math.round((city.baseResources.ENG + 10) * 100) / 100;
        nation.resourceSupply.ENG =
          Math.round((nation.resourceSupply.ENG + 10 * supplyHealthMod) * 100) / 100;
        nation.resourceNet.ENG =
          Math.round((nation.resourceSupply.ENG - nation.resourceDemand.ENG) * 100) / 100;
      } else if (cmd.kind === "CHIP_FAB") {
        city.baseResources.CHIP = Math.round((city.baseResources.CHIP + 12) * 100) / 100;
        const chipMult = nation.researchedTechs.includes("AI_CHIPS_T1") ? 1.3 : 1.0;
        nation.resourceSupply.CHIP =
          Math.round((nation.resourceSupply.CHIP + 12 * chipMult * supplyHealthMod) * 100) / 100;
        nation.resourceNet.CHIP =
          Math.round((nation.resourceSupply.CHIP - nation.resourceDemand.CHIP) * 100) / 100;
      } else if (cmd.kind === "FORTIFY") {
        city.fortLevel = Math.min(3, (city.fortLevel ?? 0) + 1);
      }
      break;
    }
  }
}
