import {
  AUTOCRACIES_2024,
  BRICS_CORE,
  BRICS_MULTIVECTOR,
  COUNTRY_GEOM_BY_ID,
  getCountryColor,
  HYBRID_REGIMES_2024,
  MAJOR_POWERS,
  NATION_OVERRIDES_2024,
  NATO_MEMBERS,
  NUCLEAR_ARSENALS_2024,
  US_PACIFIC_MIDEAST_PARTNERS,
  WORLD_CHOKEPOINTS,
  WORLD_CITIES,
  WORLD_COUNTRIES,
} from "../data/scenario-2024";
import { planAICommands } from "./ai";
import { createCity } from "./cities";
import { snapshotHostilitiesBorderBaseline } from "./conflict";
import { dailyDiplomacyPieces, executeDiploCommand, stepDailyDiplomacyAndOccupation } from "./diplomacy";
import {
  advanceProductionAndResearchProgress,
  applyPolicyCommand,
  BASE_SPOT_PRICES,
  completeReadyProductionAndResearch,
  computeGrossDailyMilOutput,
  MOBILIZATION_POP_RATIO,
  previewMacroEquilibrium,
  stepDailyEconomy,
} from "./economy";
import { executeEventOrPoliticsCommand, stepEventsAndPoliticsDaily, triggerOpeningEvents } from "./events";
import { frontlineAndSupplyPieces, seedInitialFrontline2024, stepFrontlinesAndSupply } from "./frontline";
import { snapToNearestPermittedLand } from "./nav";
import { createDeposits } from "./occupation";
import { computeStateHash, createSeedState } from "./prng";
import { signTradeDeal } from "./trade";
import type {
  AIDoctrineArchetype,
  BilateralEdge,
  BlocId,
  ChokepointState,
  CityState,
  CommandTransport,
  DiploStance,
  GameCommand,
  GameState,
  NationId,
  NationState,
  RegimeType,
  StampedCommand,
} from "./types";
import {
  advanceContinuousMotion,
  executeWarfareCommand,
  seedInitialMilitary2024,
  warfareTickPieces,
} from "./warfare";

export const START_DATE_UTC_MS = Date.UTC(2024, 10, 6, 12, 0, 0); // Nov 6, 2024 12:00 UTC
export const HOURS_PER_TICK = 3;
export const TICKS_PER_DAY = 8;

function makeEdge(
  stance: DiploStance,
  relation: number,
  threat = 0,
  extra?: Partial<BilateralEdge>,
): BilateralEdge {
  return {
    stance,
    relation,
    threat,
    tariffExtra: stance === "RIVAL_TARIFFED" ? 0.35 : 0,
    guarantee: false,
    advisorTier: 0,
    fundingOpposition: false,
    fundingSeparatists: false,
    truceUntilTick: 0,
    cooldownUntilTick: 0,
    ...extra,
  };
}

function setMutualStance(
  nations: Record<NationId, NationState>,
  a: NationId,
  b: NationId,
  stance: DiploStance,
  relation: number,
  threatAtoB = 0,
  threatBtoA = 0,
): void {
  if (!nations[a] || !nations[b] || a === b) return;
  nations[a].relations[b] = makeEdge(stance, relation, threatBtoA);
  nations[b].relations[a] = makeEdge(stance, relation, threatAtoB);
}

/** Single-player loopback command bus (drop-in swappable with WebSocket/WebRTC lockstep transport). */
export class LocalLoopbackTransport implements CommandTransport {
  private queue: StampedCommand[] = [];
  private seq = 0;
  private getCurrentTick: () => number;

  constructor(getCurrentTick: () => number) {
    this.getCurrentTick = getCurrentTick;
  }

  submit(actorNationId: NationId, command: GameCommand): void {
    this.seq += 1;
    const tick = this.getCurrentTick() + 1;
    this.queue.push({
      id: `cmd_${tick}_${this.seq}`,
      tick,
      actorNationId,
      seq: this.seq,
      command,
    });
  }

  drainForTick(tick: number): StampedCommand[] {
    const ready: StampedCommand[] = [];
    const future: StampedCommand[] = [];
    for (const item of this.queue) {
      if (item.tick <= tick) ready.push(item);
      else future.push(item);
    }
    this.queue = future;
    return ready;
  }
}

export function createInitialGameState(playerNationId: NationId = "USA", seed = 20241106): GameState {
  const nations: Record<NationId, NationState> = {};
  const cities: Record<string, CityState> = {};
  const chokepoints: Record<string, ChokepointState> = {};

  for (const c of WORLD_COUNTRIES) {
    const ov = NATION_OVERRIDES_2024[c.id];
    const isNato = NATO_MEMBERS.has(c.id);
    const isBrics = BRICS_CORE.has(c.id);
    const isPartner = US_PACIFIC_MIDEAST_PARTNERS.has(c.id);

    const bloc: BlocId = ov?.bloc ?? (isNato ? "WESTERN_NATO" : isBrics ? "EURASIAN_BRICS" : "NON_ALIGNED");
    const regimeType: RegimeType =
      ov?.regimeType ??
      (AUTOCRACIES_2024.has(c.id)
        ? "AUTOCRACY"
        : HYBRID_REGIMES_2024.has(c.id)
          ? "HYBRID_POPULIST"
          : "LIBERAL_DEMOCRACY");

    const alignX =
      ov?.alignX ??
      (isNato ? 74 : isPartner ? 62 : isBrics ? -80 : BRICS_MULTIVECTOR.has(c.id) ? -14 : 0);
    const alignY = ov?.alignY ?? (isNato ? 58 : regimeType === "AUTOCRACY" ? -48 : 15);
    const aiArchetype: AIDoctrineArchetype =
      ov?.aiArchetype ??
      (c.gdpB > 1500
        ? "ECONOMIC_TECHNOCRAT"
        : regimeType === "AUTOCRACY"
          ? "FORTRESS_DETERRENCE"
          : "OPPORTUNIST_REGIONAL");

    const debtRatio = ov?.debtRatio ?? (c.gdpB > 800 ? 0.78 : 0.52);
    const mobTier = ov?.mobilizationTier ?? 0;
    const conscriptRatio = MOBILIZATION_POP_RATIO[mobTier];
    const initialPoolK = Math.max(12, Math.round(c.popM * 1000 * conscriptRatio));

    nations[c.id] = {
      id: c.id,
      name: c.name,
      continent: c.continent,
      color: getCountryColor(c.id),
      popM: c.popM,
      isMajor: MAJOR_POWERS.has(c.id),
      alive: true,

      regimeType,
      politicalPower: MAJOR_POWERS.has(c.id) ? 95 : 65,
      approval: regimeType === "LIBERAL_DEMOCRACY" ? 54 : 62,
      stability: c.id === "UKR" ? 64 : c.id === "RUS" ? 68 : 72,
      warExhaustion: c.id === "UKR" ? 38 : c.id === "RUS" ? 24 : c.id === "ISR" ? 18 : 0,
      regimeCohesion: 76,
      warSupport: c.id === "UKR" ? 0.84 : c.id === "RUS" ? 0.72 : 0.65,
      credibility: 1.0,
      nextElectionDay: regimeType === "AUTOCRACY" ? 99999 : 365 * 2 + ((c.id.charCodeAt(0) * 17) % 540),

      foreignDoctrine:
        ov?.foreignDoctrine ?? (isNato ? "MULTILATERAL_COALITION" : "SOVEREIGN_REALISM"),
      economicDoctrine:
        ov?.economicDoctrine ??
        (regimeType === "LIBERAL_DEMOCRACY" ? "FREE_MARKET_GLOBALISM" : "STATE_INDUSTRIAL_POLICY"),
      governanceDoctrine:
        ov?.governanceDoctrine ??
        (regimeType === "AUTOCRACY" ? "MARTIAL_LAW_CENSORSHIP" : "OPEN_PLURALISM"),
      doctrineCooldownUntilDay: 0,
      aiArchetype,

      bloc,
      alignX,
      alignY,
      relations: {},

      gdpB: c.gdpB,
      gdpGrowthAnnual: 0.024,
      treasuryB: Math.max(4, Math.round(c.gdpB * 0.045)),
      debtB: Math.round(c.gdpB * debtRatio),
      protectedReserveRatio: ov?.protectedReserveRatio ?? (isBrics ? 0.5 : 0.15),
      reserveCurrencyMod: ov?.reserveCurrencyMod ?? 1.0,
      creditRating: debtRatio > 1.3 ? "A" : "AA",
      effectiveYield: ov?.interestRate ?? 0.042,
      dsi: debtRatio,
      inflation: c.id === "RUS" ? 0.085 : c.id === "TUR" ? 0.18 : 0.026,
      dailySurplusB: 0,
      dailyMilIC: 5,
      dailyRD: 2,
      activeUpkeepIC: 0,
      garrisonUpkeepIC: 0,
      garrisonManpowerReqK: 0,
      swiftSanctioned: ov?.swiftSanctioned ?? false,

      taxRate: ov?.taxRate ?? 0.25,
      interestRate: ov?.interestRate ?? 0.042,
      milSpendShare: ov?.milSpendShare ?? 0.024,
      socialSpendShare: ov?.socialSpendShare ?? 0.16,
      rdShareOfMil: 0.25,
      baseTariff: c.id === "USA" ? 0.1 : 0,
      mobilizationTier: mobTier,

      resourceSupply: { ENG: 0, MIN: 0, CHIP: 0 },
      resourceDemand: { ENG: 0, MIN: 0, CHIP: 0 },
      resourceNet: { ENG: 0, MIN: 0, CHIP: 0 },
      resourceShortage: { ENG: 0, MIN: 0, CHIP: 0 },
      stockpile: {
        ENG: Math.max(15, Math.round(c.gdpB * 0.05)),
        MIN: Math.max(12, Math.round(c.gdpB * 0.04)),
        CHIP: Math.max(10, Math.round(c.gdpB * 0.035)),
      },
      stockpileCap: {
        ENG: Math.max(90, Math.round(c.gdpB * 0.28)),
        MIN: Math.max(80, Math.round(c.gdpB * 0.24)),
        CHIP: Math.max(70, Math.round(c.gdpB * 0.22)),
      },
      stockpileMode: { ENG: "HOLD", MIN: "HOLD", CHIP: "HOLD" },
      manpowerPoolK: initialPoolK,
      manpowerCapK: initialPoolK,

      researchedTechs: [...(ov?.startingTechs ?? [])],
      productionQueue: [],
      warheadQueue: [],
      satellites:
        c.id === "USA"
          ? { ISR: 1, GPS: 1, SBIRS: 1 }
          : c.id === "CHN" || c.id === "RUS"
            ? { ISR: 1, GPS: 1, SBIRS: 0 }
            : { ISR: 0, GPS: 0, SBIRS: 0 },
      cyberBandwidth: MAJOR_POWERS.has(c.id) ? 65 : 40,
      cyberCooldowns: {},
      firewallImmunityUntilTick: 0,
      nuclearWarheads: NUCLEAR_ARSENALS_2024[c.id] ?? 0,
      nuclearAuthorized: false,
      defcon: (NUCLEAR_ARSENALS_2024[c.id] ?? 0) > 0 ? 4 : undefined,
      regional: {
        DRONES: 0,
        PLANES: 0,
        AIR_DEFENSE: 0,
        SRBM: 0,
        srbmAutoFire: true,
      },

      occupations: {},
      flags: {},
    };
  }

  // Seed Nov 2024 NATO Alliance Web
  const natoArr = [...NATO_MEMBERS].filter((id) => Boolean(nations[id]));
  for (let i = 0; i < natoArr.length; i++) {
    for (let j = i + 1; j < natoArr.length; j++) {
      setMutualStance(nations, natoArr[i], natoArr[j], "ALLY", 72);
    }
  }

  // Seed US Indo-Pacific & Mideast Guarantees / Partnerships
  for (const pid of US_PACIFIC_MIDEAST_PARTNERS) {
    if (!nations[pid]) continue;
    setMutualStance(nations, "USA", pid, pid === "JPN" || pid === "KOR" || pid === "AUS" ? "ALLY" : "STRATEGIC_PARTNER", 75);
    nations.USA.relations[pid].guarantee = true;
  }

  // Seed Eurasian / BRICS Strategic Partnerships
  setMutualStance(nations, "CHN", "RUS", "STRATEGIC_PARTNER", 66);
  setMutualStance(nations, "RUS", "BLR", "ALLY", 84);
  setMutualStance(nations, "RUS", "IRN", "STRATEGIC_PARTNER", 62);
  setMutualStance(nations, "RUS", "PRK", "ALLY", 70);
  setMutualStance(nations, "CHN", "PAK", "STRATEGIC_PARTNER", 68);

  // Active Nov 6, 2024 Border Conflicts, Sanctions & Flashpoints
  setMutualStance(nations, "RUS", "UKR", "PROXY_HOSTILITY", -100, 95, 65);
  if (nations.RUS && nations.UKR) {
    nations.RUS.relations.UKR.conflictStartedDay = -15;
    nations.UKR.relations.RUS.conflictStartedDay = -15;
  }
  for (const west of ["USA", "GBR", "FRA", "DEU", "POL", "CAN", "JPN"]) {
    if (!nations[west]) continue;
    setMutualStance(nations, west, "UKR", "STRATEGIC_PARTNER", 76);
    nations[west].relations.UKR.advisorTier = 2;
    nations[west].relations.RUS = makeEdge("SANCTIONED_EMBARGOED", -82, 72);
    nations.RUS.relations[west] = makeEdge("SANCTIONED_EMBARGOED", -82, 58);
  }

  // Taiwan Strait Rivalries
  setMutualStance(nations, "CHN", "TWN", "RIVAL_TARIFFED", -68, 82, 35);
  setMutualStance(nations, "USA", "CHN", "RIVAL_TARIFFED", -38, 54, 52);

  // Middle East Proxy Flashpoint
  for (const foe of ["IRN", "SYR", "LBN", "YEM"]) {
    if (!nations[foe] || !nations.ISR) continue;
    nations.ISR.relations[foe] = makeEdge("PROXY_HOSTILITY", -92, 78, { conflictStartedDay: 0 });
    nations[foe].relations.ISR = makeEdge("PROXY_HOSTILITY", -92, 80, { conflictStartedDay: 0 });
  }
  if (nations.USA && nations.IRN) {
    nations.USA.relations.IRN = makeEdge("SANCTIONED_EMBARGOED", -85, 55);
    nations.IRN.relations.USA = makeEdge("SANCTIONED_EMBARGOED", -85, 76);
  }
  if (nations.USA && nations.PRK) {
    nations.USA.relations.PRK = makeEdge("SANCTIONED_EMBARGOED", -90, 50);
    nations.PRK.relations.USA = makeEdge("SANCTIONED_EMBARGOED", -90, 82);
  }

  // Populate Cities
  for (const seed of WORLD_CITIES) cities[seed.id] = createCity(seed);

  // Populate 7 Maritime Chokepoints
  for (const cp of WORLD_CHOKEPOINTS) {
    chokepoints[cp.id] = {
      id: cp.id,
      name: cp.name,
      pos: { lon: cp.lon, lat: cp.lat },
      radiusKm: cp.radiusKm,
      globalEngShare: cp.globalEngShare,
      globalChipShare: cp.globalChipShare,
      littorals: [...cp.littorals],
      disruption: cp.id === "BAB_EL_MANDEB" ? 0.32 : 0,
      disruptors: cp.id === "BAB_EL_MANDEB" ? ["YEM"] : [],
    };
  }

  const rngState = createSeedState(seed);
  const state: GameState = {
    version: 1,
    scenarioId: "NOV_2024",
    tick: 0,
    day: 0,
    startDateUtcMs: START_DATE_UTC_MS,
    simTimestampUtcMs: START_DATE_UTC_MS,
    rngState,
    stateHash: 0,

    playerNationId: nations[playerNationId] ? playerNationId : "USA",
    defcon: 4,
    globalEscalation: 38,
    natoCohesion: 68,
    spotPrices: { ...BASE_SPOT_PRICES },

    nations,
    cities,
    deposits: createDeposits(),
    chokepoints,
    units: {},
    strikes: {},
    impacts: [],
    cyberEffects: [],
    occupationGrids: {},

    activeEvents: [],
    pendingPeaceDeals: [],
    delayedEvents: [],
    firedOnceGlobal: [],
    firedOnceCountry: {},
    worldFlags: {
      red_sea_crisis: true,
    },
    newsWire: [],
  };

  seedInitialFrontline2024(state);
  snapshotHostilitiesBorderBaseline(state, "RUS", "UKR");
  seedInitialMilitary2024(state);

  // Initialize every nation's default unit spawnPoint to ~its Capital (or primary controlled city / country centroid)
  for (const nat of Object.values(state.nations)) {
    let capCity: CityState | undefined;
    let bestCity: CityState | undefined;
    for (const city of Object.values(state.cities)) {
      if (city.controllerId !== nat.id) continue;
      if (city.isCapital) {
        capCity = city;
        break;
      }
      if (!bestCity || city.vp > bestCity.vp) {
        bestCity = city;
      }
    }
    const chosenCity = capCity ?? bestCity;
    const geom = COUNTRY_GEOM_BY_ID[nat.id];
    const rawPos = chosenCity
      ? chosenCity.pos
      : geom
        ? { lon: geom.labelPos[0], lat: geom.labelPos[1] }
        : { lon: 0, lat: 20 };
    const snapped = snapToNearestPermittedLand(state, nat.id, rawPos, 12);
    nat.spawnPoint = snapped ? { lon: snapped.point.lon, lat: snapped.point.lat } : { ...rawPos };
    nat.spawnLabel = chosenCity ? chosenCity.name : nat.name;
  }

  stepDailyEconomy(state);
  signTradeDeal(state, "CHN", "RUS");
  stepFrontlinesAndSupply(state, HOURS_PER_TICK);
  state.stateHash = computeStateHash(
    state.tick,
    state.defcon,
    state.globalEscalation,
    state.rngState,
    Object.keys(state.units).length,
  );

  return state;
}

/** Called when player clicks [ ASSUME COMMAND ] in the Nov 2024 Lobby. */
export function startCampaignForPlayer(baseState: GameState, playerNationId: NationId): GameState {
  const state: GameState = structuredClone(baseState);
  state.playerNationId = state.nations[playerNationId] ? playerNationId : "USA";
  state.activeEvents = [];
  state.newsWire = [];
  state.firedOnceGlobal = [];
  state.firedOnceCountry = {};
  delete state.worldFlags.opening_events_seeded;
  triggerOpeningEvents(state);
  return state;
}

export function applyGameCommand(state: GameState, actorId: NationId, cmd: GameCommand): void {
  if (!state.nations[actorId]) return;
  switch (cmd.type) {
    case "SET_POLICY":
    case "SET_STOCKPILE_MODE":
    case "BUILD_CITY_INFRA":
      applyPolicyCommand(state, actorId, cmd);
      break;
    case "MOVE_UNITS":
    case "PARADROP_UNIT":
    case "TOGGLE_UNIT_MODE":
    case "LAUNCH_STRIKE":
    case "AUTHORIZE_NUCLEAR":
    case "SET_REGIONAL_POSTURE":
    case "CAST_CYBER":
    case "QUEUE_PRODUCTION":
    case "CANCEL_PRODUCTION":
    case "START_TECH":
    case "SET_SPAWN_POINT":
    case "BUILD_NUCLEAR_WARHEAD":
    case "CANCEL_NUCLEAR_WARHEAD":
    case "LAUNCH_SATELLITE":
    case "EXEC_CYBER_OP":
      executeWarfareCommand(state, actorId, cmd);
      break;
    case "DIPLO_ACTION":
    case "SET_OCCUPATION_LAW":
    case "RESOLVE_PEACE_DEAL":
    case "SET_DEFCON":
    case "TOGGLE_CHOKEPOINT_DISRUPTION":
      executeDiploCommand(state, actorId, cmd as never);
      break;
    case "RESOLVE_EVENT":
    case "SET_DOCTRINE":
    case "EXECUTIVE_DECREE":
      executeEventOrPoliticsCommand(state, actorId, cmd);
      break;
  }
}

/**
 * Continuous per-frame (60-144Hz) motion & smooth frontline updater for zero-step real-time gliding.
 */
export function advanceContinuousFrame(
  state: GameState,
  dtHours: number,
  updateFrontlines = false,
): void {
  if (dtHours <= 0) return;
  advanceContinuousMotion(state, dtHours);
  advanceProductionAndResearchProgress(state, dtHours);
  if (updateFrontlines) {
    stepFrontlinesAndSupply(state, dtHours);
  }
}

/** Advances the deterministic simulation by 1 tick (3 game-hours; 8 ticks = 1 game-day). */
export function stepSimulation(
  state: GameState,
  externalCommands: readonly StampedCommand[] = [],
  includeAI = true,
  motionAlreadyApplied = false,
): GameState {
  const work = tickPieces(state, externalCommands, includeAI, motionAlreadyApplied);
  while (!work.next().done);
  return state;
}

/**
 * The work of `stepSimulation` in small pieces, so a large war does not hold up drawing. Units may move and fronts may be
 * painted between two pieces, but orders have to wait until the tick is complete.
 */
export function* tickPieces(
  state: GameState,
  externalCommands: readonly StampedCommand[],
  includeAI: boolean,
  motionAlreadyApplied: boolean,
): Generator<void, void> {
  state.tick += 1;
  state.simTimestampUtcMs = state.startDateUtcMs + state.tick * HOURS_PER_TICK * 3600 * 1000;

  const allCommands: StampedCommand[] = [...externalCommands];
  if (includeAI) {
    const aiCmds = yield* planAICommands(state);
    let aiSeq = 10000;
    for (const item of aiCmds) {
      aiSeq += 1;
      allCommands.push({
        id: `ai_${state.tick}_${aiSeq}`,
        tick: state.tick,
        actorNationId: item.actorId,
        seq: aiSeq,
        command: item.command,
      });
    }
  }

  allCommands.sort(
    (a, b) =>
      a.tick - b.tick ||
      a.actorNationId.localeCompare(b.actorNationId) ||
      a.seq - b.seq,
  );

  for (const stamped of allCommands) {
    applyGameCommand(state, stamped.actorNationId, stamped.command);
    yield;
  }

  yield* warfareTickPieces(state, HOURS_PER_TICK, motionAlreadyApplied);
  if (!motionAlreadyApplied) {
    advanceProductionAndResearchProgress(state, HOURS_PER_TICK);
  }
  completeReadyProductionAndResearch(state);
  yield;
  if (!motionAlreadyApplied) {
    stepFrontlinesAndSupply(state, HOURS_PER_TICK, true);
    if (state.tick % TICKS_PER_DAY === 0) {
      state.day += 1;
      stepDailyEconomy(state);
      stepDailyDiplomacyAndOccupation(state);
      stepEventsAndPoliticsDaily(state);
    }
  } else {
    // Live 60-144fps frame-sliced schedule: spread supply & daily passes across separate ticks of the 8-tick day
    // so NO two periodic subsystems ever stack onto the same animation frame!
    const dayPhase = state.tick % TICKS_PER_DAY;
    if (dayPhase === 0) {
      state.day += 1;
      stepDailyEconomy(state);
    } else if (dayPhase === 1 || dayPhase === 5) {
      // Runs twice a day, so each pass covers half a day of supply
      yield* frontlineAndSupplyPieces(state, 0, true, (TICKS_PER_DAY / 2) * HOURS_PER_TICK);
    } else if (dayPhase === 2) {
      if (state.day > 0) yield* dailyDiplomacyPieces(state);
    } else if (dayPhase === 6) {
      if (state.day > 0) stepEventsAndPoliticsDaily(state);
    }
  }

  state.stateHash = computeStateHash(
    state.tick,
    state.defcon,
    state.globalEscalation,
    state.rngState,
    Object.keys(state.units).length,
  );
}

/** Adapter for CommandSidebar live macro slider ghost previews. */
export function computeSidebarMacroPreview(
  state: GameState,
  nation: NationState,
  draft: {
    taxRate: number;
    interestRate: number;
    milSpendShare: number;
    socialSpendShare: number;
    rdShareOfMil: number;
  },
) {
  const drafted: NationState = {
    ...nation,
    taxRate: draft.taxRate,
    interestRate: draft.interestRate,
    milSpendShare: draft.milSpendShare,
    socialSpendShare: draft.socialSpendShare,
    rdShareOfMil: draft.rdShareOfMil,
  };
  const eq = previewMacroEquilibrium(drafted, state);
  const milOut = computeGrossDailyMilOutput({
    ...drafted,
    inflation: eq.targetInflation,
  });
  return {
    equilibriumGdpGrowthAnnual: eq.estAnnualGrowth,
    projectedDailySurplusB: eq.estDailySurplusB,
    projectedInflation: eq.targetInflation,
    projectedDailyMilIC: milOut.dailyMilIC,
    projectedDailyRD: milOut.dailyRD,
  };
}
