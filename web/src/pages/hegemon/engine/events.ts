// Dynamic Geopolitical Event Engine & Domestic Politics Loop for HEGEMON (Nov 2024+)
// Pure state-driven reactive cascades (zero rigid focus trees, 100% deterministic lockstep-safe)

import {
  COUNTRY_GEOM_BY_ID,
  isRegionalSupportUnitType,
  NATO_MEMBERS,
  UNIT_BLUEPRINTS,
} from "../data/scenario-2024";
import {
  areAtFullWar,
  areHostileOrAtWar,
  areInHostilities,
  checkEscalateToTotalWar,
  checkNationDefconEligibility,
  evaluateCeasefireAcceptance,
  getNationDefcon,
  hasNuclearArsenal,
  standDownHostilities,
} from "./conflict";
import {
  addWorldInfamyAndOpinionShift,
  applyAcceptedCeasefire,
  computeWorldDefcon,
  declareWarWithCallToArms,
  hasActiveAllianceSplitFlag,
  offerCeasefireToPlayer,
} from "./diplomacy";
import { clamp, clampLat, normalizeLon } from "./geo";
import { addNationModifier, shockSpotPrice } from "./modifiers";
import { isPointOnLand, snapToNearestOcean, snapToNearestPermittedLand } from "./nav";
import { adjustOccupationResistance } from "./occupation";
import { nextRandom } from "./prng";
import {
  breakTradeDeal,
  DECLINED_TRADE_OFFER_GAP_DAYS,
  describeTradeDeal,
  holdTradeOffers,
  signTradeDeal,
  type TradeQuote,
} from "./trade";
import type {
  ActivePopupEvent,
  BilateralEdge,
  CeasefireTerms,
  ChokepointState,
  CityState,
  CreditRating,
  DiploStance,
  EconomicDoctrine,
  EventOptionPreview,
  ForeignDoctrine,
  GameCommand,
  GameState,
  GeoPoint,
  GovernanceDoctrine,
  MobilizationTier,
  NationId,
  NationState,
  NewsWireItem,
  OccupationRecord,
  ResourceKey,
  UnitState,
  UnitType,
} from "./types";
import { answerSurrenderToAlly } from "./warfare";

const START_DATE_UTC_MS = Date.UTC(2024, 10, 6); // 2024-11-06T00:00:00Z
const MS_PER_DAY = 86_400_000;
const MAX_NEWS_WIRE_ITEMS = 60;
const DOCTRINE_SWITCH_PP_COST = 75;
const DOCTRINE_COOLDOWN_DAYS = 180;
const DECREE_COOLDOWN_DAYS = 30;
/** How long an event's push on growth, credit or bond yields lasts. */
const GROWTH_EFFECT_DAYS = 365;
/** How long wartime surges in factory or research output last. */
const SURGE_EFFECT_DAYS = 180;
/** Occupied land below this level stays quiet. */
const PARTISAN_EVENT_RESISTANCE = 40;

// ============================================================================
// 1. DATE & DETERMINISTIC WIRE HELPERS
// ============================================================================

/** Converts simulation `day` (`0` = `2024-11-06`) into `"YYYY-MM-DD"`. */
export function formatSimDate(day: number): string {
  const utcMs = START_DATE_UTC_MS + Math.floor(day) * MS_PER_DAY;
  const dt = new Date(utcMs);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function fnvHash32(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function getNationCapitalCity(state: GameState, nationId: NationId): CityState | undefined {
  let fallback: CityState | undefined;
  for (const city of Object.values(state.cities)) {
    if (city.countryId === nationId) {
      if (city.isCapital) return city;
      if (!fallback) fallback = city;
    }
  }
  return fallback;
}

function getNationFocusPos(state: GameState, nationId?: NationId): GeoPoint | undefined {
  if (!nationId) return undefined;
  const cap = getNationCapitalCity(state, nationId);
  if (cap) return { lon: cap.pos.lon, lat: cap.pos.lat };
  const geom = COUNTRY_GEOM_BY_ID[nationId];
  if (geom) return { lon: geom.labelPos[0], lat: geom.labelPos[1] };
  return undefined;
}

/** Prepends a `NewsWireItem` to `state.newsWire` and trims to max 60 items. */
export function pushNewsWire(
  state: GameState,
  severity: NewsWireItem["severity"],
  headline: string,
  actorId?: NationId,
  focusPos?: GeoPoint,
): void {
  const baseHash = fnvHash32(`${state.tick}:${state.day}:${actorId ?? "WORLD"}:${headline}`).toString(36);
  let id = `nw_${state.tick}_${baseHash}`;
  let suffix = 1;
  while (state.newsWire.some((item) => item.id === id)) {
    id = `nw_${state.tick}_${baseHash}_${suffix++}`;
  }

  const resolvedFocus = focusPos ?? getNationFocusPos(state, actorId);
  const entry: NewsWireItem = {
    id,
    day: state.day,
    dateStr: formatSimDate(state.day),
    severity,
    headline,
    ...(resolvedFocus ? { focusPos: resolvedFocus } : {}),
    ...(actorId ? { actorId } : {}),
  };

  state.newsWire.unshift(entry);
  if (state.newsWire.length > MAX_NEWS_WIRE_ITEMS) {
    state.newsWire.length = MAX_NEWS_WIRE_ITEMS;
  }
}

// ============================================================================
// 2. INTERNAL DIPLOMACY, FLAGS & UNIT/ESCALATION MUTATION HELPERS
// ============================================================================

function createNeutralEdge(): BilateralEdge {
  return {
    stance: "NEUTRAL",
    relation: 0,
    threat: 5,
    tariffExtra: 0,
    guarantee: false,
    advisorTier: 0,
    fundingOpposition: false,
    fundingSeparatists: false,
    truceUntilTick: 0,
    cooldownUntilTick: 0,
  };
}

function getOrCreateEdge(nation: NationState, peerId: NationId): BilateralEdge {
  let edge = nation.relations[peerId];
  if (!edge) {
    edge = createNeutralEdge();
    nation.relations[peerId] = edge;
  }
  return edge;
}

function adjustBilateral(
  state: GameState,
  aId: NationId,
  bId: NationId,
  deltaRel: number,
  deltaThreatOnB = 0,
  newStance?: DiploStance,
): void {
  if (aId === bId) return;
  const a = state.nations[aId];
  const b = state.nations[bId];
  if (!a || !b) return;

  const edgeAB = getOrCreateEdge(a, bId);
  const edgeBA = getOrCreateEdge(b, aId);

  edgeAB.relation = clamp(edgeAB.relation + deltaRel, -100, 100);
  edgeBA.relation = clamp(edgeBA.relation + deltaRel, -100, 100);

  if (deltaThreatOnB !== 0) {
    edgeBA.threat = clamp(edgeBA.threat + deltaThreatOnB, 0, 100);
  }

  if (newStance) {
    // Respect active peace truces — never let events overwrite a truce into war or hostilities
    if (
      (newStance === "DECLARED_WAR" || newStance === "PROXY_HOSTILITY") &&
      ((edgeAB.truceUntilTick ?? 0) > state.tick || (edgeBA.truceUntilTick ?? 0) > state.tick)
    ) {
      return;
    }
    // Never unilaterally force-ally the human player or override an active alliance split cooldown
    let resolvedStance: DiploStance = newStance;
    if (resolvedStance === "ALLY") {
      if (
        aId === state.playerNationId ||
        bId === state.playerNationId ||
        hasActiveAllianceSplitFlag(state, aId, bId)
      ) {
        resolvedStance = "STRATEGIC_PARTNER";
      }
    }
    // Do not accidentally overwrite an active shooting war unless explicitly setting peace/proxy
    if (
      (edgeAB.stance === "DECLARED_WAR" || edgeBA.stance === "DECLARED_WAR") &&
      resolvedStance !== "DECLARED_WAR" &&
      resolvedStance !== "PROXY_HOSTILITY" &&
      resolvedStance !== "NEUTRAL"
    ) {
      return;
    }
    if (resolvedStance !== edgeAB.stance) {
      // Nobody in particular starts a war that comes out of an event
      if (resolvedStance === "DECLARED_WAR") edgeAB.warStartedBy = edgeBA.warStartedBy = undefined;
      if (resolvedStance === "ALLY") edgeAB.alliedSinceDay = edgeBA.alliedSinceDay = state.day;
    }
    edgeAB.stance = resolvedStance;
    edgeBA.stance = resolvedStance;
    if (resolvedStance === "PROXY_HOSTILITY") {
      edgeAB.conflictStartedDay ??= state.day;
      edgeBA.conflictStartedDay ??= state.day;
      edgeAB.guarantee = false;
      edgeBA.guarantee = false;
      breakTradeDeal(state, aId, bId);
    } else if (
      resolvedStance === "NEUTRAL" ||
      resolvedStance === "RIVAL_TARIFFED" ||
      resolvedStance === "DECLARED_WAR"
    ) {
      edgeAB.conflictStartedDay = undefined;
      edgeBA.conflictStartedDay = undefined;
    }
  }
}

function syncChokepointDisruptor(
  cp: ChokepointState | undefined,
  nationId: NationId,
  active: boolean,
): void {
  if (!cp) return;
  cp.disruptors ??= [];
  if (cp.blockadedBy && !cp.disruptors.includes(cp.blockadedBy)) {
    cp.disruptors.push(cp.blockadedBy);
  }
  if (active) {
    if (!cp.disruptors.includes(nationId)) {
      cp.disruptors.push(nationId);
    }
  } else {
    cp.disruptors = cp.disruptors.filter((id) => id !== nationId);
  }
  cp.blockadedBy = cp.disruptors[0];
}

/** The exact terms an AI put in its trade offer, so the player signs what the popup showed. */
function readOfferedTerms(popup: ActivePopupEvent): TradeQuote | undefined {
  const read = (side: "give" | "get"): { resource: ResourceKey; amount: number } | null => {
    const resource = popup.context?.[`${side}Resource`];
    const amount = Number(popup.context?.[`${side}Amount`]);
    if (resource !== "ENG" && resource !== "MIN" && resource !== "CHIP") return null;
    return Number.isFinite(amount) ? { resource, amount } : null;
  };
  const gives = read("give");
  const gets = read("get");
  return gives && gets ? { ok: true, gives, gets } : undefined;
}

function isAtWar(state: GameState, nation: NationState): boolean {
  for (const [peerId, edge] of Object.entries(nation.relations)) {
    if (edge.stance === "DECLARED_WAR" && state.nations[peerId]?.alive) return true;
  }
  return false;
}

function areAtWar(state: GameState, aId: NationId, bId: NationId): boolean {
  const a = state.nations[aId];
  const b = state.nations[bId];
  if (!a || !b) return false;
  return a.relations[bId]?.stance === "DECLARED_WAR" || b.relations[aId]?.stance === "DECLARED_WAR";
}

/**
 * For events in which an AI country chooses peace. If it is fighting the player, the choice only becomes an
 * offer to them, because no event may end the player's war for them. Returns true when it did.
 */
function asksPlayerForPeace(state: GameState, deciderId: NationId, otherId: NationId): boolean {
  if (otherId !== state.playerNationId || !areHostileOrAtWar(state, deciderId, otherId)) return false;
  offerCeasefireToPlayer(state, deciderId, "RETAIN_GAINS");
  return true;
}

function maxThreatAgainst(nation: NationState): number {
  let maxT = 0;
  for (const edge of Object.values(nation.relations)) {
    if (edge.threat > maxT) maxT = edge.threat;
  }
  return maxT;
}

function setCountryFlag(
  nation: NationState,
  key: string,
  value: boolean | number | string,
  currentDay: number,
  durationDays?: number,
): void {
  nation.flags[key] = {
    value,
    setOnDay: currentDay,
    ...(durationDays !== undefined ? { expiresOnDay: currentDay + durationDays } : {}),
  };
}

function hasActiveCountryFlag(nation: NationState, key: string, currentDay: number): boolean {
  const f = nation.flags[key];
  if (!f) return false;
  if (f.expiresOnDay !== undefined && currentDay >= f.expiresOnDay) return false;
  return Boolean(f.value);
}

function adjustGlobalEscalation(
  state: GameState,
  deltaGei: number,
  _forceMaxDefcon?: 1 | 2 | 3 | 4 | 5,
): void {
  void _forceMaxDefcon;
  state.globalEscalation = clamp(state.globalEscalation + deltaGei, 0, 100);
  state.defcon = computeWorldDefcon(state);
}

function downgradeCreditRating(rating: CreditRating): CreditRating {
  switch (rating) {
    case "AAA":
      return "AA";
    case "AA":
      return "A";
    case "A":
      return "BBB";
    case "BBB":
    case "JUNK":
      return "JUNK";
  }
}

function scheduleDelayedEvent(
  state: GameState,
  delayDays: number,
  eventId: string,
  targetNationId: NationId,
  context?: Record<string, string | number | boolean>,
): void {
  const target = state.nations[targetNationId];
  if (!target || !target.alive) return;

  const exists = state.delayedEvents.some(
    (d) =>
      d.eventId === eventId &&
      d.targetNationId === targetNationId &&
      (d.context?.["role"] ?? "") === (context?.["role"] ?? ""),
  );
  if (exists) return;

  state.delayedEvents.push({
    triggerDay: state.day + Math.max(3, Math.round(delayDays * 3)),
    eventId,
    targetNationId,
    ...(context ? { context: { ...context } } : {}),
  });
}

function spawnEventUnit(
  state: GameState,
  ownerId: NationId,
  unitType: UnitType,
  pos: GeoPoint,
  customName: string,
  isInsurgent = false,
): UnitState {
  const bp = UNIT_BLUEPRINTS[unitType];
  const owner = state.nations[ownerId];
  const baseIdx = Object.keys(state.units).length + 1;
  let id = `u_evt_${ownerId}_${state.tick}_${baseIdx}`;
  let suffix = 1;
  while (state.units[id]) {
    id = `u_evt_${ownerId}_${state.tick}_${baseIdx}_${suffix++}`;
  }

  let placedPos: GeoPoint = {
    lon: normalizeLon(pos.lon),
    lat: clampLat(pos.lat),
    altKm: 0,
  };
  if (!isRegionalSupportUnitType(unitType)) {
    if (bp.domain === "NAVAL") {
      const ocean = snapToNearestOcean(placedPos, 20) ?? snapToNearestOcean(placedPos, 48);
      if (ocean) placedPos = { lon: ocean.lon, lat: ocean.lat, altKm: 0 };
    } else if (!isInsurgent || !isPointOnLand(placedPos)) {
      const land =
        snapToNearestPermittedLand(state, ownerId, placedPos, 16) ??
        snapToNearestPermittedLand(state, ownerId, getNationFocusPos(state, ownerId) ?? placedPos, 24);
      if (land) placedPos = { lon: land.point.lon, lat: land.point.lat, altKm: 0 };
    }
  }

  const unit: UnitState = {
    id,
    nationId: ownerId,
    type: unitType,
    name: customName || `${ownerId} ${bp.shortLabel}-${baseIdx}`,
    pos: placedPos,
    headingRad: 0,
    hp: bp.maxHp,
    maxHp: bp.maxHp,
    org: bp.maxOrg,
    maxOrg: bp.maxOrg,
    supplyStock: 1,
    entrenchment: 0.1,
    magazine: bp.magazineMax,
    magazineMax: bp.magazineMax,
    reloadProgress: 1,
    emcon: unitType === "SAM_ABM",
    airStance: "CAP",
    revealUntilTick: state.tick + 12,
    waypoints: [],
    posture: isInsurgent ? "ATTACK" : "HOLD",
    ...(isInsurgent ? { isInsurgent: true } : {}),
    encircled: false,
  };

  if (isRegionalSupportUnitType(unitType)) {
    if (owner) {
      if (!owner.regional) {
        owner.regional = { DRONES: 0, PLANES: 0, AIR_DEFENSE: 0, SRBM: 0, srbmAutoFire: true };
      }
      if (unitType === "DRONE_SWARM") owner.regional.DRONES += 1;
      else if (unitType === "STRIKE_WING") owner.regional.PLANES += 1;
      else if (unitType === "SAM_ABM" || unitType === "OTH_RADAR") owner.regional.AIR_DEFENSE += 1;
      else if (unitType === "MISSILE_COMPLEX" || unitType === "MISSILE_SUB") owner.regional.SRBM += 1;
    }
    return unit;
  }

  unit.revealUntilTick = 0;
  state.units[id] = unit;
  return unit;
}

function markGlobalFired(state: GameState, key: string): void {
  if (!state.firedOnceGlobal.includes(key)) {
    state.firedOnceGlobal.push(key);
  }
}

function markCountryFired(state: GameState, nationId: NationId, eventId: string): void {
  state.firedOnceCountry[`${nationId}:${eventId}`] = state.day;
}

function daysSinceCountryFired(state: GameState, nationId: NationId, eventId: string): number {
  const last = state.firedOnceCountry[`${nationId}:${eventId}`];
  return last === undefined ? 999_999 : state.day - last;
}

const EU_NATO_CORE: readonly NationId[] = [
  "FRA",
  "DEU",
  "GBR",
  "POL",
  "ITA",
  "ESP",
  "NLD",
  "SWE",
  "FIN",
  "NOR",
  "DNK",
  "BEL",
  "CZE",
  "ROU",
];

// ============================================================================
// 3. EVENT TEMPLATE ARCHITECTURE
// ============================================================================

type EventContext = Record<string, string | number | boolean>;

interface EventOptionSpec {
  readonly id: string;
  readonly label: string;
  readonly subtext: string;
  readonly badges: EventOptionPreview["badges"];
  readonly lockedReason?: (state: GameState, nation: NationState, ctx: EventContext) => string | undefined;
  readonly aiWeight: (state: GameState, nation: NationState, ctx: EventContext) => number;
  /** The nation this option declares full war on, if it does. */
  readonly startsWarWith?: (state: GameState, nation: NationState) => NationId | null;
  readonly apply: (state: GameState, nation: NationState, ctx: EventContext) => void;
}

interface EventTemplate {
  readonly id: string;
  readonly category: ActivePopupEvent["category"];
  readonly urgency: ActivePopupEvent["urgency"];
  readonly durationDays: number;
  readonly globalOnceKey?: (nation: NationState, ctx: EventContext) => string | undefined;
  readonly countryCooldownDays?: number;
  /** What happens when the player never answers. The first option if left out. */
  readonly ignoredOptionId?: string;
  /** Baseline daily firing probability when live predicate is met (boosted 2.5x for human player). */
  readonly baseDailyProb?: number;
  /** Returns candidate nation IDs and optional context for daily live predicate scan. */
  readonly scanCandidates: (state: GameState) => Array<{ nationId: NationId; ctx: EventContext }>;
  /** Validates that the event is still meaningful when triggered (live or delayed). */
  readonly canFire: (state: GameState, nation: NationState, ctx: EventContext) => boolean;
  readonly buildHeader: (
    state: GameState,
    nation: NationState,
    ctx: EventContext,
  ) => { title: string; description: string; counterpartyId?: NationId };
  readonly buildOptions: (state: GameState, nation: NationState, ctx: EventContext) => EventOptionSpec[];
}

function getEvaluatedPoliticalNations(state: GameState): NationState[] {
  const result: NationState[] = [];
  const ids = Object.keys(state.nations).sort();
  for (const id of ids) {
    const n = state.nations[id];
    if (!n || !n.alive) continue;
    if (
      id === state.playerNationId ||
      n.isMajor ||
      n.gdpB >= 450 ||
      isAtWar(state, n) ||
      Object.keys(n.occupations).length > 0
    ) {
      result.push(n);
    }
  }
  return result;
}

// ============================================================================
// 4. ALL 19 STATE-DRIVEN REACTIVE EVENT TEMPLATES
// ============================================================================

const EVENT_TEMPLATES: readonly EventTemplate[] = [
  // --------------------------------------------------------------------------
  // 1. EVT_2024_TRUMP_SHOCKWAVE
  // --------------------------------------------------------------------------
  {
    id: "EVT_2024_TRUMP_SHOCKWAVE",
    category: "GEOPOLITICS",
    urgency: "MAJOR",
    durationDays: 6,
    globalOnceKey: () => "EVT_2024_TRUMP_SHOCKWAVE",
    scanCandidates: () => [], // Fired deterministically in triggerOpeningEvents(state)
    canFire: (_state, nation) => nation.id === "USA" && nation.alive,
    buildHeader: () => ({
      title: "The November 2024 Mandate",
      description:
        "Donald Trump retakes the White House as allies and rivals brace for an immediate pivot.",
    }),
    buildOptions: () => [
      {
        id: "OPT_AMERICA_FIRST_BLITZ",
        label: "America First Tariffs",
        subtext: "Universal tariffs and NATO burden-sharing.",
        badges: [
          { text: "+25% Tariffs · +6% Approval", tone: "positive" },
          { text: "-10 NATO Cohesion", tone: "warning" },
        ],
        aiWeight: () => 55,
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower + 45, 0, 500);
          usa.approval = clamp(usa.approval + 6, 0, 100);
          usa.foreignDoctrine = "SOVEREIGN_REALISM";
          usa.economicDoctrine = "ECONOMIC_NATIONALISM";
          usa.governanceDoctrine = "POPULIST_MOBILIZATION";
          usa.baseTariff = 0.25;
          usa.inflation = clamp(usa.inflation + 0.005, 0, 0.5);
          usa.alignY = clamp(usa.alignY - 20, -100, 100);
          state.natoCohesion = clamp(state.natoCohesion - 10, 0, 100);
          state.worldFlags["usa_2024_mandate"] = "AMERICA_FIRST_BLITZ";

          for (const allyId of ["DEU", "FRA", "CAN", "GBR"]) {
            adjustBilateral(state, "USA", allyId, -12, 4);
          }
          adjustBilateral(state, "USA", "CHN", -16, 12);
          adjustBilateral(state, "USA", "ISR", 10, -4);
          adjustBilateral(state, "USA", "RUS", 6, -4);

          scheduleDelayedEvent(state, 8, "EVT_GLOBAL_TARIFF_ULTIMATUM", "USA");
          scheduleDelayedEvent(state, 14, "EVT_EASTERN_EUROPE_24HR_PEACE_PLAN", "USA");
          scheduleDelayedEvent(state, 22, "EVT_NATO_ARTICLE5_AMBIGUITY", "USA");

          for (const capId of ["CHN", "DEU", "UKR", "TWN"]) {
            if (capId !== state.playerNationId) {
              scheduleDelayedEvent(state, 2, "EVT_REACTIVE_WORLD_TRUMP_VICTORY", capId);
            }
          }

          pushNewsWire(
            state,
            "WIRE",
            "WASHINGTON MANDATE: Incoming US administration unveils 'America First' tariff blitz, NATO 3.5% demand, and 24-hour Ukraine peace push.",
            "USA",
          );
        },
      },
      {
        id: "OPT_PACIFIC_HAWK_PIVOT",
        label: "Focus on China",
        subtext: "Harden Pacific deterrence and domestic chip fabs.",
        badges: [
          { text: "+Pacific Guarantees", tone: "positive" },
          { text: "-22 China Relations", tone: "negative" },
        ],
        aiWeight: () => 25,
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower + 30, 0, 500);
          usa.foreignDoctrine = "FORWARD_DETERRENCE";
          usa.economicDoctrine = "STATE_INDUSTRIAL_POLICY";
          usa.milSpendShare = clamp(usa.milSpendShare + 0.006, 0.01, 0.35);
          usa.stockpile.CHIP = Math.min(usa.stockpileCap.CHIP, usa.stockpile.CHIP + 25);
          if (usa.activeResearch) {
            usa.activeResearch.progressRD += 35;
          } else {
            addNationModifier(state, usa, "RD", 3, SURGE_EFFECT_DAYS);
          }
          state.worldFlags["usa_2024_mandate"] = "PACIFIC_HAWK_PIVOT";
          adjustGlobalEscalation(state, 8);

          for (const pacId of ["TWN", "JPN", "KOR", "PHL", "AUS"]) {
            const partner = state.nations[pacId];
            if (!partner || !partner.alive) continue;
            adjustBilateral(state, "USA", pacId, 18, -6);
            getOrCreateEdge(usa, pacId).guarantee = true;
          }
          adjustBilateral(state, "USA", "CHN", -22, 20);

          scheduleDelayedEvent(state, 11, "EVT_GLOBAL_TARIFF_ULTIMATUM", "USA");
          scheduleDelayedEvent(state, 17, "EVT_EASTERN_EUROPE_24HR_PEACE_PLAN", "USA");

          for (const capId of ["CHN", "TWN", "JPN", "DEU"]) {
            if (capId !== state.playerNationId) {
              scheduleDelayedEvent(state, 2, "EVT_REACTIVE_WORLD_TRUMP_VICTORY", capId);
            }
          }

          pushNewsWire(
            state,
            "DEFCON",
            "PACIFIC PIVOT: Washington prioritizes First Island Chain deterrence, sovereign chip fabs, and extended guarantees around Taiwan.",
            "USA",
          );
        },
      },
      {
        id: "OPT_TRANSACTIONAL_ENERGY_DEAL",
        label: "Drill & Deregulate",
        subtext: "Surge domestic oil and LNG output to cool inflation.",
        badges: [
          { text: "-0.6% Inflation · +0.5% Growth", tone: "positive" },
          { text: "-14% Energy Prices", tone: "positive" },
        ],
        aiWeight: () => 20,
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower + 25, 0, 500);
          usa.inflation = Math.max(0.005, usa.inflation - 0.006);
          addNationModifier(state, usa, "GROWTH", 0.005, GROWTH_EFFECT_DAYS);
          addNationModifier(state, usa, "ENG_INCOME", 18);
          usa.stockpile.ENG = Math.min(usa.stockpileCap.ENG, usa.stockpile.ENG + 40);
          usa.credibility = clamp(usa.credibility - 0.08, 0.2, 1.2);
          shockSpotPrice(state, "ENG", 0.86);
          state.worldFlags["usa_2024_mandate"] = "TRANSACTIONAL_DEALMAKING";

          scheduleDelayedEvent(state, 12, "EVT_EASTERN_EUROPE_24HR_PEACE_PLAN", "USA");
          scheduleDelayedEvent(state, 24, "EVT_NATO_ARTICLE5_AMBIGUITY", "USA");

          for (const capId of ["CHN", "DEU", "RUS", "UKR"]) {
            if (capId !== state.playerNationId) {
              scheduleDelayedEvent(state, 2, "EVT_REACTIVE_WORLD_TRUMP_VICTORY", capId);
            }
          }

          pushNewsWire(
            state,
            "MARKET",
            "ENERGY & DOLLAR SURGE: Washington orders massive LNG drilling expansion and signals transactional superpower dealmaking.",
            "USA",
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 2. EVT_REACTIVE_WORLD_TRUMP_VICTORY
  // --------------------------------------------------------------------------
  {
    id: "EVT_REACTIVE_WORLD_TRUMP_VICTORY",
    category: "GEOPOLITICS",
    urgency: "MAJOR",
    durationDays: 7,
    countryCooldownDays: 9999,
    scanCandidates: () => [], // Triggered reactively by Event #1
    canFire: (_state, nation) => nation.id !== "USA" && nation.alive,
    buildHeader: (_state, nation) => ({
      title: "Washington's Pivot Hits Home",
      description: `Washington's abrupt strategic shift rattles trade and security guarantees, forcing ${nation.name} to adapt fast.`,
      counterpartyId: "USA",
    }),
    buildOptions: () => [
      {
        id: "OPT_SOVEREIGN_REARM_AUTONOMY",
        label: "Rearm Alone",
        subtext: "Boost defense spending and stockpile energy and chips.",
        badges: [
          { text: "+0.5% Defense · +4 Stability", tone: "positive" },
          { text: "-$16B Funds", tone: "negative" },
        ],
        aiWeight: (_state, nation) => (nation.id === "POL" || nation.id === "TWN" || nation.id === "UKR" ? 55 : 38),
        apply: (state, nation) => {
          const cost = Math.min(18, Math.max(3, Math.round(nation.gdpB * 0.008)));
          nation.politicalPower = clamp(nation.politicalPower + 25, 0, 500);
          nation.stability = clamp(nation.stability + 4, 0, 100);
          nation.credibility = clamp(nation.credibility + 0.06, 0.2, 1.2);
          nation.milSpendShare = clamp(nation.milSpendShare + 0.005, 0.01, 0.35);
          nation.treasuryB -= cost;
          nation.stockpile.ENG = Math.min(nation.stockpileCap.ENG, nation.stockpile.ENG + 15);
          nation.stockpile.CHIP = Math.min(nation.stockpileCap.CHIP, nation.stockpile.CHIP + 12);
          nation.foreignDoctrine = "FORWARD_DETERRENCE";

          if (nation.isMajor || nation.id === state.playerNationId) {
            pushNewsWire(
              state,
              "WIRE",
              `${nation.name.toUpperCase()} REARMAMENT: Cabinet orders defense budget hike and strategic stockpiling after US election shift.`,
              nation.id,
            );
          }
        },
      },
      {
        id: "OPT_BILATERAL_WASHINGTON_ENVOY",
        label: "Cut a US Deal",
        subtext: "Pledge energy purchases for a bilateral tariff exemption.",
        badges: [
          { text: "US Tariff Shield", tone: "positive" },
          { text: "-4% Approval", tone: "negative" },
        ],
        lockedReason: (_state, nation) =>
          nation.relations["USA"]?.stance === "DECLARED_WAR"
            ? "Cannot dispatch trade envoys while at declared war with the United States"
            : undefined,
        aiWeight: (_state, nation) => (nation.alignX > 35 ? 42 : 15),
        apply: (state, nation) => {
          nation.politicalPower = clamp(nation.politicalPower - 20, 0, 500);
          nation.approval = clamp(nation.approval - 4, 0, 100);
          nation.stockpile.ENG = Math.min(nation.stockpileCap.ENG, nation.stockpile.ENG + 20);
          nation.alignX = clamp(nation.alignX + 10, -100, 100);
          nation.alignY = clamp(nation.alignY - 10, -100, 100);
          adjustBilateral(state, nation.id, "USA", 18, -8);
          setCountryFlag(nation, "usa_bilateral_exempt", true, state.day, 180);

          if (nation.isMajor || nation.id === state.playerNationId) {
            pushNewsWire(
              state,
              "MARKET",
              `BILATERAL OUTREACH: ${nation.name} dispatches special envoys to secure energy and tariff exemptions with Washington.`,
              nation.id,
            );
          }
        },
      },
      {
        id: "OPT_DEDOLLARIZE_MULTIPOLAR_PIVOT",
        label: "Pivot From the Dollar",
        subtext: "Shift reserves into gold and non-dollar trade corridors.",
        badges: [
          { text: "+15% Gold Shield", tone: "positive" },
          { text: "-16 US Relations", tone: "warning" },
        ],
        aiWeight: (_state, nation) => (nation.alignX < 10 ? 60 : 20),
        apply: (state, nation) => {
          nation.politicalPower = clamp(nation.politicalPower + 20, 0, 500);
          nation.protectedReserveRatio = clamp(nation.protectedReserveRatio + 0.15, 0, 0.95);
          nation.alignX = clamp(nation.alignX - 14, -100, 100);
          adjustBilateral(state, nation.id, "USA", -16, 10);
          adjustBilateral(state, nation.id, "CHN", 14, -5);
          adjustBilateral(state, nation.id, "IND", 12, -4);
          adjustGlobalEscalation(state, 3);

          if (nation.isMajor || nation.id === state.playerNationId) {
            pushNewsWire(
              state,
              "MARKET",
              `DE-DOLLARIZATION: ${nation.name} shifts sovereign reserves into gold vaults and expands non-dollar trade clearing.`,
              nation.id,
            );
          }
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 3. EVT_GLOBAL_TARIFF_ULTIMATUM
  // --------------------------------------------------------------------------
  {
    id: "EVT_GLOBAL_TARIFF_ULTIMATUM",
    category: "ECONOMY",
    urgency: "MAJOR",
    durationDays: 7,
    baseDailyProb: 0.14,
    globalOnceKey: () => "EVT_GLOBAL_TARIFF_ULTIMATUM",
    scanCandidates: (state) => {
      const usa = state.nations["USA"];
      if (
        usa &&
        usa.alive &&
        state.day >= 8 &&
        (usa.economicDoctrine === "ECONOMIC_NATIONALISM" || usa.baseTariff >= 0.25) &&
        !state.firedOnceGlobal.includes("EVT_GLOBAL_TARIFF_ULTIMATUM")
      ) {
        return [{ nationId: "USA", ctx: {} }];
      }
      return [];
    },
    canFire: (state, nation) =>
      nation.id === "USA" && nation.alive && !state.firedOnceGlobal.includes("EVT_GLOBAL_TARIFF_ULTIMATUM"),
    buildHeader: () => ({
      title: "Liberation Day Tariffs",
      description:
        "Sweeping tariff decrees sit ready on the Resolute Desk while markets brace for retaliation.",
    }),
    buildOptions: () => [
      {
        id: "OPT_MAX_LIBERATION_TARIFFS",
        label: "25% Global Tariffs",
        subtext: "Impose universal duties and 60% tariffs on China.",
        badges: [
          { text: "+$45B Funds", tone: "positive" },
          { text: "+1.1% Inflation", tone: "negative" },
        ],
        aiWeight: (state) => (state.worldFlags["usa_2024_mandate"] === "AMERICA_FIRST_BLITZ" ? 60 : 30),
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower + 35, 0, 500);
          usa.treasuryB += 45;
          usa.baseTariff = 0.5;
          usa.inflation = clamp(usa.inflation + 0.011, 0, 0.5);
          shockSpotPrice(state, "CHIP", 1.18);
          shockSpotPrice(state, "MIN", 1.12);
          state.worldFlags["usa_tariff_blitz"] = "MAXIMUM";
          adjustGlobalEscalation(state, 6);

          const targets: NationId[] = ["CHN", "DEU", "JPN", "KOR", "FRA", "CAN", "IND", "BRA", "GBR"];
          if (state.playerNationId !== "USA" && !targets.includes(state.playerNationId)) {
            targets.push(state.playerNationId);
          }

          for (const peerId of targets) {
            const peer = state.nations[peerId];
            if (!peer || !peer.alive) continue;
            if (hasActiveCountryFlag(peer, "usa_bilateral_exempt", state.day)) continue;

            const extra = peerId === "CHN" ? 0.35 : 0.2;
            const eUS = getOrCreateEdge(usa, peerId);
            const ePeer = getOrCreateEdge(peer, "USA");
            eUS.tariffExtra = clamp(eUS.tariffExtra + extra, 0, 1);
            ePeer.tariffExtra = clamp(ePeer.tariffExtra + extra, 0, 1);
            if (peerId === "CHN" && eUS.stance === "NEUTRAL") {
              eUS.stance = "RIVAL_TARIFFED";
              ePeer.stance = "RIVAL_TARIFFED";
            }
            adjustBilateral(state, "USA", peerId, peerId === "CHN" ? -26 : -18, peerId === "CHN" ? 15 : 6);
            addNationModifier(state, peer, "GROWTH", -(peerId === "CHN" ? 0.007 : 0.004), GROWTH_EFFECT_DAYS);
          }

          for (const responderId of ["CHN", "DEU", state.playerNationId]) {
            if (responderId === "USA") continue;
            const resp = state.nations[responderId];
            if (resp && resp.alive && !hasActiveCountryFlag(resp, "usa_bilateral_exempt", state.day)) {
              scheduleDelayedEvent(state, 3, "EVT_TARIFF_RETALIATION_SUMMIT", responderId);
            }
          }

          pushNewsWire(
            state,
            "MARKET",
            "'LIBERATION DAY' TARIFF SHOCK: Washington slams 60% duties on China and 25% baseline tariffs worldwide; markets reel.",
            "USA",
          );
        },
      },
      {
        id: "OPT_TARGETED_CHINA_TARIFF_WALL",
        label: "Target China Only",
        subtext: "Hit Chinese exports while sparing allied supply chains.",
        badges: [
          { text: "+5 NATO Cohesion", tone: "positive" },
          { text: "-28 China Relations", tone: "warning" },
        ],
        aiWeight: (state) => (state.worldFlags["usa_2024_mandate"] === "PACIFIC_HAWK_PIVOT" ? 65 : 30),
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower + 20, 0, 500);
          usa.baseTariff = 0.25;
          usa.inflation = clamp(usa.inflation + 0.004, 0, 0.5);
          state.natoCohesion = clamp(state.natoCohesion + 5, 0, 100);
          state.worldFlags["usa_tariff_blitz"] = "CHINA_ONLY";

          const chn = state.nations["CHN"];
          if (chn && chn.alive) {
            addNationModifier(state, chn, "GROWTH", -0.008, GROWTH_EFFECT_DAYS);
            const eUS = getOrCreateEdge(usa, "CHN");
            const eCN = getOrCreateEdge(chn, "USA");
            eUS.tariffExtra = clamp(eUS.tariffExtra + 0.45, 0, 1);
            eCN.tariffExtra = clamp(eCN.tariffExtra + 0.45, 0, 1);
            adjustBilateral(state, "USA", "CHN", -28, 18, "RIVAL_TARIFFED");
            scheduleDelayedEvent(state, 3, "EVT_TARIFF_RETALIATION_SUMMIT", "CHN");
          }

          pushNewsWire(
            state,
            "MARKET",
            "TARGETED TARIFF WALL: White House imposes 60% duties on Chinese strategic goods while sparing European and Pacific allies.",
            "USA",
          );
        },
      },
      {
        id: "OPT_90DAY_TARIFF_MORATORIUM",
        label: "90-Day Tariff Pause",
        subtext: "Pause blanket tariffs in exchange for allied export orders.",
        badges: [
          { text: "+$25B · -0.4% Inflation", tone: "positive" },
          { text: "-5% Approval", tone: "negative" },
        ],
        aiWeight: () => 15,
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower - 15, 0, 500);
          usa.approval = clamp(usa.approval - 5, 0, 100);
          usa.inflation = Math.max(0.005, usa.inflation - 0.004);
          addNationModifier(state, usa, "GROWTH", 0.004, GROWTH_EFFECT_DAYS);
          usa.treasuryB += 25;
          usa.baseTariff = 0.1;
          state.worldFlags["usa_tariff_blitz"] = "PAUSED";

          pushNewsWire(
            state,
            "MARKET",
            "TARIFF REPRIEVE: Washington announces 90-day customs moratorium alongside $25B in bilateral energy and aerospace orders.",
            "USA",
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 4. EVT_TARIFF_RETALIATION_SUMMIT
  // --------------------------------------------------------------------------
  {
    id: "EVT_TARIFF_RETALIATION_SUMMIT",
    category: "ECONOMY",
    urgency: "MAJOR",
    durationDays: 6,
    countryCooldownDays: 55,
    baseDailyProb: 0.085,
    scanCandidates: (state) => {
      if (state.day < 10) return [];
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      for (const nation of getEvaluatedPoliticalNations(state)) {
        if (nation.id === "USA") continue;
        if (daysSinceCountryFired(state, nation.id, "EVT_TARIFF_RETALIATION_SUMMIT") < 55) continue;
        if (hasActiveCountryFlag(nation, "usa_bilateral_exempt", state.day)) continue;
        const usaEdge = state.nations["USA"]?.relations[nation.id];
        const hitByTariff =
          state.worldFlags["usa_tariff_blitz"] === "MAXIMUM" ||
          (state.worldFlags["usa_tariff_blitz"] === "CHINA_ONLY" && nation.id === "CHN") ||
          (usaEdge && (usaEdge.tariffExtra >= 0.2 || usaEdge.stance === "RIVAL_TARIFFED")) ||
          Object.values(nation.relations).some(
            (e) => e.tariffExtra >= 0.25 || e.stance === "RIVAL_TARIFFED",
          );
        if (hitByTariff) {
          out.push({ nationId: nation.id, ctx: {} });
        }
      }
      return out;
    },
    canFire: (state, nation) =>
      nation.id !== "USA" &&
      nation.alive &&
      (state.worldFlags["usa_tariff_blitz"] === "MAXIMUM" ||
        (state.worldFlags["usa_tariff_blitz"] === "CHINA_ONLY" && nation.id === "CHN") ||
        Boolean(
          state.nations["USA"]?.relations[nation.id] &&
            (state.nations["USA"].relations[nation.id].tariffExtra >= 0.2 ||
              state.nations["USA"].relations[nation.id].stance === "RIVAL_TARIFFED"),
        ) ||
        Object.values(nation.relations).some(
          (e) => e.tariffExtra >= 0.25 || e.stance === "RIVAL_TARIFFED",
        )),
    buildHeader: (_state, nation) => ({
      title: "US Tariff Shock",
      description: `Steep new American tariffs hit ${nation.name}'s exporters, demanding an immediate cabinet counter-move.`,
      counterpartyId: "USA",
    }),
    buildOptions: () => [
      {
        id: "OPT_RECIPROCAL_COUNTER_TARIFFS",
        label: "Strike Back With Tariffs",
        subtext: "Match US duties dollar-for-dollar.",
        badges: [
          { text: "+5% Approval", tone: "positive" },
          { text: "+0.5% Inflation", tone: "negative" },
        ],
        aiWeight: (_state, nation) => (nation.id === "CHN" ? 75 : 40),
        apply: (state, nation) => {
          nation.politicalPower = clamp(nation.politicalPower + 30, 0, 500);
          nation.approval = clamp(nation.approval + 5, 0, 100);
          nation.baseTariff = nation.baseTariff < 0.25 ? 0.25 : nation.baseTariff;
          nation.inflation = clamp(nation.inflation + 0.005, 0, 0.5);

          const usa = state.nations["USA"];
          if (usa && usa.alive) {
            usa.inflation = clamp(usa.inflation + 0.003, 0, 0.5);
            usa.approval = clamp(usa.approval - 1.5, 0, 100);
            const eA = getOrCreateEdge(nation, "USA");
            const eB = getOrCreateEdge(usa, nation.id);
            eA.tariffExtra = clamp(eA.tariffExtra + 0.25, 0, 1);
            eB.tariffExtra = clamp(eB.tariffExtra + 0.25, 0, 1);
            adjustBilateral(state, nation.id, "USA", -18, 10, "RIVAL_TARIFFED");
          }

          if (nation.id === "CHN") {
            state.worldFlags["chn_trade_retaliation"] = true;
            scheduleDelayedEvent(state, 5, "EVT_RARE_EARTH_GALLIUM_EMBARGO", "CHN", { role: "EXPORTER" });
          }

          pushNewsWire(
            state,
            "MARKET",
            `TRADE COUNTER-STRIKE: ${nation.name} imposes reciprocal retaliatory duties on US exports as global tariff conflict deepens.`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_DOMESTIC_INDUSTRIAL_STIMULUS",
        label: "Fund Domestic Industry",
        subtext: "Subsidize factories and reroute trade to new partners.",
        badges: [
          { text: "+0.6% Growth · +4 Stability", tone: "positive" },
          { text: "+$20B Debt", tone: "negative" },
        ],
        aiWeight: () => 40,
        apply: (state, nation) => {
          const cost = Math.min(34, Math.max(8, Math.round(nation.gdpB * 0.012)));
          nation.treasuryB -= Math.round(cost * 0.4);
          nation.debtB += Math.round(cost * 0.6);
          addNationModifier(state, nation, "GROWTH", 0.006, GROWTH_EFFECT_DAYS);
          nation.stability = clamp(nation.stability + 4, 0, 100);
          nation.economicDoctrine = "STATE_INDUSTRIAL_POLICY";

          for (const peerId of ["DEU", "JPN", "IND", "BRA"]) {
            if (peerId !== nation.id) adjustBilateral(state, nation.id, peerId, 10, -3);
          }

          pushNewsWire(
            state,
            "MARKET",
            `${nation.name.toUpperCase()} STIMULUS PIVOT: Government unveils domestic industrial subsidy package and non-US export diversification.`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_CONCEDE_LNG_PURCHASE_QUOTA",
        label: "Buy US Energy",
        subtext: "Purchase American LNG and weapons to clear tariffs.",
        badges: [
          { text: "US Tariffs Cleared", tone: "positive" },
          { text: "-$20B · -7% Approval", tone: "negative" },
        ],
        aiWeight: (_state, nation) => (nation.id === "CHN" ? 5 : 20),
        apply: (state, nation) => {
          const payment = Math.min(22, Math.max(5, Math.round(nation.gdpB * 0.01)));
          nation.politicalPower = clamp(nation.politicalPower - 25, 0, 500);
          nation.approval = clamp(nation.approval - 7, 0, 100);
          nation.treasuryB -= payment;
          nation.inflation = Math.max(0.005, nation.inflation - 0.003);
          setCountryFlag(nation, "usa_bilateral_exempt", true, state.day, 180);

          const usa = state.nations["USA"];
          if (usa && usa.alive) {
            usa.treasuryB += Math.round(payment * 0.75);
            getOrCreateEdge(nation, "USA").tariffExtra = 0;
            getOrCreateEdge(usa, nation.id).tariffExtra = 0;
            adjustBilateral(state, nation.id, "USA", 16, -6);
          }

          pushNewsWire(
            state,
            "WIRE",
            `TARIFF CARVE-OUT: ${nation.name} signs $${payment}B American LNG and defense purchase agreement to lift bilateral duties.`,
            nation.id,
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 5. EVT_NATO_ARTICLE5_AMBIGUITY
  // --------------------------------------------------------------------------
  {
    id: "EVT_NATO_ARTICLE5_AMBIGUITY",
    category: "GEOPOLITICS",
    urgency: "MAJOR",
    durationDays: 7,
    baseDailyProb: 0.11,
    globalOnceKey: () => "EVT_NATO_ARTICLE5_AMBIGUITY",
    scanCandidates: (state) => {
      const usa = state.nations["USA"];
      if (
        usa &&
        usa.alive &&
        state.day >= 16 &&
        state.natoCohesion <= 72 &&
        !state.firedOnceGlobal.includes("EVT_NATO_ARTICLE5_AMBIGUITY")
      ) {
        return [{ nationId: "USA", ctx: {} }];
      }
      return [];
    },
    canFire: (state, nation) =>
      nation.id === "USA" && nation.alive && !state.firedOnceGlobal.includes("EVT_NATO_ARTICLE5_AMBIGUITY"),
    buildHeader: () => ({
      title: "NATO Burden-Sharing Showdown",
      description:
        "Pentagon audits show European allies lagging behind war targets as Article 5 goes on trial.",
    }),
    buildOptions: () => [
      {
        id: "OPT_NO_PAY_NO_PROTECTION",
        label: "No Pay, No Protection",
        subtext: "Pull forces back from allies spending under 3.5%.",
        badges: [
          { text: "+$25B Saved", tone: "positive" },
          { text: "-24 NATO Cohesion", tone: "negative" },
        ],
        aiWeight: (state) => (state.worldFlags["usa_2024_mandate"] === "AMERICA_FIRST_BLITZ" ? 45 : 20),
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower + 40, 0, 500);
          usa.treasuryB += 25;
          usa.credibility = clamp(usa.credibility - 0.15, 0.2, 1.2);
          state.natoCohesion = clamp(state.natoCohesion - 24, 0, 100);
          state.worldFlags["nato_article5_crisis"] = "SEVERE";
          adjustGlobalEscalation(state, 10);

          // Redeploy forward US ground/air units in Western Europe back toward US staging
          const homePos = getNationFocusPos(state, "USA") ?? { lon: -77.01, lat: 38.9 };
          for (const unit of Object.values(state.units)) {
            if (
              unit.nationId === "USA" &&
              unit.pos.lon >= -10 &&
              unit.pos.lon <= 25 &&
              unit.pos.lat >= 36 &&
              unit.pos.lat <= 62
            ) {
              unit.waypoints = [homePos];
              unit.posture = "MOVE";
            }
          }

          const euTarget = EU_NATO_CORE.includes(state.playerNationId)
            ? state.playerNationId
            : state.nations["FRA"]?.alive
              ? "FRA"
              : "DEU";
          scheduleDelayedEvent(state, 3, "EVT_EU_STRATEGIC_AUTONOMY_PACT", euTarget);

          pushNewsWire(
            state,
            "DEFCON",
            "NATO EARTHQUAKE: Washington conditions Article 5 on 3.5% defense spending and orders force redeployments out of Europe.",
            "USA",
          );
        },
      },
      {
        id: "OPT_BINDING_35_COMPACT",
        label: "Enforce 3.5% Spending",
        subtext: "Keep the nuclear shield in return for allied budget hikes.",
        badges: [
          { text: "+$20B Arms Orders", tone: "positive" },
          { text: "Allies Hike Defense", tone: "positive" },
        ],
        aiWeight: () => 50,
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower + 20, 0, 500);
          usa.treasuryB += 20;
          state.natoCohesion = clamp(state.natoCohesion - 8, 0, 100);
          state.worldFlags["nato_article5_crisis"] = "COMPACT";

          for (const memberId of NATO_MEMBERS) {
            if (memberId === "USA") continue;
            const ally = state.nations[memberId];
            if (ally && ally.alive && ally.milSpendShare < 0.034) {
              ally.milSpendShare = clamp(ally.milSpendShare + 0.006, 0.01, 0.35);
            }
          }

          const euTarget = EU_NATO_CORE.includes(state.playerNationId)
            ? state.playerNationId
            : state.nations["DEU"]?.alive
              ? "DEU"
              : "FRA";
          scheduleDelayedEvent(state, 4, "EVT_EU_STRATEGIC_AUTONOMY_PACT", euTarget);

          pushNewsWire(
            state,
            "WIRE",
            "BRUSSELS ULTIMATUM: European NATO capitals forced to hike defense budgets toward 3.5% GDP under Washington burden-sharing compact.",
            "USA",
          );
        },
      },
      {
        id: "OPT_IRONCLAD_EASTERN_SHIELD",
        label: "Deploy Jets to Poland",
        subtext: "Reaffirm Article 5 and deploy a fighter wing east.",
        badges: [
          { text: "+1 Jet in Poland", tone: "positive" },
          { text: "-$18B Funds", tone: "negative" },
        ],
        aiWeight: () => 15,
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower - 25, 0, 500);
          usa.approval = clamp(usa.approval - 4, 0, 100);
          usa.treasuryB -= 18;
          usa.credibility = clamp(usa.credibility + 0.12, 0.2, 1.2);
          state.natoCohesion = clamp(state.natoCohesion + 16, 0, 100);

          const warsawPos = getNationFocusPos(state, "POL") ?? { lon: 21.0, lat: 52.25 };
          spawnEventUnit(state, "USA", "STRIKE_WING", warsawPos, "USAF 31st Expeditionary Wing");
          adjustBilateral(state, "USA", "POL", 16, -6);
          adjustBilateral(state, "USA", "RUS", -14, 14);

          pushNewsWire(
            state,
            "CONFLICT",
            "EASTERN SHIELD: Washington reaffirms ironclad Article 5 commitment and forward-deploys USAF Strike Wing to Poland.",
            "USA",
            warsawPos,
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 6. EVT_EU_STRATEGIC_AUTONOMY_PACT
  // --------------------------------------------------------------------------
  {
    id: "EVT_EU_STRATEGIC_AUTONOMY_PACT",
    category: "GEOPOLITICS",
    urgency: "MAJOR",
    durationDays: 7,
    baseDailyProb: 0.1,
    globalOnceKey: () => "EVT_EU_STRATEGIC_AUTONOMY_PACT",
    scanCandidates: (state) => {
      if (
        state.day >= 18 &&
        (state.natoCohesion <= 64 ||
          state.globalEscalation >= 44 ||
          (state.day >= 24 && areHostileOrAtWar(state, "RUS", "UKR"))) &&
        !state.firedOnceGlobal.includes("EVT_EU_STRATEGIC_AUTONOMY_PACT")
      ) {
        const targetId = EU_NATO_CORE.includes(state.playerNationId)
          ? state.playerNationId
          : state.nations["FRA"]?.alive
            ? "FRA"
            : "DEU";
        if (state.nations[targetId]?.alive) {
          return [{ nationId: targetId, ctx: {} }];
        }
      }
      return [];
    },
    canFire: (state, nation) =>
      nation.alive && !state.firedOnceGlobal.includes("EVT_EU_STRATEGIC_AUTONOMY_PACT"),
    buildHeader: (_state, nation) => ({
      title: "Brussels Midnight Summit",
      description: `With American guarantees wavering, European leaders urge ${nation.name} to back joint defense bonds.`,
    }),
    buildOptions: () => [
      {
        id: "OPT_EUROBOND_NUCLEAR_UMBRELLA",
        label: "Issue EU Defense Bonds",
        subtext: "Fund continental air defense and eastern guarantees.",
        badges: [
          { text: "+1 Air Def · EU Rearms", tone: "positive" },
          { text: "+$42B Debt", tone: "negative" },
        ],
        aiWeight: () => 55,
        apply: (state, nation) => {
          nation.politicalPower = clamp(nation.politicalPower + 25, 0, 500);
          nation.debtB += 42;
          nation.inflation = clamp(nation.inflation + 0.003, 0, 0.5);
          nation.credibility = clamp(nation.credibility + 0.1, 0.2, 1.2);
          state.natoCohesion = clamp(state.natoCohesion + 12, 0, 100);
          state.worldFlags["eu_strategic_autonomy"] = true;

          const capPos = getNationFocusPos(state, nation.id) ?? { lon: 2.33, lat: 48.87 };
          spawnEventUnit(state, nation.id, "SAM_ABM", capPos, `${nation.id} SkyShield ABM Battery`);

          const pillarStates: NationId[] = ["FRA", "DEU", "GBR", "POL", "ITA", "ESP"];
          const easternFront: NationId[] = ["POL", "FIN", "EST", "LVA", "LTU", "ROU"];
          for (const euId of pillarStates) {
            const eu = state.nations[euId];
            if (!eu || !eu.alive) continue;
            eu.milSpendShare = clamp(eu.milSpendShare + 0.007, 0.01, 0.35);
            if (euId !== nation.id) adjustBilateral(state, nation.id, euId, 15, -5);
            for (const flankId of easternFront) {
              if (flankId !== euId && state.nations[flankId]?.alive) {
                getOrCreateEdge(eu, flankId).guarantee = true;
              }
            }
          }

          pushNewsWire(
            state,
            "WIRE",
            `BRUSSELS PACT: ${nation.name} leads €500B European Defense Bond and continental nuclear deterrence umbrella.`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_BUY_AMERICAN_ANCHOR",
        label: "Buy American Weapons",
        subtext: "Purchase US air defense and LNG to keep Washington anchored.",
        badges: [
          { text: "+14 NATO Cohesion", tone: "positive" },
          { text: "-$30B Funds", tone: "negative" },
        ],
        aiWeight: () => 30,
        apply: (state, nation) => {
          nation.treasuryB -= 30;
          nation.politicalPower = clamp(nation.politicalPower - 15, 0, 500);
          state.natoCohesion = clamp(state.natoCohesion + 14, 0, 100);
          if (state.nations["USA"]?.alive) {
            state.nations["USA"].treasuryB += 22;
            adjustBilateral(state, nation.id, "USA", 18, -6);
          }

          pushNewsWire(
            state,
            "MARKET",
            `ATLANTIC PROCUREMENT: ${nation.name} signs $30B US air-defense and energy package to stabilize NATO ties.`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_SOVEREIGN_BORDERS_ONLY",
        label: "Guard Our Borders Only",
        subtext: "Veto shared debt and focus strictly on homeland defense.",
        badges: [
          { text: "+4% Approval", tone: "positive" },
          { text: "-12 NATO Cohesion", tone: "negative" },
        ],
        aiWeight: () => 15,
        apply: (state, nation) => {
          nation.politicalPower = clamp(nation.politicalPower + 20, 0, 500);
          nation.approval = clamp(nation.approval + 4, 0, 100);
          nation.foreignDoctrine = "SOVEREIGN_REALISM";
          state.natoCohesion = clamp(state.natoCohesion - 12, 0, 100);

          pushNewsWire(
            state,
            "WIRE",
            `BRUSSELS DEADLOCK: ${nation.name} vetoes joint European defense borrowing, fracturing continental security talks.`,
            nation.id,
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 7. EVT_EASTERN_EUROPE_24HR_PEACE_PLAN
  // --------------------------------------------------------------------------
  {
    id: "EVT_EASTERN_EUROPE_24HR_PEACE_PLAN",
    category: "GEOPOLITICS",
    urgency: "CRISIS_COUNTDOWN",
    durationDays: 6,
    baseDailyProb: 0.14,
    globalOnceKey: () => "EVT_EASTERN_EUROPE_24HR_PEACE_PLAN",
    scanCandidates: (state) => {
      const usa = state.nations["USA"];
      if (
        usa &&
        usa.alive &&
        state.day >= 12 &&
        areHostileOrAtWar(state, "RUS", "UKR") &&
        !state.firedOnceGlobal.includes("EVT_EASTERN_EUROPE_24HR_PEACE_PLAN")
      ) {
        return [{ nationId: "USA", ctx: {} }];
      }
      return [];
    },
    canFire: (state, nation) =>
      nation.id === "USA" &&
      nation.alive &&
      areHostileOrAtWar(state, "RUS", "UKR") &&
      !state.firedOnceGlobal.includes("EVT_EASTERN_EUROPE_24HR_PEACE_PLAN"),
    buildHeader: () => ({
      title: "The 24-Hour Ukraine Plan",
      description:
        "Brutal attrition grinds across eastern Ukraine as envoys present three stark choices to Washington.",
      counterpartyId: "UKR",
    }),
    buildOptions: () => [
      {
        id: "OPT_ARMED_DMZ_ULTIMATUM",
        label: "Broker Peace Accord & DMZ",
        subtext: "Press both capitals for an immediate ceasefire and de-escalation.",
        badges: [
          { text: "Lower Global Tension · -Infamy", tone: "positive" },
          { text: "Pressures Kyiv", tone: "warning" },
        ],
        aiWeight: () => 55,
        apply: (state, usa) => {
          usa.politicalPower = clamp(usa.politicalPower + 30, 0, 500);
          state.natoCohesion = clamp(state.natoCohesion - 6, 0, 100);
          state.worldFlags["usa_ukraine_plan"] = "DMZ_ULTIMATUM";
          adjustGlobalEscalation(state, -6);
          addWorldInfamyAndOpinionShift(state, "USA", -8, 12, {
            scope: "PEACEFUL_DEESCALATION",
          });
          adjustBilateral(state, "USA", "UKR", -15, 0);

          scheduleDelayedEvent(state, 2, "EVT_KYIV_EXISTENTIAL_DILEMMA", "UKR");

          pushNewsWire(
            state,
            "WIRE",
            "CEASEFIRE ACCORD PUSH: Washington demands immediate Moscow-Kyiv frontline freeze along a monitored demilitarized zone.",
            "USA",
          );
        },
      },
      {
        id: "OPT_DOUBLE_AID_DEEP_STRIKES",
        label: "Double Munitions & Industrial Aid",
        subtext: "Surge stockpiles, munitions, and factory capacity to Kyiv.",
        badges: [
          { text: "+Munitions, Stockpiles & IC", tone: "positive" },
          { text: "-$30B · High Tension", tone: "negative" },
        ],
        aiWeight: () => 25,
        apply: (state, usa) => {
          usa.treasuryB -= 30;
          usa.credibility = clamp(usa.credibility + 0.12, 0.2, 1.2);
          state.natoCohesion = clamp(state.natoCohesion + 10, 0, 100);
          state.worldFlags["usa_ukraine_plan"] = "DOUBLE_AID";
          adjustGlobalEscalation(state, 14, 3);
          adjustBilateral(state, "USA", "RUS", -25, 22);
          adjustBilateral(state, "USA", "UKR", 20, -5);

          const ukr = state.nations["UKR"];
          if (ukr && ukr.alive) {
            ukr.treasuryB += 25;
            ukr.stockpile.ENG = Math.min(ukr.stockpileCap.ENG, ukr.stockpile.ENG + 25);
            ukr.stockpile.MIN = Math.min(ukr.stockpileCap.MIN, ukr.stockpile.MIN + 25);
            ukr.stockpile.CHIP = Math.min(ukr.stockpileCap.CHIP, ukr.stockpile.CHIP + 25);
            addNationModifier(state, ukr, "MIL_IC", 4, SURGE_EFFECT_DAYS);
            ukr.manpowerPoolK += 35;
            ukr.warSupport = clamp(ukr.warSupport + 0.12, 0.05, 1);
            getOrCreateEdge(usa, "UKR").advisorTier = 3;
            for (const unit of Object.values(state.units)) {
              if (unit.nationId !== "UKR") continue;
              unit.supplyStock = 1;
              unit.magazine = unit.magazineMax;
              unit.reloadProgress = 1;
            }
            if (ukr.productionQueue.length > 0) {
              ukr.productionQueue[0].progressIC = Math.min(
                ukr.productionQueue[0].totalIC,
                ukr.productionQueue[0].progressIC + 18,
              );
            }
            scheduleDelayedEvent(state, 2, "EVT_KYIV_EXISTENTIAL_DILEMMA", "UKR");
          }

          pushNewsWire(
            state,
            "CONFLICT",
            "DEEP-STRIKE CLEARANCE: Washington surges $25B munitions and industrial package to Kyiv and clears long-range strikes.",
            "USA",
          );
        },
      },
      {
        id: "OPT_HALT_UKRAINE_AID",
        label: "Cut All US Aid",
        subtext: "Halt military transfers and conserve stockpiles.",
        badges: [
          { text: "+$28B Saved", tone: "positive" },
          { text: "-16 NATO Cohesion", tone: "negative" },
        ],
        aiWeight: () => 20,
        apply: (state, usa) => {
          usa.treasuryB += 28;
          usa.stockpile.CHIP = Math.min(usa.stockpileCap.CHIP, usa.stockpile.CHIP + 20);
          usa.stockpile.MIN = Math.min(usa.stockpileCap.MIN, usa.stockpile.MIN + 20);
          usa.credibility = clamp(usa.credibility - 0.18, 0.2, 1.2);
          state.natoCohesion = clamp(state.natoCohesion - 16, 0, 100);
          state.worldFlags["usa_ukraine_plan"] = "AID_CUTOFF";

          const ukr = state.nations["UKR"];
          if (ukr && ukr.alive) {
            ukr.warSupport = clamp(ukr.warSupport - 0.15, 0.05, 1);
            getOrCreateEdge(usa, "UKR").advisorTier = 0;
            adjustBilateral(state, "USA", "UKR", -28, 0);
            scheduleDelayedEvent(state, 1, "EVT_KYIV_EXISTENTIAL_DILEMMA", "UKR");
          }
          adjustBilateral(state, "USA", "RUS", 10, -8);

          pushNewsWire(
            state,
            "WIRE",
            "AID CUTOFF: Washington halts military transfers to Ukraine, triggering emergency crisis talks in Kyiv and Brussels.",
            "USA",
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 8. EVT_KYIV_EXISTENTIAL_DILEMMA
  // --------------------------------------------------------------------------
  {
    id: "EVT_KYIV_EXISTENTIAL_DILEMMA",
    category: "MILITARY",
    urgency: "CRISIS_COUNTDOWN",
    durationDays: 5,
    baseDailyProb: 0.14,
    globalOnceKey: () => "EVT_KYIV_EXISTENTIAL_DILEMMA",
    ignoredOptionId: "OPT_TOTAL_MOBILIZATION_EUROPEAN_BACKSTOP",
    scanCandidates: (state) => {
      const ukr = state.nations["UKR"];
      if (
        ukr &&
        ukr.alive &&
        state.day >= 16 &&
        areHostileOrAtWar(state, "UKR", "RUS") &&
        !state.firedOnceGlobal.includes("EVT_KYIV_EXISTENTIAL_DILEMMA")
      ) {
        return [{ nationId: "UKR", ctx: {} }];
      }
      return [];
    },
    canFire: (state, nation) =>
      nation.id === "UKR" &&
      nation.alive &&
      areHostileOrAtWar(state, "UKR", "RUS") &&
      !state.firedOnceGlobal.includes("EVT_KYIV_EXISTENTIAL_DILEMMA"),
    buildHeader: () => ({
      title: "Kyiv's Midnight Council",
      description:
        "With winter power grids under bombardment and US policy shifting, Ukraine faces a defining choice.",
      counterpartyId: "RUS",
    }),
    buildOptions: () => [
      {
        id: "OPT_ARMED_DMZ_CEASEFIRE",
        label: "Sign Peace Accord & 180d Truce",
        subtext: "Peacefully end active hostilities, freeze frontlines for 180 days, and rebuild.",
        badges: [
          { text: "180d Peace Truce · +$30B", tone: "positive" },
          { text: "-12% Approval", tone: "negative" },
        ],
        aiWeight: (state) =>
          state.worldFlags["usa_ukraine_plan"] === "DMZ_ULTIMATUM"
            ? 50
            : state.worldFlags["usa_ukraine_plan"] === "AID_CUTOFF"
              ? 40
              : 10,
        apply: (state, ukr) => {
          const rus = state.nations["RUS"];
          if (!areAtFullWar(state, "RUS", "UKR") && asksPlayerForPeace(state, "UKR", "RUS")) {
            pushNewsWire(
              state,
              "WIRE",
              "EASTERN FRONT: Kyiv offers Moscow a ceasefire along the current front line.",
              "UKR",
            );
            return;
          }
          ukr.warExhaustion = clamp(ukr.warExhaustion - 25, 0, 100);
          ukr.stability = clamp(ukr.stability + 12, 0, 100);
          ukr.treasuryB += 30;
          ukr.approval = clamp(ukr.approval - 12, 0, 100);
          ukr.regimeCohesion = clamp(ukr.regimeCohesion - 10, 0, 100);

          if (rus && rus.alive) {
            if (state.playerNationId === "RUS" && areAtFullWar(state, "RUS", "UKR")) {
              // Give a human Russia player a formal PendingPeaceDeal on their command bar
              state.pendingPeaceDeals.push({
                id: `pd_ukr_dmz_${state.day}`,
                victorId: "RUS",
                loserId: "UKR",
                warScore: 42,
                createdDay: state.day,
              });
            } else {
              const truceTick = state.tick + 180 * 8;
              const eUR = getOrCreateEdge(ukr, "RUS");
              const eRU = getOrCreateEdge(rus, "UKR");
              eUR.stance = "NEUTRAL";
              eRU.stance = "NEUTRAL";
              eUR.conflictStartedDay = undefined;
              eRU.conflictStartedDay = undefined;
              eUR.truceUntilTick = truceTick;
              eRU.truceUntilTick = truceTick;
              eUR.relation = clamp(eUR.relation + 12, -100, 100);
              eRU.relation = clamp(eRU.relation + 12, -100, 100);
              rus.warExhaustion = clamp(rus.warExhaustion - 18, 0, 100);
              rus.approval = clamp(rus.approval + 8, 0, 100);

              for (const city of Object.values(state.cities)) {
                if (
                  (city.controllerId === "UKR" && city.siegeAttackerId === "RUS") ||
                  (city.controllerId === "RUS" && city.siegeAttackerId === "UKR")
                ) {
                  city.siegeProgress = 0;
                  city.siegeAttackerId = undefined;
                  city.siegeWedgesMask = 0;
                }
              }

              for (const unit of Object.values(state.units)) {
                if (unit.nationId === "UKR" || unit.nationId === "RUS") {
                  unit.engagedWithId = undefined;
                  unit.targetUnitId = undefined;
                  unit.targetCityId = undefined;
                  unit.posture = "HOLD";
                  unit.waypoints = [];
                }
              }
            }
          }

          addWorldInfamyAndOpinionShift(state, "UKR", -8, 12, {
            scope: "PEACEFUL_DEESCALATION",
            targetId: "RUS",
          });
          state.worldFlags["ukraine_war_frozen"] = true;
          adjustGlobalEscalation(state, -14);

          pushNewsWire(
            state,
            "WIRE",
            "EASTERN FRONT DMZ: Kyiv signs armed ceasefire accord; frontline guns fall silent across Donbas.",
            "UKR",
          );
        },
      },
      {
        id: "OPT_TOTAL_MOBILIZATION_EUROPEAN_BACKSTOP",
        label: "Total Mobilization",
        subtext: "Mobilize 120,000 reserves, surge factory output, and draw EU munitions.",
        badges: [
          { text: "+120K Troops · +IC & Munitions", tone: "positive" },
          { text: "+8 War Exhaustion", tone: "negative" },
        ],
        aiWeight: () => 35,
        apply: (state, ukr) => {
          ukr.mobilizationTier = 3;
          ukr.manpowerPoolK += 120;
          ukr.treasuryB += 22;
          ukr.stockpile.ENG = Math.min(ukr.stockpileCap.ENG, ukr.stockpile.ENG + 20);
          ukr.stockpile.MIN = Math.min(ukr.stockpileCap.MIN, ukr.stockpile.MIN + 25);
          ukr.stockpile.CHIP = Math.min(ukr.stockpileCap.CHIP, ukr.stockpile.CHIP + 20);
          addNationModifier(state, ukr, "MIL_IC", 4.5, SURGE_EFFECT_DAYS);
          ukr.approval = clamp(ukr.approval - 8, 0, 100);
          ukr.warExhaustion = clamp(ukr.warExhaustion + 8, 0, 100);
          ukr.warSupport = clamp(ukr.warSupport + 0.1, 0.05, 1);

          for (const unit of Object.values(state.units)) {
            if (unit.nationId !== "UKR") continue;
            unit.supplyStock = 1;
            unit.magazine = unit.magazineMax;
            unit.reloadProgress = 1;
          }
          if (ukr.productionQueue.length > 0) {
            ukr.productionQueue[0].progressIC = Math.min(
              ukr.productionQueue[0].totalIC,
              ukr.productionQueue[0].progressIC + 16,
            );
          }

          const kyivPos = getNationFocusPos(state, "UKR") ?? { lon: 30.51, lat: 50.44 };
          for (const euId of ["DEU", "GBR", "FRA", "POL"]) {
            const ally = state.nations[euId];
            if (ally && ally.alive) {
              ally.treasuryB -= 5;
              const edge = getOrCreateEdge(ally, "UKR");
              if (edge.advisorTier < 2) edge.advisorTier = 2;
            }
          }

          pushNewsWire(
            state,
            "CONFLICT",
            "KYIV FIGHTS ON: Ukraine rejects territorial concessions, mobilizes 120,000 reserves, and surges wartime factory munitions.",
            "UKR",
            kyivPos,
          );
        },
      },
      {
        id: "OPT_OPERATION_SPIDERWEB",
        label: "Launch Deep Drone Strikes",
        subtext: "Strike strategic bomber bases and refineries inside Russia.",
        badges: [
          { text: "Cripples Russian Airbases", tone: "positive" },
          { text: "High Escalation", tone: "negative" },
        ],
        aiWeight: (state) => (state.worldFlags["usa_ukraine_plan"] === "DOUBLE_AID" ? 55 : 25),
        apply: (state, ukr) => {
          ukr.approval = clamp(ukr.approval + 10, 0, 100);
          ukr.warSupport = clamp(ukr.warSupport + 0.15, 0.05, 1);
          adjustGlobalEscalation(state, 16, 3);

          const rus = state.nations["RUS"];
          if (rus && rus.alive) {
            addNationModifier(
              state,
              rus,
              "ENG_INCOME",
              -Math.round(rus.resourceSupply.ENG * 0.18),
              SURGE_EFFECT_DAYS,
            );
            rus.stability = clamp(rus.stability - 7, 0, 100);

            let hitUnits = 0;
            for (const unit of Object.values(state.units)) {
              if (
                unit.nationId === "RUS" &&
                (unit.type === "STRIKE_WING" || unit.type === "OTH_RADAR" || unit.type === "MISSILE_COMPLEX")
              ) {
                unit.hp = Math.max(12, Math.round(unit.hp * 0.62));
                unit.org = Math.max(15, Math.round(unit.org * 0.58));
                state.impacts.push({
                  id: `imp_spiderweb_${state.tick}_${hitUnits}`,
                  pos: { lon: unit.pos.lon, lat: unit.pos.lat },
                  kind: "CONVENTIONAL_HIT",
                  createdAtTick: state.tick,
                  expiresAtTick: state.tick + 16,
                  radiusKm: 180,
                  label: "Operation Spiderweb UAV Strike",
                });
                hitUnits++;
                if (hitUnits >= 3) break;
              }
            }

            let hitCities = 0;
            for (const city of Object.values(state.cities)) {
              if (city.countryId === "RUS" && hitCities < 2) {
                city.supplyDamage = clamp(city.supplyDamage + 0.35, 0, 1);
                hitCities++;
              }
            }
          }

          pushNewsWire(
            state,
            "CONFLICT",
            "OPERATION SPIDERWEB: Covert Ukrainian container-launched drone swarms strike strategic airbases and refineries deep inside Russia!",
            "UKR",
            getNationFocusPos(state, "RUS"),
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 9. EVT_TAIWAN_SILICON_QUARANTINE
  // --------------------------------------------------------------------------
  {
    id: "EVT_TAIWAN_SILICON_QUARANTINE",
    category: "MILITARY",
    urgency: "CRISIS_COUNTDOWN",
    durationDays: 6,
    baseDailyProb: 0.09,
    globalOnceKey: () => "EVT_TAIWAN_SILICON_QUARANTINE",
    scanCandidates: (state) => {
      const chn = state.nations["CHN"];
      const twn = state.nations["TWN"];
      const usa = state.nations["USA"];
      if (
        !chn ||
        !chn.alive ||
        !twn ||
        !twn.alive ||
        areAtFullWar(state, "CHN", "TWN") ||
        state.day < 20 ||
        state.firedOnceGlobal.includes("EVT_TAIWAN_SILICON_QUARANTINE")
      ) {
        return [];
      }
      const usaDistracted = Boolean(usa && isAtWar(state, usa));
      const westernFractured = state.natoCohesion <= 62;
      const highTensionWindow =
        state.globalEscalation >= 42 ||
        areHostileOrAtWar(state, "CHN", "TWN") ||
        (state.day >= 28 && (chn.relations["USA"]?.relation ?? 0) <= -20);

      if (usaDistracted || westernFractured || highTensionWindow) {
        return [{ nationId: "CHN", ctx: {} }];
      }
      return [];
    },
    canFire: (state, nation) =>
      nation.id === "CHN" &&
      nation.alive &&
      Boolean(state.nations["TWN"]?.alive) &&
      !areAtFullWar(state, "CHN", "TWN") &&
      !state.firedOnceGlobal.includes("EVT_TAIWAN_SILICON_QUARANTINE"),
    buildHeader: () => ({
      title: "Operation Joint Sword",
      description:
        "Naval and rocket forces encircle the Taiwan Strait, threatening half the world's advanced chip supply.",
      counterpartyId: "TWN",
    }),
    buildOptions: () => [
      {
        id: "OPT_COAST_GUARD_QUARANTINE",
        label: "Quarantine Taiwan Ports",
        subtext: "Interdict strait shipping and enter localized maritime hostilities.",
        badges: [
          { text: "Strait Interdiction · +7% Approval", tone: "warning" },
          { text: "Strait Hostilities", tone: "negative" },
        ],
        aiWeight: () => 55,
        apply: (state, chn) => {
          chn.politicalPower = clamp(chn.politicalPower + 25, 0, 500);
          chn.approval = clamp(chn.approval + 7, 0, 100);
          shockSpotPrice(state, "CHIP", 1.45);
          state.worldFlags["taiwan_crisis_mode"] = "QUARANTINE";

          const strait = state.chokepoints["TAIWAN_STRAIT"];
          syncChokepointDisruptor(strait, "CHN", true);

          const twn = state.nations["TWN"];
          if (twn && twn.alive) {
            twn.stockpile.ENG = 0;
            twn.resourceShortage.ENG = Math.max(twn.resourceShortage.ENG, 0.45);
            addNationModifier(state, twn, "GROWTH", -0.025, GROWTH_EFFECT_DAYS);
            adjustBilateral(state, "CHN", "TWN", -40, 35, "PROXY_HOSTILITY");
          }

          addWorldInfamyAndOpinionShift(state, "CHN", 12, -16, {
            scope: "CHOKEPOINT_DISRUPTION",
            littorals: strait?.littorals,
          });
          adjustGlobalEscalation(state, 14);

          if (state.nations["USA"]?.alive) {
            scheduleDelayedEvent(state, 1, "EVT_SILICON_SHIELD_RESPONSE", "USA");
          }
          if (
            (state.playerNationId === "TWN" || state.playerNationId === "JPN") &&
            state.nations[state.playerNationId]?.alive
          ) {
            scheduleDelayedEvent(state, 1, "EVT_SILICON_SHIELD_RESPONSE", state.playerNationId);
          }

          pushNewsWire(
            state,
            "CONFLICT",
            "OPERATION JOINT SWORD: Beijing declares 'customs quarantine' around Taiwan; global semiconductor prices surge 45%!",
            "CHN",
            strait?.pos ?? { lon: 119.5, lat: 24.5 },
          );
        },
      },
      {
        id: "OPT_FULL_TAIWAN_INVASION",
        label: "Escalate Cross-Strait Offensive",
        subtext: "Launch cyber blackout and cross-strait military confrontation.",
        badges: [
          { text: "Armed Confrontation w/ Taiwan", tone: "negative" },
          { text: "+High Infamy", tone: "negative" },
        ],
        aiWeight: () => 22,
        startsWarWith: (state) => (checkEscalateToTotalWar(state, "CHN", "TWN").ok ? "TWN" : null),
        apply: (state, chn) => {
          if (chn.mobilizationTier < 2) chn.mobilizationTier = 2;
          shockSpotPrice(state, "CHIP", 1.65);
          const canEscalateFullWar = checkEscalateToTotalWar(state, "CHN", "TWN").ok;
          state.worldFlags["taiwan_crisis_mode"] = canEscalateFullWar ? "INVASION" : "QUARANTINE";

          const strait = state.chokepoints["TAIWAN_STRAIT"];
          syncChokepointDisruptor(strait, "CHN", true);

          const twn = state.nations["TWN"];
          if (twn && twn.alive) {
            twn.mobilizationTier = 3;
            twn.warSupport = clamp(twn.warSupport + 0.2, 0.05, 1);
            if (canEscalateFullWar) {
              declareWarWithCallToArms(state, chn, twn);
            } else {
              adjustBilateral(state, "CHN", "TWN", -60, 55, "PROXY_HOSTILITY");
              addWorldInfamyAndOpinionShift(state, "CHN", 10, -12, {
                scope: "HOSTILITIES",
                targetId: "TWN",
              });
            }

            const taipeiPos = getNationFocusPos(state, "TWN") ?? { lon: 121.57, lat: 25.04 };
            state.cyberEffects.push({
              id: `cyb_evt_twn_${state.tick}`,
              ability: "CYBER_BLACKOUT",
              actorId: "CHN",
              targetNationId: "TWN",
              center: taipeiPos,
              radiusKm: 320,
              expiresAtTick: state.tick + 12,
            });
          }

          adjustGlobalEscalation(state, canEscalateFullWar ? 24 : 16);

          if (state.nations["USA"]?.alive) {
            scheduleDelayedEvent(state, 1, "EVT_SILICON_SHIELD_RESPONSE", "USA");
          }
          if (
            (state.playerNationId === "TWN" || state.playerNationId === "JPN") &&
            state.nations[state.playerNationId]?.alive
          ) {
            scheduleDelayedEvent(state, 1, "EVT_SILICON_SHIELD_RESPONSE", state.playerNationId);
          }

          pushNewsWire(
            state,
            "CONFLICT",
            canEscalateFullWar
              ? "FLASH TRAFFIC // TAIWAN INVASION: PLA Rocket Force and amphibious fleets escalate to full-scale assault across Taiwan Strait!"
              : "FLASH TRAFFIC // STRAIT CLASH: PLA Rocket Force and naval squadrons initiate armed cross-strait hostilities around Taiwan!",
            "CHN",
            { lon: 121.0, lat: 24.4 },
          );
        },
      },
      {
        id: "OPT_BIDE_TIME_CHIP_AUTONOMY",
        label: "Cross-Strait Accord & Chip Autonomy",
        subtext: "De-escalate strait tensions, reopen shipping, and fund domestic fabs.",
        badges: [
          { text: "180d Peace Accord · +Chip Output", tone: "positive" },
          { text: "-$20B Funds", tone: "neutral" },
        ],
        aiWeight: () => 23,
        apply: (state, chn) => {
          chn.treasuryB -= 20;
          addNationModifier(state, chn, "CHIP_INCOME", 12);
          chn.regimeCohesion = clamp(chn.regimeCohesion - 5, 0, 100);
          if (chn.activeResearch) {
            chn.activeResearch.progressRD += 45;
          } else {
            chn.stockpile.CHIP = Math.min(chn.stockpileCap.CHIP, chn.stockpile.CHIP + 30);
          }
          const strait = state.chokepoints["TAIWAN_STRAIT"];
          syncChokepointDisruptor(strait, "CHN", false);
          state.worldFlags["taiwan_quarantine"] = false;
          state.worldFlags["taiwan_crisis_mode"] = "DEFERRED";

          const twn = state.nations["TWN"];
          if (
            twn?.alive &&
            !areAtFullWar(state, "CHN", "TWN") &&
            !asksPlayerForPeace(state, "CHN", "TWN")
          ) {
            const truceTick = state.tick + 180 * 8;
            const eCT = getOrCreateEdge(chn, "TWN");
            const eTC = getOrCreateEdge(twn, "CHN");
            if (areInHostilities(state, "CHN", "TWN")) {
              eCT.stance = "NEUTRAL";
              eTC.stance = "NEUTRAL";
              eCT.conflictStartedDay = undefined;
              eTC.conflictStartedDay = undefined;
            }
            eCT.truceUntilTick = Math.max(eCT.truceUntilTick, truceTick);
            eTC.truceUntilTick = Math.max(eTC.truceUntilTick, truceTick);
            adjustBilateral(state, "CHN", "TWN", 15, -12);
          }
          addWorldInfamyAndOpinionShift(state, "CHN", -8, 12, {
            scope: "PEACEFUL_DEESCALATION",
            targetId: "TWN",
          });
          adjustGlobalEscalation(state, -6);

          pushNewsWire(
            state,
            "WIRE",
            "CROSS-STRAIT STAND-DOWN: PLA concludes Taiwan Strait drills and affirms maritime transit accord alongside $20B chip fund.",
            "CHN",
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 10. EVT_SILICON_SHIELD_RESPONSE
  // --------------------------------------------------------------------------
  {
    id: "EVT_SILICON_SHIELD_RESPONSE",
    category: "MILITARY",
    urgency: "CRISIS_COUNTDOWN",
    durationDays: 4,
    countryCooldownDays: 60,
    baseDailyProb: 0.09,
    scanCandidates: (state) => {
      if (state.day < 18) return [];
      const strait = state.chokepoints["TAIWAN_STRAIT"];
      const straitHot =
        state.worldFlags["taiwan_crisis_mode"] === "QUARANTINE" ||
        state.worldFlags["taiwan_crisis_mode"] === "INVASION" ||
        Boolean(strait && strait.disruption >= 0.38);
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      for (const nation of getEvaluatedPoliticalNations(state)) {
        if (nation.id === "CHN") continue;
        if (daysSinceCountryFired(state, nation.id, "EVT_SILICON_SHIELD_RESPONSE") < 60) continue;
        const chipCrisis = nation.resourceShortage.CHIP >= 0.16 || state.spotPrices.CHIP >= 195;
        if (straitHot || (nation.id === state.playerNationId && chipCrisis)) {
          out.push({ nationId: nation.id, ctx: {} });
        }
      }
      return out;
    },
    canFire: (state, nation) =>
      nation.alive &&
      nation.id !== "CHN" &&
      (state.worldFlags["taiwan_crisis_mode"] === "QUARANTINE" ||
        state.worldFlags["taiwan_crisis_mode"] === "INVASION" ||
        Boolean(state.chokepoints["TAIWAN_STRAIT"] && state.chokepoints["TAIWAN_STRAIT"].disruption >= 0.35) ||
        nation.resourceShortage.CHIP >= 0.16 ||
        state.spotPrices.CHIP >= 195),
    buildHeader: (state) => {
      const invasion = state.worldFlags["taiwan_crisis_mode"] === "INVASION";
      return {
        title: invasion ? "Taiwan Under Invasion" : "Taiwan Blockade Crisis",
        description: invasion
          ? "Missiles and landing craft hit Taiwan while Pacific allies watch whether we fight or flinch."
          : "Chinese warships interdict Taiwan's ports, choking global chip supplies and testing naval resolve.",
        counterpartyId: "CHN",
      };
    },
    buildOptions: (state) => {
      const invasion = state.worldFlags["taiwan_crisis_mode"] === "INVASION";
      return [
        {
          id: "OPT_SEVENTH_FLEET_ARMED_CONVOY",
          label: invasion ? "Authorize Naval Intervention" : "Challenge the Quarantine",
          subtext: "Surge fleet readiness and authorize warships to contest the strait.",
          badges: [
            { text: "Fleet Readiness Max · +Fuel", tone: "positive" },
            { text: "Naval Hostilities w/ China", tone: "negative" },
          ],
          aiWeight: (s, actor) => {
            const hasWarships = Object.values(s.units).some(
              (u) =>
                u.hp > 0 &&
                u.nationId === actor.id &&
                (u.type === "CARRIER_GROUP" || u.type === "MISSILE_SUB"),
            );
            if (!hasWarships && actor.id !== "TWN") return 1;
            return actor.foreignDoctrine === "FORWARD_DETERRENCE" ||
              state.worldFlags["usa_2024_mandate"] === "PACIFIC_HAWK_PIVOT"
              ? 60
              : 38;
          },
          startsWarWith: (s, actor) =>
            invasion && checkEscalateToTotalWar(s, actor.id, "CHN").ok ? "CHN" : null,
          apply: (s, actor) => {
            actor.credibility = clamp(actor.credibility + 0.2, 0.2, 1.2);
            actor.stockpile.ENG = Math.min(actor.stockpileCap.ENG, actor.stockpile.ENG + 15);
            addNationModifier(s, actor, "MIL_IC", 1.5, SURGE_EFFECT_DAYS);
            for (const unit of Object.values(s.units)) {
              if (unit.nationId !== actor.id) continue;
              const bp = UNIT_BLUEPRINTS[unit.type];
              if (bp.domain === "NAVAL" || bp.domain === "AIR" || actor.id === "TWN") {
                unit.supplyStock = 1;
                unit.org = unit.maxOrg;
                unit.magazine = unit.magazineMax;
                unit.reloadProgress = 1;
              }
            }

            const deployPos: GeoPoint = { lon: 121.8, lat: 24.3 };
            const strait = s.chokepoints["TAIWAN_STRAIT"];
            if (strait) {
              strait.disruption = Math.max(0.15, strait.disruption - 0.25);
            }
            shockSpotPrice(s, "CHIP", 0.86);

            if (s.nations["TWN"]?.alive && actor.id !== "TWN") {
              const partnerStance: DiploStance =
                s.playerNationId === "TWN" || s.playerNationId === actor.id
                  ? "STRATEGIC_PARTNER"
                  : "ALLY";
              adjustBilateral(s, actor.id, "TWN", 25, -10, partnerStance);
              getOrCreateEdge(actor, "TWN").guarantee = true;
            }

            const chn = s.nations["CHN"];
            if (chn?.alive && actor.id !== "CHN") {
              if (invasion && checkEscalateToTotalWar(s, actor.id, "CHN").ok) {
                declareWarWithCallToArms(s, actor, chn);
              } else {
                adjustBilateral(s, actor.id, "CHN", -45, 40, "PROXY_HOSTILITY");
              }
            }

            adjustGlobalEscalation(s, 14);

            pushNewsWire(
              s,
              "CONFLICT",
              `ARMED CONVOY READINESS: ${actor.name} places naval and air forces at maximum combat readiness and authorizes Taiwan Strait escort hostilities!`,
              actor.id,
              deployPos,
            );
          },
        },
        {
          id: "OPT_SWIFT_MALACCA_FREEZE",
          label: "Freeze SWIFT & Embargo Trade",
          subtext: "Sanction Beijing's dollar reserves and authorize Malacca interdiction.",
          badges: [
            { text: "China Reserves Hit", tone: "warning" },
            { text: "+0.8% Inflation", tone: "negative" },
          ],
          aiWeight: () => 42,
          apply: (s, actor) => {
            actor.inflation = clamp(actor.inflation + 0.008, 0, 0.5);
            actor.credibility = clamp(actor.credibility - 0.06, 0.2, 1.2);

            const chn = s.nations["CHN"];
            if (chn && chn.alive) {
              chn.swiftSanctioned = true;
              const exposedHit = Math.max(
                20,
                Math.round(Math.max(40, chn.treasuryB) * (1 - chn.protectedReserveRatio) * 0.45),
              );
              chn.treasuryB = Math.max(0, chn.treasuryB - exposedHit);
              addNationModifier(s, chn, "GROWTH", -0.022, GROWTH_EFFECT_DAYS);
              adjustBilateral(s, actor.id, "CHN", -40, 28, "SANCTIONED_EMBARGOED");
            }

            const malacca = s.chokepoints["MALACCA"];
            const actorHasShipsInMalacca = Object.values(s.units).some(
              (u) =>
                u.hp > 0 &&
                u.nationId === actor.id &&
                (u.type === "CARRIER_GROUP" || u.type === "MISSILE_SUB"),
            );
            if (malacca && actorHasShipsInMalacca) {
              syncChokepointDisruptor(malacca, actor.id, true);
            }
            adjustGlobalEscalation(s, 10);

            pushNewsWire(
              s,
              "MARKET",
              `DOLLAR & TRADE FREEZE: ${actor.name} imposes full SWIFT financial sanctions on China over Taiwan Strait crisis!`,
              actor.id,
              malacca?.pos,
            );
          },
        },
        {
          id: "OPT_SILICON_LIFEBOAT_EVAC",
          label: "Strait De-escalation Accord",
          subtext: "Back diplomatic transit safeguards, shore up chip stocks, and avoid naval war.",
          badges: [
            { text: "+Chip Resilience · Peace Accord", tone: "positive" },
            { text: "-Credibility", tone: "warning" },
          ],
          aiWeight: () => 20,
          apply: (s, actor) => {
            addNationModifier(s, actor, "CHIP_INCOME", 14);
            actor.stockpile.CHIP = Math.min(actor.stockpileCap.CHIP, actor.stockpile.CHIP + 18);
            actor.credibility = clamp(actor.credibility - 0.16, 0.2, 1.2);

            if (
              actor.id === "TWN" &&
              s.nations["CHN"]?.alive &&
              !areAtFullWar(s, "TWN", "CHN") &&
              !asksPlayerForPeace(s, "TWN", "CHN")
            ) {
              const truceTick = s.tick + 180 * 8;
              const eTC = getOrCreateEdge(actor, "CHN");
              const eCT = getOrCreateEdge(s.nations["CHN"], "TWN");
              eTC.stance = "NEUTRAL";
              eCT.stance = "NEUTRAL";
              eTC.conflictStartedDay = undefined;
              eCT.conflictStartedDay = undefined;
              eTC.truceUntilTick = Math.max(eTC.truceUntilTick, truceTick);
              eCT.truceUntilTick = Math.max(eCT.truceUntilTick, truceTick);
              syncChokepointDisruptor(s.chokepoints["TAIWAN_STRAIT"], "CHN", false);
              s.worldFlags["taiwan_quarantine"] = false;
            }

            addWorldInfamyAndOpinionShift(s, actor.id, -8, 12, {
              scope: "PEACEFUL_DEESCALATION",
            });
            adjustGlobalEscalation(s, -10);

            pushNewsWire(
              s,
              "MARKET",
              `STRAIT DE-ESCALATION: ${actor.name} backs maritime semiconductor transit accord and expands emergency domestic chip buffers.`,
              actor.id,
            );
          },
        },
      ];
    },
  },

  // --------------------------------------------------------------------------
  // 11. EVT_HORMUZ_CHOKEPOINT_CRISIS
  // --------------------------------------------------------------------------
  {
    id: "EVT_HORMUZ_CHOKEPOINT_CRISIS",
    category: "MILITARY",
    urgency: "CRISIS_COUNTDOWN",
    durationDays: 5,
    countryCooldownDays: 55,
    baseDailyProb: 0.085,
    scanCandidates: (state) => {
      if (state.day < 14) return [];
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      const irn = state.nations["IRN"];
      if (
        irn &&
        irn.alive &&
        daysSinceCountryFired(state, "IRN", "EVT_HORMUZ_CHOKEPOINT_CRISIS") >= 55
      ) {
        const midEastHot =
          areHostileOrAtWar(state, "IRN", "ISR") ||
          areHostileOrAtWar(state, "IRN", "USA") ||
          state.globalEscalation >= 36 ||
          (irn.swiftSanctioned && state.day >= 20);
        if (midEastHot) {
          out.push({ nationId: "IRN", ctx: { role: "INITIATOR" } });
        }
      }

      const hormuzDisrupted =
        Boolean(state.worldFlags["hormuz_closed"]) ||
        (state.chokepoints["HORMUZ"]?.disruption ?? 0) >= 0.4 ||
        (state.chokepoints["BAB_EL_MANDEB"]?.disruption ?? 0) >= 0.55 ||
        state.spotPrices.ENG >= 104;

      for (const nation of getEvaluatedPoliticalNations(state)) {
        if (nation.id === "IRN") continue;
        if (daysSinceCountryFired(state, nation.id, "EVT_HORMUZ_CHOKEPOINT_CRISIS") < 55) continue;
        if (hormuzDisrupted || nation.resourceShortage.ENG >= 0.14) {
          out.push({ nationId: nation.id, ctx: { role: "RESPONDER" } });
        }
      }
      return out;
    },
    canFire: (state, nation, ctx) => {
      if (!nation.alive) return false;
      if (ctx["role"] === "RESPONDER") {
        return (
          Boolean(state.worldFlags["hormuz_closed"]) ||
          (state.chokepoints["HORMUZ"]?.disruption ?? 0) >= 0.35 ||
          (state.chokepoints["BAB_EL_MANDEB"]?.disruption ?? 0) >= 0.5 ||
          state.spotPrices.ENG >= 100 ||
          nation.resourceShortage.ENG >= 0.14
        );
      }
      return nation.id === "IRN";
    },
    buildHeader: (_state, nation, ctx) => {
      if (ctx["role"] === "RESPONDER") {
        return {
          title: "Tankers Burning in Hormuz",
          description: `Mines and drones threaten the Strait of Hormuz, sending oil prices spiking across ${nation.name}.`,
          counterpartyId: "IRN",
        };
      }
      return {
        title: "Strait of Hormuz Leverage",
        description:
          "Naval squadrons and coastal batteries await orders over the world's most vital oil lane.",
        counterpartyId: "USA",
      };
    },
    buildOptions: (_state, _nation, ctx) => {
      if (ctx["role"] === "RESPONDER") {
        return [
          {
            id: "OPT_PRAYING_MANTIS_CONVOY",
            label: "Authorize Naval Escort Hostilities",
            subtext: "Engage interdicting naval forces in Hormuz without Total War.",
            badges: [
              { text: "-24% Oil Price", tone: "positive" },
              { text: "-$18B · Hormuz Hostilities", tone: "negative" },
            ],
            aiWeight: (_s, actor) => (actor.id === "USA" || actor.id === "ISR" || actor.id === "GBR" ? 60 : 25),
            apply: (state, actor) => {
              actor.treasuryB -= 18;
              actor.credibility = clamp(actor.credibility + 0.1, 0.2, 1.2);
              const hormuz = state.chokepoints["HORMUZ"];
              if (hormuz) {
                hormuz.disruption = Math.max(0.15, hormuz.disruption - 0.35);
              }
              shockSpotPrice(state, "ENG", 0.76);
              if (hormuz && hormuz.disruption <= 0.35) {
                state.worldFlags["hormuz_closed"] = false;
              }
              if (state.nations["IRN"]?.alive) {
                adjustBilateral(state, actor.id, "IRN", -25, 22, "PROXY_HOSTILITY");
                state.nations["IRN"].stability = clamp(state.nations["IRN"].stability - 6, 0, 100);
              }
              adjustGlobalEscalation(state, 8);

              pushNewsWire(
                state,
                "CONFLICT",
                `GULF CONVOY ESCORT: ${actor.name} authorizes naval hostilities to clear shipping lanes in the Strait of Hormuz; oil prices retreat.`,
                actor.id,
                hormuz?.pos,
              );
            },
          },
          {
            id: "OPT_SPR_EMERGENCY_RELEASE",
            label: "Release Oil Reserves",
            subtext: "Tap strategic reserves to cool fuel prices.",
            badges: [
              { text: "-0.6% Inflation · +5% Approval", tone: "positive" },
              { text: "-25 Oil Stock", tone: "warning" },
            ],
            aiWeight: () => 50,
            apply: (state, actor) => {
              actor.stockpile.ENG = Math.max(0, actor.stockpile.ENG - 25);
              actor.resourceShortage.ENG = clamp(actor.resourceShortage.ENG * 0.5, 0, 1);
              actor.inflation = Math.max(0.005, actor.inflation - 0.006);
              actor.approval = clamp(actor.approval + 5, 0, 100);
              shockSpotPrice(state, "ENG", 0.86);

              pushNewsWire(
                state,
                "MARKET",
                `SPR DRAWDOWN: ${actor.name} releases emergency strategic petroleum reserves to cushion Hormuz energy shock.`,
                actor.id,
              );
            },
          },
          {
            id: "OPT_MUSCAT_SAFE_PASSAGE_DEAL",
            label: "Muscat Peaceful Transit Accord",
            subtext: "Sign a $14B transit settlement to lift Hormuz interdiction for 120 days.",
            badges: [
              { text: "Lifts Blockade (120d) · Peace", tone: "positive" },
              { text: "-$14B Funds", tone: "neutral" },
            ],
            aiWeight: (_s, actor) => (actor.alignX < 20 ? 50 : 20),
            apply: (state, actor) => {
              actor.politicalPower = clamp(actor.politicalPower - 15, 0, 500);
              actor.treasuryB -= 14;
              actor.stockpile.ENG = Math.min(actor.stockpileCap.ENG, actor.stockpile.ENG + 22);
              actor.resourceShortage.ENG = clamp(actor.resourceShortage.ENG * 0.4, 0, 1);
              const irn = state.nations["IRN"];
              const hormuz = state.chokepoints["HORMUZ"];
              if (irn?.alive) {
                irn.treasuryB += 12;
                if (!areAtFullWar(state, actor.id, "IRN") && state.playerNationId !== "IRN") {
                  setCountryFlag(irn, "cp_lifted_HORMUZ", true, state.day, 120);
                  syncChokepointDisruptor(hormuz, "IRN", false);
                  state.worldFlags["hormuz_closed"] = false;
                  if (areInHostilities(state, actor.id, "IRN")) {
                    const truceTick = state.tick + 120 * 8;
                    const e1 = getOrCreateEdge(actor, "IRN");
                    const e2 = getOrCreateEdge(irn, actor.id);
                    e1.stance = "NEUTRAL";
                    e2.stance = "NEUTRAL";
                    e1.conflictStartedDay = undefined;
                    e2.conflictStartedDay = undefined;
                    e1.truceUntilTick = Math.max(e1.truceUntilTick, truceTick);
                    e2.truceUntilTick = Math.max(e2.truceUntilTick, truceTick);
                  }
                  adjustBilateral(state, actor.id, "IRN", 12, -10);
                }
              }
              addWorldInfamyAndOpinionShift(state, actor.id, -8, 12, {
                scope: "PEACEFUL_DEESCALATION",
                targetId: "IRN",
              });
              adjustGlobalEscalation(state, -5);

              pushNewsWire(
                state,
                "WIRE",
                `MUSCAT TRANSIT ACCORD: ${actor.name} brokers peaceful Gulf safe-passage agreement, easing Strait of Hormuz interdiction.`,
                actor.id,
              );
            },
          },
        ];
      }

      // IRN Initiator options
      return [
        {
          id: "OPT_MINE_HORMUZ_CLOSE_STRAIT",
          label: "Interdict Hormuz Strait",
          subtext: "Order naval forces to interdict Hormuz shipping and spike oil prices.",
          badges: [
            { text: "+65% Global Oil Price", tone: "warning" },
            { text: "Naval Retaliation Risk", tone: "negative" },
          ],
          aiWeight: () => 50,
          apply: (state, irn) => {
            irn.politicalPower = clamp(irn.politicalPower + 30, 0, 500);
            irn.regimeCohesion = clamp(irn.regimeCohesion + 10, 0, 100);
            state.worldFlags["hormuz_closed"] = true;
            shockSpotPrice(state, "ENG", 1.65);

            const hormuz = state.chokepoints["HORMUZ"];
            syncChokepointDisruptor(hormuz, "IRN", true);
            const bab = state.chokepoints["BAB_EL_MANDEB"];
            syncChokepointDisruptor(bab, "IRN", true);

            for (const impId of ["DEU", "JPN", "KOR", "IND", "GBR", "FRA", "ITA"]) {
              const imp = state.nations[impId];
              if (imp && imp.alive) {
                imp.inflation = clamp(imp.inflation + 0.006, 0, 0.5);
                imp.resourceShortage.ENG = clamp(imp.resourceShortage.ENG + 0.25, 0, 1);
              }
            }

            addWorldInfamyAndOpinionShift(state, "IRN", 12, -16, {
              scope: "CHOKEPOINT_DISRUPTION",
              littorals: hormuz?.littorals,
            });
            adjustGlobalEscalation(state, 14);

            if (state.playerNationId !== "IRN" && state.nations[state.playerNationId]?.alive) {
              scheduleDelayedEvent(state, 1, "EVT_HORMUZ_CHOKEPOINT_CRISIS", state.playerNationId, {
                role: "RESPONDER",
              });
            } else if (state.nations["USA"]?.alive) {
              scheduleDelayedEvent(state, 2, "EVT_HORMUZ_CHOKEPOINT_CRISIS", "USA", { role: "RESPONDER" });
            }

            pushNewsWire(
              state,
              "CONFLICT",
              "HORMUZ INTERDICTION: Iran orders maritime interdiction across Strait of Hormuz and Bab el-Mandeb; oil & LNG surge 65%!",
              "IRN",
              hormuz?.pos ?? { lon: 56.25, lat: 26.56 },
            );
          },
        },
        {
          id: "OPT_RED_SEA_PROXY_HARASSMENT",
          label: "Harass Red Sea Shipping",
          subtext: "Disrupt Red Sea lanes while keeping Asian oil sales open.",
          badges: [
            { text: "+$14B Oil Sales", tone: "positive" },
            { text: "+25% Oil Price", tone: "warning" },
          ],
          aiWeight: () => 30,
          apply: (state, irn) => {
            irn.politicalPower = clamp(irn.politicalPower + 15, 0, 500);
            irn.treasuryB += 14;
            shockSpotPrice(state, "ENG", 1.25);
            const bab = state.chokepoints["BAB_EL_MANDEB"];
            syncChokepointDisruptor(bab, "IRN", true);
            addWorldInfamyAndOpinionShift(state, "IRN", 10, -12, {
              scope: "HOSTILITIES",
            });
            adjustGlobalEscalation(state, 8);

            pushNewsWire(
              state,
              "CONFLICT",
              "RED SEA BARRAGE: Anti-ship missiles and drones pressure Bab el-Mandeb shipping lanes; energy prices jump 25%.",
              "IRN",
              bab?.pos ?? { lon: 43.3, lat: 12.6 },
            );
          },
        },
        {
          id: "OPT_DEESCALATE_FOR_ESCROW_UNFREEZE",
          label: "Gulf Maritime Peace Accord",
          subtext: "Lift naval interdictions and de-escalate in exchange for $18B escrow release.",
          badges: [
            { text: "+$18B · 180d Peace Accord", tone: "positive" },
            { text: "Lower Tension & Infamy", tone: "positive" },
          ],
          aiWeight: () => 20,
          apply: (state, irn) => {
            irn.treasuryB += 18;
            irn.inflation = Math.max(0.01, irn.inflation - 0.006);
            irn.regimeCohesion = clamp(irn.regimeCohesion - 6, 0, 100);
            syncChokepointDisruptor(state.chokepoints["HORMUZ"], "IRN", false);
            syncChokepointDisruptor(state.chokepoints["BAB_EL_MANDEB"], "IRN", false);
            state.worldFlags["hormuz_closed"] = false;
            state.worldFlags["red_sea_crisis"] = false;

            for (const peerId of ["USA", "ISR", "GBR"]) {
              const peer = state.nations[peerId];
              if (
                peer?.alive &&
                areInHostilities(state, "IRN", peerId) &&
                !asksPlayerForPeace(state, "IRN", peerId)
              ) {
                const truceTick = state.tick + 180 * 8;
                const e1 = getOrCreateEdge(irn, peerId);
                const e2 = getOrCreateEdge(peer, "IRN");
                e1.stance = "NEUTRAL";
                e2.stance = "NEUTRAL";
                e1.conflictStartedDay = undefined;
                e2.conflictStartedDay = undefined;
                e1.truceUntilTick = Math.max(e1.truceUntilTick, truceTick);
                e2.truceUntilTick = Math.max(e2.truceUntilTick, truceTick);
              }
            }

            addWorldInfamyAndOpinionShift(state, "IRN", -8, 12, {
              scope: "PEACEFUL_DEESCALATION",
            });
            adjustGlobalEscalation(state, -6);

            pushNewsWire(
              state,
              "MARKET",
              "GULF MARITIME PEACE ACCORD: Tehran stands down naval interdiction forces and signs 180-day transit truce following $18B escrow release.",
              "IRN",
            );
          },
        },
      ];
    },
  },

  // --------------------------------------------------------------------------
  // 12. EVT_RARE_EARTH_GALLIUM_EMBARGO
  // --------------------------------------------------------------------------
  {
    id: "EVT_RARE_EARTH_GALLIUM_EMBARGO",
    category: "ECONOMY",
    urgency: "MAJOR",
    durationDays: 6,
    countryCooldownDays: 55,
    baseDailyProb: 0.08,
    scanCandidates: (state) => {
      if (state.day < 14) return [];
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      const chn = state.nations["CHN"];
      if (
        chn &&
        chn.alive &&
        daysSinceCountryFired(state, "CHN", "EVT_RARE_EARTH_GALLIUM_EMBARGO") >= 55
      ) {
        const tradeWarActive =
          Boolean(state.worldFlags["chn_trade_retaliation"]) ||
          (chn.relations["USA"]?.tariffExtra ?? 0) >= 0.2 ||
          chn.relations["USA"]?.stance === "RIVAL_TARIFFED" ||
          chn.relations["USA"]?.stance === "SANCTIONED_EMBARGOED" ||
          chn.relations["USA"]?.stance === "PROXY_HOSTILITY";
        if (tradeWarActive) {
          out.push({ nationId: "CHN", ctx: { role: "EXPORTER" } });
        }
      }

      const globalMineralSqueeze =
        Boolean(state.worldFlags["rare_earth_embargo"]) || state.spotPrices.MIN >= 86;
      for (const nation of getEvaluatedPoliticalNations(state)) {
        if (nation.id === "CHN") continue;
        if (daysSinceCountryFired(state, nation.id, "EVT_RARE_EARTH_GALLIUM_EMBARGO") < 55) {
          continue;
        }
        if (
          globalMineralSqueeze ||
          nation.resourceShortage.MIN >= 0.14 ||
          nation.resourceShortage.CHIP >= 0.18
        ) {
          out.push({ nationId: nation.id, ctx: { role: "IMPORTER" } });
        }
      }
      return out;
    },
    canFire: (state, nation, ctx) => {
      if (!nation.alive) return false;
      if (ctx["role"] === "IMPORTER") {
        return (
          Boolean(state.worldFlags["rare_earth_embargo"]) ||
          state.spotPrices.MIN >= 84 ||
          nation.resourceShortage.MIN >= 0.12 ||
          nation.resourceShortage.CHIP >= 0.16
        );
      }
      return nation.id === "CHN";
    },
    buildHeader: (_state, nation, ctx) => {
      if (ctx["role"] === "IMPORTER") {
        return {
          title: "Rare-Earth Supply Shock",
          description: `China's ban on gallium and rare-earth magnets throttles ${nation.name}'s radar and missile factories.`,
          counterpartyId: "CHN",
        };
      }
      return {
        title: "Rare-Earth Export Weapon",
        description:
          "China refines most of the world's defense minerals and awaits orders to cut rival supplies.",
        counterpartyId: "USA",
      };
    },
    buildOptions: (_state, _nation, ctx) => {
      if (ctx["role"] === "IMPORTER") {
        return [
          {
            id: "OPT_DPA_MINERAL_REFINING_BLITZ",
            label: "Fund Domestic Refining",
            subtext: "Build domestic rare-earth separation plants.",
            badges: [
              { text: "+Permanent Minerals", tone: "positive" },
              { text: "-$26B Funds", tone: "negative" },
            ],
            aiWeight: () => 50,
            apply: (state, actor) => {
              actor.treasuryB -= 26;
              actor.inflation = clamp(actor.inflation + 0.003, 0, 0.5);
              addNationModifier(state, actor, "MIN_INCOME", 14);
              actor.resourceShortage.MIN = clamp(actor.resourceShortage.MIN * 0.4, 0, 1);

              pushNewsWire(
                state,
                "MARKET",
                `CRITICAL MINERALS ACT: ${actor.name} deploys $26B emergency fund to break foreign rare-earth refining monopoly.`,
                actor.id,
              );
            },
          },
          {
            id: "OPT_MILITARY_RATIONING_PRIORITY",
            label: "Ration Civilian Metals",
            subtext: "Divert civilian mineral stocks into military factories.",
            badges: [
              { text: "+Defense Stockpiles", tone: "positive" },
              { text: "-6% Approval · -0.4% Growth", tone: "negative" },
            ],
            aiWeight: () => 30,
            apply: (state, actor) => {
              actor.stockpile.MIN = Math.min(actor.stockpileCap.MIN, actor.stockpile.MIN + 24);
              actor.stockpile.CHIP = Math.min(actor.stockpileCap.CHIP, actor.stockpile.CHIP + 10);
              actor.approval = clamp(actor.approval - 6, 0, 100);
              addNationModifier(state, actor, "GROWTH", -0.004, GROWTH_EFFECT_DAYS);

              pushNewsWire(
                state,
                "WIRE",
                `DEFENSE RATIONING: ${actor.name} prioritizes military radar and missile factories for strategic mineral allocations.`,
                actor.id,
              );
            },
          },
          {
            id: "OPT_GLOBAL_SOUTH_MINING_PACTS",
            label: "Sign Foreign Mining Deals",
            subtext: "Lock in mineral shipments from non-aligned producers.",
            badges: [
              { text: "+Mineral Imports", tone: "positive" },
              { text: "-$15B Funds", tone: "negative" },
            ],
            aiWeight: () => 20,
            apply: (state, actor) => {
              actor.politicalPower = clamp(actor.politicalPower - 20, 0, 500);
              actor.treasuryB -= 15;
              actor.stockpile.MIN = Math.min(actor.stockpileCap.MIN, actor.stockpile.MIN + 22);
              actor.resourceShortage.MIN = clamp(actor.resourceShortage.MIN * 0.5, 0, 1);
              adjustBilateral(state, actor.id, "BRA", 12, -3);
              adjustBilateral(state, actor.id, "ZAF", 12, -3);

              pushNewsWire(
                state,
                "MARKET",
                `MINERAL DIPLOMACY: ${actor.name} signs $15B Global South critical-minerals offtake pacts.`,
                actor.id,
              );
            },
          },
        ];
      }

      // CHN Exporter options
      return [
        {
          id: "OPT_TOTAL_DUAL_USE_MINERAL_BAN",
          label: "Ban All Rival Exports",
          subtext: "Cut off critical minerals to Western defense contractors.",
          badges: [
            { text: "Rivals Throttled", tone: "positive" },
            { text: "-0.3% Export Growth", tone: "negative" },
          ],
          aiWeight: () => 60,
          apply: (state, chn) => {
            chn.politicalPower = clamp(chn.politicalPower + 30, 0, 500);
            chn.stockpile.MIN = Math.min(chn.stockpileCap.MIN, chn.stockpile.MIN + 35);
            addNationModifier(state, chn, "GROWTH", -0.003, GROWTH_EFFECT_DAYS);
            shockSpotPrice(state, "MIN", 1.55);
            shockSpotPrice(state, "CHIP", 1.2);
            state.worldFlags["rare_earth_embargo"] = true;
            adjustGlobalEscalation(state, 8);

            const affected: NationId[] = ["USA", "DEU", "JPN", "KOR", "GBR", "FRA", "TWN"];
            for (const id of affected) {
              const target = state.nations[id];
              if (!target || !target.alive) continue;
              target.stockpile.MIN = Math.max(0, target.stockpile.MIN - 18);
              target.resourceShortage.MIN = clamp(target.resourceShortage.MIN + 0.32, 0, 1);
              target.inflation = clamp(target.inflation + 0.003, 0, 0.5);
            }

            if (state.playerNationId !== "CHN" && affected.includes(state.playerNationId)) {
              scheduleDelayedEvent(state, 2, "EVT_RARE_EARTH_GALLIUM_EMBARGO", state.playerNationId, {
                role: "IMPORTER",
              });
            }

            pushNewsWire(
              state,
              "MARKET",
              "RARE-EARTH EMBARGO: Beijing halts gallium, germanium, and magnet exports to Western defense & chip makers; mineral prices jump 55%!",
              "CHN",
            );
          },
        },
        {
          id: "OPT_SELECTIVE_US_MINERAL_CHOKehold",
          label: "Embargo USA Only",
          subtext: "Choke US defense plants while supplying Europe and Korea.",
          badges: [
            { text: "US Minerals Hit", tone: "positive" },
            { text: "+10 Europe Relations", tone: "positive" },
          ],
          aiWeight: () => 30,
          apply: (state, chn) => {
            chn.politicalPower = clamp(chn.politicalPower + 18, 0, 500);
            shockSpotPrice(state, "MIN", 1.22);
            state.worldFlags["rare_earth_embargo"] = true;

            const usa = state.nations["USA"];
            if (usa && usa.alive) {
              usa.stockpile.MIN = Math.max(0, usa.stockpile.MIN - 22);
              usa.resourceShortage.MIN = clamp(usa.resourceShortage.MIN + 0.3, 0, 1);
              adjustBilateral(state, "CHN", "USA", -18, 12);
              if (state.playerNationId === "USA") {
                scheduleDelayedEvent(state, 2, "EVT_RARE_EARTH_GALLIUM_EMBARGO", "USA", { role: "IMPORTER" });
              }
            }
            for (const pId of ["DEU", "FRA", "KOR"]) {
              adjustBilateral(state, "CHN", pId, 10, -4);
            }

            pushNewsWire(
              state,
              "MARKET",
              "SELECTIVE MINERAL BAN: China bans dual-use gallium and antimony exports to the US while extending quota waivers to Europe.",
              "CHN",
            );
          },
        },
        {
          id: "OPT_PRESERVE_REFINING_MONOPOLY",
          label: "Keep Exports Flowing",
          subtext: "Undercut foreign mining startups and collect export cash.",
          badges: [
            { text: "+$18B Funds", tone: "positive" },
            { text: "Keeps Monopoly", tone: "neutral" },
          ],
          aiWeight: () => 10,
          apply: (state, chn) => {
            chn.treasuryB += 18;
            shockSpotPrice(state, "MIN", 0.94);

            pushNewsWire(
              state,
              "MARKET",
              "RARE-EARTH QUOTAS EXPANDED: Beijing increases refined mineral export quotas, undercutting overseas mining competitors.",
              "CHN",
            );
          },
        },
      ];
    },
  },

  // --------------------------------------------------------------------------
  // 13. EVT_SOVEREIGN_AGI_BREAKTHROUGH
  // --------------------------------------------------------------------------
  {
    id: "EVT_SOVEREIGN_AGI_BREAKTHROUGH",
    category: "TECH",
    urgency: "MAJOR",
    durationDays: 7,
    countryCooldownDays: 120,
    baseDailyProb: 0.075,
    scanCandidates: (state) => {
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      for (const nation of getEvaluatedPoliticalNations(state)) {
        if (daysSinceCountryFired(state, nation.id, "EVT_SOVEREIGN_AGI_BREAKTHROUGH") < 120) continue;
        const unlockedT4 = nation.researchedTechs.includes("AI_CHIPS_T4");
        const frontierPush =
          state.day >= 30 &&
          (nation.researchedTechs.includes("AI_CHIPS_T2") ||
            nation.researchedTechs.includes("CYBER_T2") ||
            nation.dailyRD >= 7);
        if (unlockedT4 || frontierPush) {
          out.push({ nationId: nation.id, ctx: {} });
        }
      }
      return out;
    },
    canFire: (state, nation) =>
      nation.alive && daysSinceCountryFired(state, nation.id, "EVT_SOVEREIGN_AGI_BREAKTHROUGH") >= 120,
    buildHeader: (_state, nation) => ({
      title: "Sovereign AGI Breakthrough",
      description: `${nation.name}'s supercomputing cluster crosses the frontier AGI threshold in cyber warfare and logistics.`,
    }),
    buildOptions: () => [
      {
        id: "OPT_ALGORITHMIC_KILL_CHAIN",
        label: "Lock Inside Military",
        subtext: "Classify the model for cyber defense and instant reloads.",
        badges: [
          { text: "Units Reloaded & Cyber Max", tone: "positive" },
          { text: "Rivals Alarmed", tone: "negative" },
        ],
        aiWeight: (state, nation) => (isAtWar(state, nation) || nation.foreignDoctrine === "FORWARD_DETERRENCE" ? 50 : 35),
        apply: (state, nation) => {
          nation.cyberBandwidth = 100;
          nation.firewallImmunityUntilTick = state.tick + 120;
          nation.credibility = clamp(nation.credibility + 0.18, 0.2, 1.2);
          setCountryFlag(nation, "agi_military_monopoly", true, state.day);
          state.worldFlags["agi_breakthrough_nation"] = nation.id;

          for (const unit of Object.values(state.units)) {
            if (unit.nationId === nation.id) {
              unit.org = unit.maxOrg;
              unit.magazine = unit.magazineMax;
              unit.reloadProgress = 1;
            }
          }

          for (const peer of Object.values(state.nations)) {
            if (!peer.alive || peer.id === nation.id || !peer.isMajor) continue;
            if (Math.abs(peer.alignX - nation.alignX) > 65) {
              adjustBilateral(state, nation.id, peer.id, -20, 25);
            }
          }
          adjustGlobalEscalation(state, 15, 3);

          pushNewsWire(
            state,
            "DEFCON",
            `PROJECT PROMETHEUS: ${nation.name} classifies frontier sovereign AGI inside military C4ISR and cyber command!`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_CIVILIAN_PRODUCTIVITY_BOOM",
        label: "Unleash Industrial Boom",
        subtext: "Deploy frontier AI across factories, grids, and science.",
        badges: [
          { text: "+6% GDP · +$60B", tone: "positive" },
          { text: "-0.8% Inflation", tone: "positive" },
        ],
        aiWeight: () => 45,
        apply: (state, nation) => {
          for (const city of Object.values(state.cities)) {
            if (city.controllerId === nation.id) city.baseGdpB *= 1.06;
          }
          nation.gdpB = Math.round(nation.gdpB * 1.06 * 10) / 10;
          addNationModifier(state, nation, "GROWTH", 0.018, GROWTH_EFFECT_DAYS);
          nation.inflation = Math.max(0.005, nation.inflation - 0.008);
          nation.treasuryB += 60;
          nation.approval = clamp(nation.approval - 3, 0, 100);
          state.worldFlags["agi_breakthrough_nation"] = nation.id;

          pushNewsWire(
            state,
            "MARKET",
            `AI PRODUCTIVITY BOOM: ${nation.name} commercializes sovereign frontier AGI across industry; GDP surges 6%!`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_OPEN_WEIGHTS_GAMBIT",
        label: "Open-Source the Model",
        subtext: "Publish weights worldwide to shatter rival tech monopolies.",
        badges: [
          { text: "+0.9% Growth · +12 Relations", tone: "positive" },
          { text: "No Military Monopoly", tone: "warning" },
        ],
        aiWeight: () => 20,
        apply: (state, nation) => {
          nation.politicalPower = clamp(nation.politicalPower + 45, 0, 500);
          addNationModifier(state, nation, "GROWTH", 0.009, GROWTH_EFFECT_DAYS);
          shockSpotPrice(state, "CHIP", 1.2);
          state.worldFlags["agi_open_weights"] = true;

          for (const peer of Object.values(state.nations)) {
            if (!peer.alive || peer.id === nation.id || !peer.isMajor) continue;
            if ((nation.relations[peer.id]?.relation ?? 0) >= -10) {
              adjustBilateral(state, nation.id, peer.id, 12, -4);
              if (peer.activeResearch) {
                peer.activeResearch.progressRD += 20;
              }
            }
          }

          pushNewsWire(
            state,
            "WIRE",
            `OPEN-WEIGHTS SHOCK: ${nation.name} releases frontier AGI weights publicly, upending global tech monopolies overnight.`,
            nation.id,
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 14. EVT_BOND_VIGILANTES_DEBT_CRISIS
  // --------------------------------------------------------------------------
  {
    id: "EVT_BOND_VIGILANTES_DEBT_CRISIS",
    category: "ECONOMY",
    urgency: "CRISIS_COUNTDOWN",
    durationDays: 5,
    countryCooldownDays: 50,
    baseDailyProb: 0.08,
    scanCandidates: (state) => {
      if (state.day < 10) return [];
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      for (const nation of getEvaluatedPoliticalNations(state)) {
        if (daysSinceCountryFired(state, nation.id, "EVT_BOND_VIGILANTES_DEBT_CRISIS") < 50) continue;
        const debtRatio = nation.debtB / Math.max(1, nation.gdpB);
        const underPressure =
          (debtRatio > 0.9 && nation.inflation > 0.032) ||
          debtRatio > 1.25 ||
          nation.inflation > 0.048 ||
          nation.creditRating === "BBB" ||
          nation.creditRating === "JUNK";
        if (underPressure) {
          out.push({ nationId: nation.id, ctx: {} });
        }
      }
      return out;
    },
    canFire: (_state, nation) => {
      if (!nation.alive) return false;
      const debtRatio = nation.debtB / Math.max(1, nation.gdpB);
      return (
        (debtRatio > 0.9 && nation.inflation > 0.032) ||
        debtRatio > 1.25 ||
        nation.inflation > 0.048 ||
        nation.creditRating === "BBB" ||
        nation.creditRating === "JUNK"
      );
    },
    buildHeader: (_state, nation) => ({
      title: "Sovereign Debt Selloff",
      description: `A failed bond auction triggers spiking yields and inflation panic across ${nation.name}'s markets.`,
    }),
    buildOptions: () => [
      {
        id: "OPT_FISCAL_AUSTERITY_HIKE",
        label: "Austerity & Rate Hike",
        subtext: "Hike rates and trim spending to calm bondholders.",
        badges: [
          { text: "-1.1% Inflation · Debt Cut", tone: "positive" },
          { text: "-10 Stability · -0.9% Growth", tone: "negative" },
        ],
        aiWeight: () => 45,
        apply: (state, nation) => {
          nation.taxRate = clamp(nation.taxRate + 0.03, 0.1, 0.5);
          nation.socialSpendShare = clamp(nation.socialSpendShare - 0.03, 0.05, 0.3);
          nation.interestRate = clamp(nation.interestRate + 0.015, 0, 0.15);
          addNationModifier(state, nation, "BOND_YIELD", -0.012, GROWTH_EFFECT_DAYS);
          nation.inflation = Math.max(0.005, nation.inflation - 0.011);
          nation.debtB = Math.max(0, nation.debtB - Math.min(45, Math.round(nation.gdpB * 0.03)));
          nation.approval = clamp(nation.approval - 14, 0, 100);
          nation.stability = clamp(nation.stability - 10, 0, 100);
          addNationModifier(state, nation, "GROWTH", -0.009, GROWTH_EFFECT_DAYS);

          pushNewsWire(
            state,
            "MARKET",
            `SOVEREIGN AUSTERITY: ${nation.name} hikes rates and slashes spending to quell bond-market selloff.`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_YIELD_CURVE_MONEY_PRINTING",
        label: "Print Money",
        subtext: "Order the central bank to buy bonds directly.",
        badges: [
          { text: "+Instant Cash", tone: "positive" },
          { text: "+2.4% Inflation · Downgrade", tone: "negative" },
        ],
        aiWeight: (state, nation) => (isAtWar(state, nation) ? 55 : 25),
        apply: (state, nation) => {
          const monetized = Math.max(20, Math.min(120, Math.round(nation.gdpB * 0.04)));
          nation.treasuryB += Math.round(monetized * 0.5);
          nation.debtB = Math.max(0, nation.debtB - Math.round(monetized * 0.5));
          nation.inflation = clamp(nation.inflation + 0.024, 0, 0.5);
          nation.creditRating = downgradeCreditRating(nation.creditRating);
          addNationModifier(state, nation, "CREDIT_NOTCHES", 1, GROWTH_EFFECT_DAYS);
          nation.reserveCurrencyMod = Math.max(0.8, nation.reserveCurrencyMod - 0.15);

          pushNewsWire(
            state,
            "MARKET",
            `DEBT MONETIZATION: ${nation.name} orders central bank bond-buying; credit rating downgraded to ${nation.creditRating} as inflation jumps!`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_SLASH_DEFENSE_PROCUREMENT",
        label: "Slash Defense Budget",
        subtext: "Cancel queued units and cut military spending.",
        badges: [
          { text: "-0.9% Defense · +3% Approval", tone: "positive" },
          { text: "Build Queue Cleared", tone: "negative" },
        ],
        aiWeight: (state, nation) => (isAtWar(state, nation) ? 5 : 30),
        apply: (state, nation) => {
          nation.milSpendShare = clamp(nation.milSpendShare - 0.009, 0.01, 0.35);
          nation.productionQueue = [];
          nation.debtB = Math.max(0, nation.debtB - Math.min(35, Math.round(nation.gdpB * 0.02)));
          addNationModifier(state, nation, "BOND_YIELD", -0.008, GROWTH_EFFECT_DAYS);
          nation.approval = clamp(nation.approval + 3, 0, 100);
          nation.regimeCohesion = clamp(nation.regimeCohesion - 12, 0, 100);
          nation.credibility = clamp(nation.credibility - 0.12, 0.2, 1.2);

          pushNewsWire(
            state,
            "MARKET",
            `DEFENSE BUDGET AXED: ${nation.name} cancels military procurement queue to stabilize sovereign bond yields.`,
            nation.id,
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 15. EVT_ANTIWAR_CONSCRIPTION_PROTESTS
  // --------------------------------------------------------------------------
  {
    id: "EVT_ANTIWAR_CONSCRIPTION_PROTESTS",
    category: "DOMESTIC",
    urgency: "CRISIS_COUNTDOWN",
    durationDays: 5,
    countryCooldownDays: 45,
    baseDailyProb: 0.085,
    scanCandidates: (state) => {
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      for (const nation of getEvaluatedPoliticalNations(state)) {
        if (daysSinceCountryFired(state, nation.id, "EVT_ANTIWAR_CONSCRIPTION_PROTESTS") < 45) continue;
        if (
          isAtWar(state, nation) &&
          (nation.warExhaustion >= 22 ||
            nation.manpowerPoolK < 40 ||
            (nation.mobilizationTier >= 2 && nation.approval <= 56))
        ) {
          out.push({ nationId: nation.id, ctx: {} });
        }
      }
      return out;
    },
    canFire: (state, nation) =>
      nation.alive &&
      isAtWar(state, nation) &&
      (nation.warExhaustion >= 20 ||
        nation.manpowerPoolK < 45 ||
        (nation.mobilizationTier >= 2 && nation.approval <= 58)),
    buildHeader: (_state, nation) => ({
      title: "Mass Anti-War Protests",
      description: `Angry crowds surround parliament and draft offices across ${nation.name}, threatening wartime supply lines.`,
    }),
    buildOptions: () => [
      {
        id: "OPT_ROTATE_TROOPS_PAUSE_DRAFT",
        label: "Pause the Draft",
        subtext: "Rotate tired troops home to calm the streets.",
        badges: [
          { text: "+8 Stability · +12% Approval", tone: "positive" },
          { text: "-15% Unit Readiness", tone: "warning" },
        ],
        aiWeight: (_s, nation) => (nation.regimeType === "LIBERAL_DEMOCRACY" ? 50 : 25),
        apply: (state, nation) => {
          nation.warExhaustion = clamp(nation.warExhaustion - 18, 0, 100);
          nation.approval = clamp(nation.approval + 12, 0, 100);
          nation.stability = clamp(nation.stability + 8, 0, 100);
          nation.mobilizationTier = Math.max(0, nation.mobilizationTier - 1) as MobilizationTier;

          for (const unit of Object.values(state.units)) {
            if (unit.nationId === nation.id) {
              unit.org = Math.max(15, Math.round(unit.org * 0.85));
            }
          }

          pushNewsWire(
            state,
            "WIRE",
            `DRAFT PAUSED: ${nation.name} suspends conscription sweeps and rotates frontline units after mass anti-war protests.`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_VOLUNTEER_BONUS_SURGE",
        label: "Triple Combat Pay",
        subtext: "Fund big cash sign-on bonuses for volunteers.",
        badges: [
          { text: "+45K Troops · +6% Approval", tone: "positive" },
          { text: "-$24B Funds", tone: "negative" },
        ],
        aiWeight: () => 40,
        apply: (state, nation) => {
          const cost = Math.min(32, Math.max(8, Math.round(nation.gdpB * 0.018)));
          nation.treasuryB -= cost;
          nation.inflation = clamp(nation.inflation + 0.006, 0, 0.5);
          nation.approval = clamp(nation.approval + 6, 0, 100);
          nation.warExhaustion = clamp(nation.warExhaustion - 10, 0, 100);
          nation.manpowerPoolK += 45;

          pushNewsWire(
            state,
            "WIRE",
            `COMBAT PAY SURGE: ${nation.name} unveils $${cost}B volunteer bonus program to ease wartime conscription unrest.`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_MARTIAL_CRACKDOWN_CENSORSHIP",
        label: "Enforce Martial Crackdown",
        subtext: "Crush protests by force and seize draft quotas.",
        badges: [
          { text: "+60K Conscripts", tone: "warning" },
          { text: "-8 Stability", tone: "negative" },
        ],
        aiWeight: (_s, nation) => (nation.regimeType === "AUTOCRACY" ? 55 : 15),
        apply: (state, nation) => {
          nation.governanceDoctrine = "MARTIAL_LAW_CENSORSHIP";
          nation.manpowerPoolK += 60;
          nation.approval = clamp(nation.approval - 10, 0, 100);
          nation.stability = clamp(nation.stability - 8, 0, 100);
          nation.warExhaustion = clamp(nation.warExhaustion - 4, 0, 100);

          pushNewsWire(
            state,
            "CONFLICT",
            `MARTIAL CRACKDOWN: Security forces disperse anti-war rallies across ${nation.name} as wartime censorship tightens.`,
            nation.id,
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 16. EVT_PARTISAN_OCCUPATION_UPRISING
  // --------------------------------------------------------------------------
  {
    id: "EVT_PARTISAN_OCCUPATION_UPRISING",
    category: "MILITARY",
    urgency: "MAJOR",
    durationDays: 5,
    countryCooldownDays: 120,
    baseDailyProb: 0.085,
    scanCandidates: (state) => {
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      for (const nation of getEvaluatedPoliticalNations(state)) {
        if (daysSinceCountryFired(state, nation.id, "EVT_PARTISAN_OCCUPATION_UPRISING") < 120) continue;
        let worstOccupiedId: NationId | undefined;
        let worstScore = 0;

        for (const [occId, rec] of Object.entries(nation.occupations)) {
          if (rec.resistance >= PARTISAN_EVENT_RESISTANCE && rec.resistance > worstScore) {
            worstScore = rec.resistance;
            worstOccupiedId = occId;
          }
        }
        if (worstOccupiedId) {
          out.push({ nationId: nation.id, ctx: { occupiedId: worstOccupiedId } });
        }
      }
      return out;
    },
    canFire: (_state, nation, ctx) => {
      if (!nation.alive) return false;
      const occId = String(ctx["occupiedId"] ?? "");
      const rec: OccupationRecord | undefined = nation.occupations[occId];
      return Boolean(rec && rec.resistance >= PARTISAN_EVENT_RESISTANCE);
    },
    buildHeader: (state, _nation, ctx) => {
      const occId = String(ctx["occupiedId"] ?? "");
      const occName = state.nations[occId]?.name ?? occId;
      return {
        title: `Partisan Uprising in ${occName}`,
        description: `Resistance cells across occupied ${occName} blow rail lines and ambush rear supply convoys.`,
        ...(occId ? { counterpartyId: occId } : {}),
      };
    },
    buildOptions: () => [
      {
        id: "OPT_COIN_GARRISON_SWEEP",
        label: "Send Garrison Sweep",
        subtext: "Deploy security troops to secure rail supply lines.",
        badges: [
          { text: "-5% Resistance", tone: "positive" },
          { text: "-$14B · -25K Troops", tone: "negative" },
        ],
        aiWeight: () => 50,
        apply: (state, nation, ctx) => {
          const occId = String(ctx["occupiedId"] ?? "");
          const rec = nation.occupations[occId];
          if (rec) {
            rec.law = "MARTIAL_LAW";
            rec.highResistanceDays = 0;
          }
          adjustOccupationResistance(state, nation.id, occId, -5);
          nation.manpowerPoolK = Math.max(0, nation.manpowerPoolK - 25);
          nation.treasuryB -= 14;
          adjustGlobalEscalation(state, 4);

          pushNewsWire(
            state,
            "CONFLICT",
            `OCCUPATION CRACKDOWN: ${nation.name} launches martial counter-insurgency sweep across occupied ${state.nations[occId]?.name ?? occId}.`,
            nation.id,
            getNationFocusPos(state, occId),
          );
        },
      },
      {
        id: "OPT_LOCAL_AUTONOMY_AMNESTY",
        label: "Grant Local Autonomy",
        subtext: "Fund local repairs and ease occupation rule.",
        badges: [
          { text: "-4% Resistance", tone: "positive" },
          { text: "-$18B Funds", tone: "negative" },
        ],
        aiWeight: () => 30,
        apply: (state, nation, ctx) => {
          const occId = String(ctx["occupiedId"] ?? "");
          const rec = nation.occupations[occId];
          if (rec) {
            rec.law = "LOCAL_AUTONOMY";
            rec.highResistanceDays = 0;
          }
          adjustOccupationResistance(state, nation.id, occId, -4);
          nation.politicalPower = clamp(nation.politicalPower - 20, 0, 500);
          nation.treasuryB -= 18;

          pushNewsWire(
            state,
            "WIRE",
            `OCCUPATION REFORM: ${nation.name} grants local municipal autonomy in ${state.nations[occId]?.name ?? occId} to quell partisan unrest.`,
            nation.id,
            getNationFocusPos(state, occId),
          );
        },
      },
      {
        id: "OPT_HOLD_DEPOTS_PARTISANS_ERUPT",
        label: "Keep Troops at Front",
        subtext: "Refuse to divert troops as rebel units rise behind lines.",
        badges: [
          { text: "Saves Funds & Troops", tone: "positive" },
          { text: "Rebel Unit Spawns", tone: "negative" },
        ],
        aiWeight: () => 20,
        apply: (state, nation, ctx) => {
          const occId = String(ctx["occupiedId"] ?? "");
          const rec = nation.occupations[occId];
          if (rec) {
            rec.highResistanceDays = 0;
          }

          let spawnPos: GeoPoint | undefined;
          for (const city of Object.values(state.cities)) {
            if (city.countryId === occId && city.controllerId === nation.id) {
              city.supplyDamage = clamp(city.supplyDamage + 0.35, 0, 1);
              if (!spawnPos) spawnPos = { lon: city.pos.lon, lat: city.pos.lat };
            }
          }
          const finalPos = spawnPos ?? getNationFocusPos(state, occId) ?? { lon: 32, lat: 48 };
          if (state.nations[occId]) {
            spawnEventUnit(
              state,
              occId,
              "SPEC_OPS",
              finalPos,
              `${occId} Free Partisan Brigade`,
              true,
            );
          }

          pushNewsWire(
            state,
            "CONFLICT",
            `PARTISAN UPRISING: Armed resistance fighters sabotage supply depots and seize rear sectors in occupied ${state.nations[occId]?.name ?? occId}!`,
            occId || nation.id,
            finalPos,
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 17. EVT_PALACE_MILITARY_COUP
  // --------------------------------------------------------------------------
  {
    id: "EVT_PALACE_MILITARY_COUP",
    category: "DOMESTIC",
    urgency: "CRISIS_COUNTDOWN",
    durationDays: 3,
    countryCooldownDays: 65,
    baseDailyProb: 0.075,
    scanCandidates: (state) => {
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      for (const nation of getEvaluatedPoliticalNations(state)) {
        if (daysSinceCountryFired(state, nation.id, "EVT_PALACE_MILITARY_COUP") < 65) continue;
        if (
          nation.stability <= 44 ||
          nation.regimeCohesion <= 48 ||
          (isAtWar(state, nation) && nation.stability <= 52 && nation.approval <= 38)
        ) {
          out.push({ nationId: nation.id, ctx: {} });
        }
      }
      return out;
    },
    canFire: (state, nation) =>
      nation.alive &&
      (nation.stability <= 46 ||
        nation.regimeCohesion <= 50 ||
        (isAtWar(state, nation) && nation.stability <= 54 && nation.approval <= 40)),
    buildHeader: (_state, nation) => ({
      title: "Tanks at the Palace",
      description: `Renegade armored columns surround ministries in ${nation.name} and demand the cabinet resign.`,
    }),
    buildOptions: () => [
      {
        id: "OPT_LOYALIST_PURGE_COUNTER_COUP",
        label: "Purge the Generals",
        subtext: "Arrest coup leaders and purge the general staff.",
        badges: [
          { text: "+14 Stability", tone: "positive" },
          { text: "-30% Army Readiness", tone: "negative" },
        ],
        aiWeight: () => 45,
        apply: (state, nation) => {
          nation.politicalPower = clamp(nation.politicalPower - 35, 0, 500);
          nation.regimeCohesion = clamp(nation.regimeCohesion + 28, 0, 100);
          nation.stability = clamp(nation.stability + 14, 0, 100);

          for (const unit of Object.values(state.units)) {
            if (unit.nationId === nation.id) {
              unit.org = Math.max(12, Math.round(unit.org * 0.7));
            }
          }

          pushNewsWire(
            state,
            "CONFLICT",
            `COUP CRUSHED: Loyalist guards defeat military putsch in ${nation.name}; sweeping purge of general staff underway.`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_PATRONAGE_PACT_WITH_BRASS",
        label: "Buy Off the Brass",
        subtext: "Grant emergency defense funds to keep units intact.",
        badges: [
          { text: "+10 Stability · Units Intact", tone: "positive" },
          { text: "-$26B Funds", tone: "negative" },
        ],
        aiWeight: () => 35,
        apply: (state, nation) => {
          const payout = Math.min(34, Math.max(8, Math.round(nation.gdpB * 0.02)));
          nation.treasuryB -= payout;
          nation.milSpendShare = clamp(nation.milSpendShare + 0.012, 0.01, 0.35);
          nation.regimeCohesion = clamp(nation.regimeCohesion + 24, 0, 100);
          nation.stability = clamp(nation.stability + 10, 0, 100);
          nation.approval = clamp(nation.approval - 8, 0, 100);

          pushNewsWire(
            state,
            "WIRE",
            `PALACE STANDOFF RESOLVED: ${nation.name} grants military brass emergency budget expansion and key security portfolios.`,
            nation.id,
          );
        },
      },
      {
        id: "OPT_JUNTA_SALVATION_TAKEOVER",
        label: "Yield to Junta",
        subtext: "Hand emergency power to a military junta.",
        badges: [
          { text: "Stability Restored", tone: "positive" },
          { text: "Martial Rule", tone: "warning" },
        ],
        aiWeight: () => 20,
        apply: (state, nation) => {
          nation.regimeType = nation.regimeType === "LIBERAL_DEMOCRACY" ? "HYBRID_POPULIST" : "AUTOCRACY";
          nation.governanceDoctrine = "MARTIAL_LAW_CENSORSHIP";
          nation.stability = Math.max(nation.stability, 52);
          nation.regimeCohesion = Math.max(nation.regimeCohesion, 62);
          nation.politicalPower = 25;
          nation.credibility = clamp(nation.credibility - 0.18, 0.2, 1.2);
          nation.warExhaustion = clamp(nation.warExhaustion - 15, 0, 100);

          pushNewsWire(
            state,
            "CONFLICT",
            `MILITARY COUP IN ${nation.name.toUpperCase()}: 'Committee of National Salvation' seizes power and declares martial rule!`,
            nation.id,
          );
        },
      },
    ],
  },

  // --------------------------------------------------------------------------
  // 18. EVT_DYNAMIC_NATIONAL_ELECTION
  // --------------------------------------------------------------------------
  {
    id: "EVT_DYNAMIC_NATIONAL_ELECTION",
    category: "DOMESTIC",
    urgency: "MAJOR",
    durationDays: 5,
    baseDailyProb: 0.08,
    scanCandidates: (state) => {
      const out: Array<{ nationId: NationId; ctx: EventContext }> = [];
      const ids = Object.keys(state.nations).sort();
      for (const id of ids) {
        const nation = state.nations[id];
        if (!nation || !nation.alive) continue;
        if (nation.regimeType !== "LIBERAL_DEMOCRACY" && nation.regimeType !== "HYBRID_POPULIST") continue;

        const scheduledDue = state.day >= nation.nextElectionDay;
        const snapConfidenceDue =
          state.day >= 35 &&
          (nation.approval <= 44 || nation.warExhaustion >= 32) &&
          daysSinceCountryFired(state, id, "EVT_DYNAMIC_NATIONAL_ELECTION") >= 75;

        if (!scheduledDue && !snapConfidenceDue) continue;

        // Quietly cycle minor peaceful AI democracies so they don't flood global wire
        if (id !== state.playerNationId && !nation.isMajor && nation.gdpB < 450 && !isAtWar(state, nation)) {
          nation.nextElectionDay = state.day + (nation.regimeType === "HYBRID_POPULIST" ? 1825 : 1460);
          nation.politicalPower = clamp(nation.politicalPower + 20, 0, 500);
          continue;
        }

        // Advance nextElectionDay immediately upon scheduling/firing candidate
        out.push({ nationId: id, ctx: { snapVote: !scheduledDue } });
      }
      return out;
    },
    canFire: (state, nation, ctx) =>
      nation.alive &&
      (nation.regimeType === "LIBERAL_DEMOCRACY" || nation.regimeType === "HYBRID_POPULIST") &&
      (state.day >= nation.nextElectionDay || Boolean(ctx["snapVote"])),
    buildHeader: (state, nation) => {
      const atWar = isAtWar(state, nation);
      const highInflation = nation.inflation > 0.045;
      const highExhaustion = atWar && nation.warExhaustion >= 35;
      const highSecurityFear = state.globalEscalation >= 45 || maxThreatAgainst(nation) >= 45;

      let dominantIssue = "the economy";
      if (highExhaustion) {
        dominantIssue = "war fatigue";
      } else if (highInflation) {
        dominantIssue = "high inflation";
      } else if (highSecurityFear) {
        dominantIssue = "national security";
      }

      return {
        title: `${nation.name} National Election`,
        description: `Polls close across ${nation.name} at ${Math.round(nation.approval)}% approval as voters judge ${dominantIssue}.`,
      };
    },
    buildOptions: (_state, nation) => [
      {
        id: "OPT_INCUMBENT_CONTINUITY_MANDATE",
        label: "Re-Elect Incumbents",
        subtext: "Renew the governing coalition on a stability platform.",
        badges: [
          { text: "+8 Stability · +5% Approval", tone: "positive" },
          { text: "Steady Course", tone: "positive" },
        ],
        lockedReason: (_s, n) =>
          n.approval < 34
            ? `Incumbent approval (${Math.round(n.approval)}%) is below 34% — electorate rejects incumbent continuity`
            : undefined,
        aiWeight: (_s, n) => (n.approval >= 52 ? 60 : 30),
        apply: (s, n) => {
          n.nextElectionDay = s.day + (n.regimeType === "HYBRID_POPULIST" ? 1825 : 1460);
          n.politicalPower = clamp(n.politicalPower + 45, 0, 500);
          n.stability = clamp(n.stability + 8, 0, 100);
          n.approval = clamp(n.approval + 5, 0, 100);
          n.credibility = clamp(n.credibility + 0.08, 0.2, 1.2);
          n.doctrineCooldownUntilDay = 0;

          pushNewsWire(
            s,
            "WIRE",
            `ELECTION MANDATE: Voters in ${n.name} re-elect incumbent leadership on stability and continuity platform.`,
            n.id,
          );
        },
      },
      {
        id: "OPT_POPULIST_SOVEREIGNTY_WAVE",
        label: "Populist Wave Wins",
        subtext: "Cut taxes, raise tariffs, and put sovereignty first.",
        badges: [
          { text: "-2% Taxes · +Approval", tone: "positive" },
          { text: "25% Tariffs", tone: "warning" },
        ],
        aiWeight: (_s, n) => (n.inflation > 0.045 || n.warExhaustion >= 40 ? 55 : 25),
        apply: (s, n) => {
          n.nextElectionDay = s.day + (n.regimeType === "HYBRID_POPULIST" ? 1825 : 1460);
          n.foreignDoctrine = "SOVEREIGN_REALISM";
          n.economicDoctrine = "ECONOMIC_NATIONALISM";
          n.governanceDoctrine = "POPULIST_MOBILIZATION";
          n.approval = Math.max(clamp(n.approval + 8, 0, 100), 58);
          n.warExhaustion = clamp(n.warExhaustion - 12, 0, 100);
          n.taxRate = clamp(n.taxRate - 0.02, 0.1, 0.5);
          if (n.baseTariff < 0.25) n.baseTariff = 0.25;
          n.alignY = clamp(n.alignY - 15, -100, 100);
          n.politicalPower = clamp(n.politicalPower + 30, 0, 500);
          n.doctrineCooldownUntilDay = 0;

          pushNewsWire(
            s,
            "WIRE",
            `POPULIST UPSET IN ${n.name.toUpperCase()}: Nationalist opposition sweeps election, pledging tariff walls and sovereignty first.`,
            n.id,
          );
        },
      },
      {
        id: "OPT_SECURITY_TECHNOCRAT_UNITY",
        label: "Security Hawks Win",
        subtext: "Boost defense spending and tame inflation.",
        badges: [
          { text: "+6 Stability · -0.4% Inflation", tone: "positive" },
          { text: "+0.5% Defense", tone: "warning" },
        ],
        aiWeight: (s) => (s.globalEscalation >= 45 || nation.approval < 45 ? 45 : 25),
        apply: (s, n) => {
          n.nextElectionDay = s.day + (n.regimeType === "HYBRID_POPULIST" ? 1825 : 1460);
          n.foreignDoctrine = "FORWARD_DETERRENCE";
          n.economicDoctrine = "STATE_INDUSTRIAL_POLICY";
          n.governanceDoctrine = "OPEN_PLURALISM";
          n.approval = Math.max(clamp(n.approval + 6, 0, 100), 55);
          n.stability = clamp(n.stability + 6, 0, 100);
          n.regimeCohesion = clamp(n.regimeCohesion + 10, 0, 100);
          n.milSpendShare = clamp(n.milSpendShare + 0.005, 0.01, 0.35);
          n.inflation = Math.max(0.005, n.inflation - 0.004);
          n.politicalPower = clamp(n.politicalPower + 35, 0, 500);
          n.doctrineCooldownUntilDay = 0;

          pushNewsWire(
            s,
            "WIRE",
            `SECURITY COALITION WINS: ${n.name} elects hawkish defense-industrial unity cabinet amid global tensions.`,
            n.id,
          );
        },
      },
    ],
  },
];

const TEMPLATE_BY_ID: Readonly<Record<string, EventTemplate>> = Object.fromEntries(
  EVENT_TEMPLATES.map((t) => [t.id, t]),
);

// ============================================================================
// 5. EVENT DISPATCH, PACING GOVERNOR & AI RESOLUTION
// ============================================================================

function buildActivePopupForPlayer(
  state: GameState,
  template: EventTemplate,
  nation: NationState,
  ctx: EventContext,
): ActivePopupEvent {
  const header = template.buildHeader(state, nation, ctx);
  const specs = template.buildOptions(state, nation, ctx);

  const previews: EventOptionPreview[] = specs.map((spec) => {
    const reason = spec.lockedReason ? spec.lockedReason(state, nation, ctx) : undefined;
    return {
      id: spec.id,
      label: spec.label,
      subtext: spec.subtext,
      badges: spec.badges.map((b) => ({ text: b.text, tone: b.tone })),
      ...(reason ? { lockedReason: reason } : {}),
    };
  });

  const firstUnlocked = previews.find((p) => !p.lockedReason) ?? previews[0];
  const baseUid = `evt_${state.day}_${state.tick}_${template.id}_${nation.id}`;
  let uid = baseUid;
  let suffix = 1;
  while (state.activeEvents.some((e) => e.uid === uid)) {
    uid = `${baseUid}_${suffix++}`;
  }

  return {
    uid,
    eventId: template.id,
    targetNationId: nation.id,
    ...(header.counterpartyId ? { counterpartyId: header.counterpartyId } : {}),
    title: header.title,
    description: header.description,
    category: template.category,
    urgency: template.urgency,
    createdDay: state.day,
    expiresDay: state.day + template.durationDays,
    defaultOptionId: template.ignoredOptionId ?? firstUnlocked?.id ?? "",
    options: previews,
    ...(Object.keys(ctx).length > 0 ? { context: { ...ctx } } : {}),
  };
}

function resolveTemplateWithWeightsForAI(
  state: GameState,
  template: EventTemplate,
  nation: NationState,
  ctx: EventContext,
  overrideWeights?: readonly number[],
): string {
  const specs = template.buildOptions(state, nation, ctx);
  const unlocked = specs.filter((s) => !(s.lockedReason && s.lockedReason(state, nation, ctx)));
  const pool = unlocked.length > 0 ? unlocked : specs;

  const weights = pool.map((spec, idx) => {
    if (overrideWeights && overrideWeights[idx] !== undefined) {
      return Math.max(0.001, overrideWeights[idx]);
    }
    return Math.max(0.001, spec.aiWeight(state, nation, ctx));
  });

  const total = weights.reduce((acc, w) => acc + w, 0);
  let pick = nextRandom(state.rngState) * total;
  let chosen = pool[pool.length - 1];
  for (let i = 0; i < pool.length; i++) {
    pick -= weights[i];
    if (pick <= 0) {
      chosen = pool[i];
      break;
    }
  }

  const gKey = template.globalOnceKey ? template.globalOnceKey(nation, ctx) : undefined;
  if (gKey) markGlobalFired(state, gKey);
  markCountryFired(state, nation.id, template.id);

  chosen.apply(state, nation, ctx);
  return chosen.id;
}

/**
 * Fires an event template for `nation`.
 * Returns `true` if queued/resolved, or `false` if deferred by the human 2-popup pacing governor.
 */
function fireEventForNation(
  state: GameState,
  template: EventTemplate,
  nation: NationState,
  ctx: EventContext,
  bypassPacingGovernor = false,
): boolean {
  if (!nation.alive) return true;
  if (!template.canFire(state, nation, ctx)) return true;

  const gKey = template.globalOnceKey ? template.globalOnceKey(nation, ctx) : undefined;
  if (gKey && state.firedOnceGlobal.includes(gKey)) return true;

  if (
    template.countryCooldownDays !== undefined &&
    daysSinceCountryFired(state, nation.id, template.id) < template.countryCooldownDays
  ) {
    return true;
  }

  if (nation.id === state.playerNationId) {
    // Never duplicate an already-open popup of the same eventId
    if (state.activeEvents.some((e) => e.eventId === template.id && e.targetNationId === nation.id)) {
      return true;
    }

    // Pacing governor:
    // 1) Max 2 active popups at once unless CRISIS_COUNTDOWN (or opening event)
    // 2) Clean minimum 12-day spacing between routine/major live popups so events feel brisk without spamming
    if (!bypassPacingGovernor) {
      if (template.urgency !== "CRISIS_COUNTDOWN" && state.activeEvents.length >= 2) {
        return false;
      }
      const lastPopupDay =
        typeof state.worldFlags["last_player_routine_popup_day"] === "number"
          ? (state.worldFlags["last_player_routine_popup_day"] as number)
          : -999;
      if (template.urgency !== "CRISIS_COUNTDOWN" && state.day - lastPopupDay < 12) {
        return false;
      }
      if (
        template.urgency === "CRISIS_COUNTDOWN" &&
        state.activeEvents.length >= 1 &&
        state.day - lastPopupDay < 6
      ) {
        return false;
      }
    }

    if (gKey) markGlobalFired(state, gKey);
    markCountryFired(state, nation.id, template.id);
    if (!bypassPacingGovernor && state.day > 0) {
      state.worldFlags["last_player_routine_popup_day"] = state.day;
    }

    // For elections, advance nextElectionDay immediately upon queueing so it doesn't re-queue while open
    if (template.id === "EVT_DYNAMIC_NATIONAL_ELECTION") {
      nation.nextElectionDay = state.day + (nation.regimeType === "HYBRID_POPULIST" ? 1825 : 1460);
    }

    const popup = buildActivePopupForPlayer(state, template, nation, ctx);
    state.activeEvents.push(popup);
    return true;
  }

  resolveTemplateWithWeightsForAI(state, template, nation, ctx);
  return true;
}

/** The nation that answering `popup` with `optionId` would declare full war on, or null. */
export function findWarTargetOfOption(
  state: GameState,
  popup: ActivePopupEvent,
  optionId: string,
): NationId | null {
  const nation = state.nations[popup.targetNationId];
  if (!nation) return null;
  if (popup.eventId === "DIPLO_ULTIMATUM_DEFIED") {
    return optionId === "LAUNCH_INVASION"
      ? String(popup.context?.["targetId"] ?? popup.counterpartyId ?? "")
      : null;
  }
  const options = TEMPLATE_BY_ID[popup.eventId]?.buildOptions(state, nation, { ...popup.context });
  return options?.find((option) => option.id === optionId)?.startsWarWith?.(state, nation) ?? null;
}

function applyPopupOptionResolution(state: GameState, popup: ActivePopupEvent, optionId: string): boolean {
  const nation = state.nations[popup.targetNationId];
  if (!nation || !nation.alive) return true;

  if (answerSurrenderToAlly(state, popup, optionId)) return true;

  if (popup.eventId === "DIPLO_PROPOSAL_CEASEFIRE") {
    const senderId = String(popup.counterpartyId ?? popup.context?.["senderId"] ?? "");
    const sender = state.nations[senderId];
    const rawTerms = String(popup.context?.["terms"] ?? "RESTORE_BORDERS");
    const terms: CeasefireTerms = rawTerms === "RETAIN_GAINS" ? "RETAIN_GAINS" : "RESTORE_BORDERS";

    if (optionId === "ACCEPT_CEASEFIRE") {
      if (sender && sender.alive && areHostileOrAtWar(state, nation.id, senderId)) {
        applyAcceptedCeasefire(state, senderId, nation.id, terms);
      }
    } else {
      if (sender) {
        setCountryFlag(sender, `ceasefire_offered_${nation.id}`, true, state.day, 75);
      }
      state.worldFlags.last_ai_ceasefire_offer_day = state.day;
      pushNewsWire(
        state,
        "CONFLICT",
        `[DIPLOMACY] ${nation.name} rejects ceasefire proposal from ${sender?.name ?? senderId} — hostilities continue!`,
        nation.id,
      );
    }
    return true;
  }

  if (popup.eventId === "CEASEFIRE_REJECTED_RESPONSE") {
    const targetId = String(popup.counterpartyId ?? popup.context?.["targetId"] ?? "");
    const target = state.nations[targetId];
    if (optionId === "OFFER_RESTORE_BORDERS" && target && target.alive) {
      const check = evaluateCeasefireAcceptance(state, nation.id, targetId, "RESTORE_BORDERS");
      if (check.accept) {
        applyAcceptedCeasefire(state, nation.id, targetId, "RESTORE_BORDERS");
      } else {
        setCountryFlag(nation, `cf_rej_${targetId}_RESTORE_BORDERS`, true, state.day, 12);
        pushNewsWire(
          state,
          "CONFLICT",
          `[DIPLOMACY] ${target.name} ALSO REJECTS restoring original borders (${check.reason}).`,
          targetId,
        );
      }
    }
    return true;
  }

  if (popup.eventId === "DIPLO_PROPOSAL_ALLY") {
    const senderId = String(popup.counterpartyId ?? popup.context?.["senderId"] ?? "");
    const sender = state.nations[senderId];
    if (optionId === "ACCEPT_ALLY") {
      if (sender && sender.alive && !areHostileOrAtWar(state, nation.id, senderId)) {
        const e1 = getOrCreateEdge(nation, senderId);
        const e2 = getOrCreateEdge(sender, nation.id);
        e1.stance = "ALLY";
        e2.stance = "ALLY";
        e1.alliedSinceDay = state.day;
        e2.alliedSinceDay = state.day;
        e1.guarantee = true;
        e2.guarantee = true;
        e1.tariffExtra = 0;
        e2.tariffExtra = 0;
        e1.fundingOpposition = false;
        e2.fundingOpposition = false;
        e1.fundingSeparatists = false;
        e2.fundingSeparatists = false;
        e1.relation = clamp(e1.relation + 25, -100, 100);
        e2.relation = clamp(e2.relation + 25, -100, 100);
        delete nation.flags[`left_ally_${senderId}`];
        delete sender.flags[`left_ally_${nation.id}`];
        pushNewsWire(
          state,
          "WIRE",
          `[DIPLOMACY] ${nation.name} and ${sender.name} ratify mutual defense alliance.`,
          nation.id,
        );
      }
    } else {
      setCountryFlag(nation, `left_ally_${senderId}`, true, state.day, 90);
      if (sender && sender.alive) {
        adjustBilateral(state, nation.id, senderId, -4, 0);
      }
      pushNewsWire(
        state,
        "WIRE",
        `[DIPLOMACY] ${nation.name} declines mutual defense alliance proposal from ${sender?.name ?? senderId}.`,
        nation.id,
      );
    }
    return true;
  }

  if (popup.eventId === "DIPLO_PROPOSAL_PACT") {
    const senderId = String(popup.counterpartyId ?? popup.context?.["senderId"] ?? "");
    const sender = state.nations[senderId];
    if (optionId === "ACCEPT_PACT") {
      if (sender && sender.alive && !areHostileOrAtWar(state, nation.id, senderId)) {
        const e1 = getOrCreateEdge(nation, senderId);
        const e2 = getOrCreateEdge(sender, nation.id);
        const deal = signTradeDeal(state, nation.id, senderId, readOfferedTerms(popup));
        if (!deal) return true;
        e1.tariffExtra = 0;
        e2.tariffExtra = 0;
        e1.relation = clamp(e1.relation + 14, -100, 100);
        e2.relation = clamp(e2.relation + 14, -100, 100);
        if (e1.stance === "NEUTRAL" && e1.relation >= 22) e1.stance = "STRATEGIC_PARTNER";
        if (e2.stance === "NEUTRAL" && e2.relation >= 22) e2.stance = "STRATEGIC_PARTNER";
        pushNewsWire(
          state,
          "MARKET",
          `[DIPLOMACY] ${nation.name} signs a trade deal with ${sender.name}: ${describeTradeDeal(deal)}.`,
          nation.id,
        );
      }
    } else {
      if (sender) holdTradeOffers(state, sender, DECLINED_TRADE_OFFER_GAP_DAYS);
      pushNewsWire(
        state,
        "WIRE",
        `[DIPLOMACY] ${nation.name} declines a trade offer from ${sender?.name ?? senderId}.`,
        nation.id,
      );
    }
    return true;
  }

  if (popup.eventId === "CHOKEPOINT_DISRUPTION_RESPONSE") {
    const cpId = String(popup.context?.["chokepointId"] ?? "");
    const disruptorId = String(popup.counterpartyId ?? popup.context?.["disruptorId"] ?? "");
    const cp = state.chokepoints[cpId];
    const disruptor = state.nations[disruptorId];

    if (optionId === "AUTHORIZE_NAVAL_HOSTILITIES") {
      nation.credibility = clamp(nation.credibility + 0.08, 0.2, 1.2);
      if (disruptor && disruptor.alive && !areAtFullWar(state, nation.id, disruptorId)) {
        const e1 = getOrCreateEdge(nation, disruptorId);
        const e2 = getOrCreateEdge(disruptor, nation.id);
        const hasTruce =
          (e1.truceUntilTick ?? 0) > state.tick || (e2.truceUntilTick ?? 0) > state.tick;
        if (!hasTruce) {
          e1.stance = "PROXY_HOSTILITY";
          e2.stance = "PROXY_HOSTILITY";
          e1.conflictStartedDay ??= state.day;
          e2.conflictStartedDay ??= state.day;
          e1.guarantee = false;
          e2.guarantee = false;
          breakTradeDeal(state, nation.id, disruptorId);
        }
        e1.relation = clamp(e1.relation - 22, -100, 100);
        e2.relation = clamp(e2.relation - 22, -100, 100);
      }
      adjustGlobalEscalation(state, 4);
      pushNewsWire(
        state,
        "CONFLICT",
        `${nation.name} authorizes naval hostilities against ${disruptor?.name ?? disruptorId} to protect shipping in ${cp?.name ?? cpId}!`,
        nation.id,
        cp?.pos,
      );
    } else if (optionId === "IMPOSE_SANCTIONS") {
      if (disruptor && disruptor.alive) {
        const e1 = getOrCreateEdge(nation, disruptorId);
        const e2 = getOrCreateEdge(disruptor, nation.id);
        if (!areHostileOrAtWar(state, nation.id, disruptorId)) {
          e1.stance = "SANCTIONED_EMBARGOED";
          e2.stance = "SANCTIONED_EMBARGOED";
        }
        e1.tariffExtra = 1;
        breakTradeDeal(state, nation.id, disruptorId);
        e1.guarantee = false;
        e2.guarantee = false;
        e1.relation = clamp(e1.relation - 20, -100, 100);
        e2.relation = clamp(e2.relation - 20, -100, 100);
        if (["USA", "DEU", "FRA", "GBR"].includes(nation.id)) {
          disruptor.swiftSanctioned = true;
        }
      }
      pushNewsWire(
        state,
        "MARKET",
        `${nation.name} imposes punitive trade sanctions on ${disruptor?.name ?? disruptorId} over ${cp?.name ?? cpId} interdiction.`,
        nation.id,
        cp?.pos,
      );
    } else if (optionId === "TRANSIT_ACCORD") {
      const settlementB = 12;
      if (nation.treasuryB >= settlementB) {
        nation.treasuryB = Math.round((nation.treasuryB - settlementB) * 100) / 100;
      } else {
        const rem = settlementB - Math.max(0, nation.treasuryB);
        nation.treasuryB = 0;
        nation.debtB = Math.round((nation.debtB + rem) * 100) / 100;
      }
      addWorldInfamyAndOpinionShift(state, nation.id, -8, 12, {
        scope: "PEACEFUL_DEESCALATION",
        targetId: disruptorId,
      });

      if (disruptor && disruptor.alive) {
        disruptor.treasuryB = Math.round((disruptor.treasuryB + settlementB) * 100) / 100;
        if (!areAtFullWar(state, nation.id, disruptorId) && disruptorId !== state.playerNationId) {
          setCountryFlag(disruptor, `cp_lifted_${cpId}`, true, state.day, 120);
          syncChokepointDisruptor(cp, disruptorId, false);
          if (cp && (cp.disruptors?.length ?? 0) === 0) {
            cp.disruption = Math.round(cp.disruption * 0.25 * 1000) / 1000;
            if (cp.id === "HORMUZ") state.worldFlags.hormuz_closed = false;
            if (cp.id === "TAIWAN_STRAIT") state.worldFlags.taiwan_quarantine = false;
            if (cp.id === "BAB_EL_MANDEB") state.worldFlags.red_sea_crisis = false;
          }
          if (areInHostilities(state, nation.id, disruptorId)) {
            const truceTick = state.tick + 120 * 8;
            const e1 = getOrCreateEdge(nation, disruptorId);
            const e2 = getOrCreateEdge(disruptor, nation.id);
            e1.stance = "NEUTRAL";
            e2.stance = "NEUTRAL";
            e1.conflictStartedDay = undefined;
            e2.conflictStartedDay = undefined;
            e1.truceUntilTick = Math.max(e1.truceUntilTick, truceTick);
            e2.truceUntilTick = Math.max(e2.truceUntilTick, truceTick);
          }
          adjustBilateral(state, nation.id, disruptorId, 12, -10);
          adjustGlobalEscalation(state, -4);
          pushNewsWire(
            state,
            "MARKET",
            `MARITIME TRANSIT ACCORD: ${nation.name} and ${disruptor.name} reach $12B settlement; ${disruptor.name} lifts interdiction of ${cp?.name ?? cpId} for 120 days.`,
            nation.id,
            cp?.pos,
          );
        } else {
          pushNewsWire(
            state,
            "WIRE",
            `${nation.name} offers $12B transit settlement over ${cp?.name ?? cpId}, but wartime blockade persists.`,
            nation.id,
            cp?.pos,
          );
        }
      }
    }
    return true;
  }

  if (popup.eventId === "DEFCON_PEER_ESCALATION") {
    const rawLv = Number(popup.context?.["level"] ?? 2);
    const targetLevel = clamp(Math.round(rawLv), 1, 5) as 1 | 2 | 3 | 4 | 5;
    if (optionId === "MATCH_DEFCON") {
      if (
        hasNuclearArsenal(nation) &&
        (checkNationDefconEligibility(state, nation.id, targetLevel).ok || state.defcon <= targetLevel)
      ) {
        nation.defcon = targetLevel;
        if (targetLevel > 1) {
          nation.nuclearAuthorized = false;
        }
        state.defcon = computeWorldDefcon(state);
        pushNewsWire(
          state,
          "DEFCON",
          `${nation.name} sets nuclear readiness to DEFCON ${targetLevel}.`,
          nation.id,
        );
      }
    } else {
      state.defcon = computeWorldDefcon(state);
      pushNewsWire(
        state,
        "WIRE",
        `${nation.name} maintains DEFCON ${getNationDefcon(nation)} readiness posture.`,
        nation.id,
      );
    }
    return true;
  }

  // Handle direct reactive diplomatic crisis popups (Ultimatum Defied / Coercive Ultimatum)
  if (popup.eventId === "DIPLO_ULTIMATUM_DEFIED") {
    const targetId = String(popup.context?.["targetId"] ?? popup.counterpartyId ?? "");
    const target = state.nations[targetId];
    if (optionId === "LAUNCH_INVASION") {
      nation.credibility = clamp(nation.credibility + 0.06, 0.2, 1.2);
      if (target && target.alive && !areAtWar(state, nation.id, target.id)) {
        declareWarWithCallToArms(state, nation, target);
      }
    } else {
      nation.approval = clamp(nation.approval - 8, 0, 100);
      nation.credibility = clamp(nation.credibility - 0.12, 0.2, 1.2);
      // Backing down ends the standoff the ultimatum started, not a conflict that came before it
      if (!popup.context?.["wasAlreadyHostile"] && areInHostilities(state, nation.id, targetId)) {
        standDownHostilities(state, nation.id, targetId);
      }
      addWorldInfamyAndOpinionShift(state, nation.id, -8, 12, {
        scope: "PEACEFUL_DEESCALATION",
        targetId,
      });
      adjustGlobalEscalation(state, -2);
      pushNewsWire(
        state,
        "WIRE",
        `${nation.name} stands down military forces after ${target?.name ?? targetId} defies ultimatum.`,
        nation.id,
      );
    }
    return true;
  }

  if (popup.eventId === "DIPLO_ULTIMATUM") {
    const aggressorId = String(popup.context?.["aggressorId"] ?? popup.counterpartyId ?? "");
    const aggressor = state.nations[aggressorId];
    if (optionId === "CONCEDE") {
      const paymentB = Math.min(25, Math.max(10, Math.round(nation.gdpB * 0.025)));
      if (nation.treasuryB >= paymentB) {
        nation.treasuryB -= paymentB;
      } else {
        const rem = paymentB - Math.max(0, nation.treasuryB);
        nation.treasuryB = 0;
        nation.debtB += rem;
      }
      nation.stability = clamp(nation.stability - 10, 5, 100);
      if (aggressor && aggressor.alive) {
        aggressor.treasuryB += paymentB;
        const truceTick = state.tick + 180 * 8;
        const eNat = getOrCreateEdge(nation, aggressorId);
        const eAgg = getOrCreateEdge(aggressor, nation.id);
        if (!areAtFullWar(state, nation.id, aggressorId)) {
          eNat.stance = "NEUTRAL";
          eAgg.stance = "NEUTRAL";
          eNat.conflictStartedDay = undefined;
          eAgg.conflictStartedDay = undefined;
        }
        eNat.truceUntilTick = truceTick;
        eAgg.truceUntilTick = truceTick;
      }
      pushNewsWire(
        state,
        "MARKET",
        `${nation.name} grants economic concessions to ${aggressor?.name ?? aggressorId} to defuse invasion crisis.`,
        nation.id,
      );
    } else {
      nation.credibility = clamp(nation.credibility + 0.08, 0.2, 1.2);
      nation.approval = clamp(nation.approval + 4, 0, 100);
      adjustGlobalEscalation(state, 6);
      pushNewsWire(
        state,
        "CONFLICT",
        `${nation.name} rejects coercive ultimatum from ${aggressor?.name ?? aggressorId} and places forces on high alert!`,
        nation.id,
      );
    }
    return true;
  }

  const template = TEMPLATE_BY_ID[popup.eventId];
  if (!template) return true;

  const ctx: EventContext = popup.context ? { ...popup.context } : {};
  const specs = template.buildOptions(state, nation, ctx);

  const chosenSpec = specs.find((s) => s.id === optionId);
  const preview = popup.options.find((o) => o.id === optionId);
  if (!chosenSpec || preview?.lockedReason) {
    return false;
  }

  chosenSpec.apply(state, nation, ctx);
  return true;
}

// ============================================================================
// 6. OPENING NOV 6, 2024 SHOCKWAVE & WORLD WIRE SEEDING
// ============================================================================

export function triggerOpeningEvents(state: GameState): void {
  if (state.worldFlags["opening_events_seeded"]) return;
  state.worldFlags["opening_events_seeded"] = true;

  // Seed 3 atmospheric Nov 6, 2024 opening World Wire dispatches (prepended so US projection sits at top)
  pushNewsWire(
    state,
    "DEFCON",
    "INDO-PACIFIC & RED SEA WATCH: PLA Eastern Theater naval patrols shadow Taiwan Strait as Houthi anti-ship drones probe Bab el-Mandeb.",
    "CHN",
    { lon: 120.2, lat: 24.2 },
  );
  pushNewsWire(
    state,
    "CONFLICT",
    "EASTERN FRONT ATTRITION: Fierce drone-artillery duels rage across Pokrovsk and Kursk sectors as winter mud season descends.",
    "UKR",
    { lon: 36.8, lat: 48.3 },
  );
  pushNewsWire(
    state,
    "WIRE",
    "DECISION 2024 // WASHINGTON: Networks project Donald Trump wins the US presidency, heralding a historic global strategic realignment.",
    "USA",
    { lon: -77.01, lat: 38.9 },
  );

  const usa = state.nations["USA"];
  const trumpShockTemplate = TEMPLATE_BY_ID["EVT_2024_TRUMP_SHOCKWAVE"];
  const reactiveWorldTemplate = TEMPLATE_BY_ID["EVT_REACTIVE_WORLD_TRUMP_VICTORY"];
  if (!usa || !usa.alive || !trumpShockTemplate) return;

  if (state.playerNationId === "USA") {
    fireEventForNation(state, trumpShockTemplate, usa, {}, true);
  } else {
    // Deterministic opening USA agenda roll: 55% America First Blitz, 25% Pacific Hawk Pivot, 20% Transactional Energy Deal
    resolveTemplateWithWeightsForAI(state, trumpShockTemplate, usa, {}, [55, 25, 20]);

    // Immediately queue Event #2 ("The Washington Shockwave Hits Our Capital") for the player's capital!
    const playerNation = state.nations[state.playerNationId];
    if (playerNation && playerNation.alive && reactiveWorldTemplate) {
      fireEventForNation(state, reactiveWorldTemplate, playerNation, {}, true);
    }
  }
}

// ============================================================================
// 7. DAILY DOMESTIC POLITICS, DELAYED EVENTS & DYNAMIC EVENT SCANNER
// ============================================================================

interface HomelandCityStats {
  total: number;
  occupied: number;
  damaged: number;
  capitalOccupied: boolean;
}

export function stepEventsAndPoliticsDaily(state: GameState): void {
  // Precompute homeland city stats in a single O(|cities|) pass
  const cityStatsByCountry: Record<NationId, HomelandCityStats> = {};
  for (const city of Object.values(state.cities)) {
    let stats = cityStatsByCountry[city.countryId];
    if (!stats) {
      stats = { total: 0, occupied: 0, damaged: 0, capitalOccupied: false };
      cityStatsByCountry[city.countryId] = stats;
    }
    stats.total++;
    if (city.controllerId !== city.countryId) {
      stats.occupied++;
      if (city.isCapital) stats.capitalOccupied = true;
    }
    if (city.supplyDamage > 0.25 || city.nuclearFalloutTicks > 0) {
      stats.damaged++;
    }
  }

  // --------------------------------------------------------------------------
  // A. Domestic Political Capital & Regime Loop
  // --------------------------------------------------------------------------
  const sortedNationIds = Object.keys(state.nations).sort();
  for (const id of sortedNationIds) {
    const nation = state.nations[id];
    if (!nation || !nation.alive) continue;

    // 1. Expire time-bounded country flags
    for (const [flagKey, flagVal] of Object.entries(nation.flags)) {
      if (flagVal.expiresOnDay !== undefined && state.day >= flagVal.expiresOnDay) {
        delete nation.flags[flagKey];
      }
    }

    // 2. Daily Political Power generation
    const ppGain =
      1.2 * (0.4 + nation.approval / 100) * (0.5 + nation.stability / 100) + (nation.isMajor ? 0.5 : 0);
    nation.politicalPower = clamp(nation.politicalPower + ppGain, 0, 500);

    const cStats = cityStatsByCountry[id] ?? {
      total: 1,
      occupied: 0,
      damaged: 0,
      capitalOccupied: false,
    };
    const occupiedRatio = cStats.occupied / Math.max(1, cStats.total);
    const damagedRatio = cStats.damaged / Math.max(1, cStats.total);
    const atWar = isAtWar(state, nation);

    // 3. War Exhaustion drift (-0.35/day at peace; +0.18/day base at war, accelerated by homeland occupation)
    if (!atWar) {
      nation.warExhaustion = clamp(nation.warExhaustion - 0.35, 0, 100);
    } else {
      let warRise =
        0.18 +
        occupiedRatio * 0.28 +
        (cStats.capitalOccupied ? 0.25 : 0) +
        damagedRatio * 0.1 +
        nation.mobilizationTier * 0.035;
      if (nation.governanceDoctrine === "MARTIAL_LAW_CENSORSHIP") {
        warRise *= 0.86;
      } else if (nation.governanceDoctrine === "POPULIST_MOBILIZATION") {
        warRise *= 0.92;
      }
      nation.warExhaustion = clamp(nation.warExhaustion + warRise, 0, 100);
    }

    // 4. Regime Cohesion drift (sensitive to milSpendShare, stability, war losses & fiscal health)
    let cohesionDrift = (64 - nation.regimeCohesion) * 0.014;
    if (nation.milSpendShare >= 0.035) {
      cohesionDrift += 0.08;
    } else if (nation.milSpendShare < 0.018) {
      cohesionDrift -= 0.14;
    }

    if (nation.stability >= 55) {
      cohesionDrift += (nation.stability - 55) * 0.005;
    } else if (nation.stability < 40) {
      cohesionDrift -= (40 - nation.stability) * 0.015;
    }

    if (atWar) {
      cohesionDrift -= occupiedRatio * 0.25 + (cStats.capitalOccupied ? 0.25 : 0);
      if (nation.warExhaustion > 55) cohesionDrift -= 0.07;
    }
    if (nation.creditRating === "JUNK" || nation.dsi > 0.25) {
      cohesionDrift -= 0.09;
    }
    if (nation.governanceDoctrine === "TECHNOCRATIC_EMERGENCY") {
      cohesionDrift += 0.05;
    }
    nation.regimeCohesion = clamp(nation.regimeCohesion + cohesionDrift, 0, 100);

    // 5. Approval drift (rewarded by GDP growth & stability; hurt by inflation > 0.045, warExhaustion & shortages)
    let approvalDrift = (52 - nation.approval) * 0.012;
    approvalDrift += clamp(nation.gdpGrowthAnnual, -0.08, 0.08) * 2.2;
    approvalDrift += (nation.stability - 50) * 0.0035;
    approvalDrift += (nation.socialSpendShare - 0.16) * 0.42 - Math.max(0, nation.taxRate - 0.32) * 0.5;

    if (nation.inflation > 0.045) {
      approvalDrift -= Math.min(0.45, (nation.inflation - 0.045) * 4.5);
    } else if (nation.inflation >= 0.01 && nation.inflation <= 0.03) {
      approvalDrift += 0.03;
    }

    approvalDrift -= (nation.warExhaustion / 100) * 0.22;

    const avgShortage =
      (nation.resourceShortage.ENG + nation.resourceShortage.MIN + nation.resourceShortage.CHIP) / 3;
    approvalDrift -= avgShortage * 0.34 + nation.resourceShortage.ENG * 0.14;

    nation.approval = clamp(nation.approval + approvalDrift, 0, 100);

    // Keep National Unity (warSupport 0..1) coupled smoothly to stability, cohesion & war exhaustion
    const targetWarSupport = clamp(
      (nation.stability / 100) * 0.45 +
        (1 - nation.warExhaustion / 100) * 0.35 +
        (nation.regimeCohesion / 100) * 0.2,
      0.05,
      1,
    );
    nation.warSupport = clamp(nation.warSupport + (targetWarSupport - nation.warSupport) * 0.02, 0.05, 1);
  }

  // --------------------------------------------------------------------------
  // B. Auto-Expire Overdue Active Popups & Process Delayed Event Queue
  // --------------------------------------------------------------------------
  if (state.activeEvents.length > 0) {
    const expired = state.activeEvents.filter((evt) => state.day >= evt.expiresDay);
    for (const evt of expired) {
      const idx = state.activeEvents.findIndex((e) => e.uid === evt.uid);
      if (idx === -1) continue;
      state.activeEvents.splice(idx, 1);

      const fallbackOpt =
        evt.options.find((o) => o.id === evt.defaultOptionId && !o.lockedReason) ??
        evt.options.find((o) => !o.lockedReason) ??
        evt.options[0];
      if (fallbackOpt) {
        applyPopupOptionResolution(state, evt, fallbackOpt.id);
      }
    }
  }

  if (state.delayedEvents.length > 0) {
    const ready = state.delayedEvents.filter((d) => d.triggerDay <= state.day);
    state.delayedEvents = state.delayedEvents.filter((d) => d.triggerDay > state.day);

    for (const entry of ready) {
      const template = TEMPLATE_BY_ID[entry.eventId];
      const target = state.nations[entry.targetNationId];
      if (!template || !target || !target.alive) continue;
      const fired = fireEventForNation(state, template, target, entry.context ? { ...entry.context } : {});
      if (!fired) {
        // Deferred by player's 2-popup governor; retry in 2 days so reactive cascades are never dropped
        scheduleDelayedEvent(state, 2, entry.eventId, entry.targetNationId, entry.context);
      }
    }
  }

  // --------------------------------------------------------------------------
  // C. Evaluate & Fire All Live State-Driven Event Templates (2.5x Brisker for Player)
  // --------------------------------------------------------------------------
  for (const template of EVENT_TEMPLATES) {
    const candidates = template.scanCandidates(state);
    for (const cand of candidates) {
      const target = state.nations[cand.nationId];
      if (!target || !target.alive) continue;

      const baseProb = template.baseDailyProb ?? 0.1;
      const isPlayerRelated =
        cand.nationId === state.playerNationId ||
        cand.ctx["rivalId"] === state.playerNationId ||
        cand.ctx["occupiedId"] === state.playerNationId;
      const effectiveProb = isPlayerRelated ? Math.min(0.45, baseProb * 2.5) : baseProb;

      if (nextRandom(state.rngState) > effectiveProb) continue;
      fireEventForNation(state, template, target, cand.ctx);
    }
  }
}

// ============================================================================
// 8. COMMAND BUS EXECUTOR: RESOLVE_EVENT, SET_DOCTRINE, EXECUTIVE_DECREE
// ============================================================================

const FOREIGN_DOCTRINES = new Set<ForeignDoctrine>([
  "SOVEREIGN_REALISM",
  "FORWARD_DETERRENCE",
  "MULTILATERAL_COALITION",
  "GREY_ZONE_ASYMMETRIC",
]);

const ECONOMIC_DOCTRINES = new Set<EconomicDoctrine>([
  "FREE_MARKET_GLOBALISM",
  "ECONOMIC_NATIONALISM",
  "STATE_INDUSTRIAL_POLICY",
  "WAR_ECONOMY_MOBILIZATION",
]);

const GOVERNANCE_DOCTRINES = new Set<GovernanceDoctrine>([
  "OPEN_PLURALISM",
  "POPULIST_MOBILIZATION",
  "TECHNOCRATIC_EMERGENCY",
  "MARTIAL_LAW_CENSORSHIP",
]);

function isForeignDoctrine(v: string): v is ForeignDoctrine {
  return FOREIGN_DOCTRINES.has(v as ForeignDoctrine);
}

function isEconomicDoctrine(v: string): v is EconomicDoctrine {
  return ECONOMIC_DOCTRINES.has(v as EconomicDoctrine);
}

function isGovernanceDoctrine(v: string): v is GovernanceDoctrine {
  return GOVERNANCE_DOCTRINES.has(v as GovernanceDoctrine);
}

function formatDoctrineLabel(raw: string): string {
  return raw
    .split("_")
    .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
    .join(" ");
}

export function executeEventOrPoliticsCommand(
  state: GameState,
  actorId: NationId,
  cmd: Extract<GameCommand, { type: "RESOLVE_EVENT" | "SET_DOCTRINE" | "EXECUTIVE_DECREE" }>,
): void {
  const nation = state.nations[actorId];
  if (!nation || !nation.alive) return;

  switch (cmd.type) {
    case "RESOLVE_EVENT": {
      const idx = state.activeEvents.findIndex((e) => e.uid === cmd.eventUid);
      if (idx === -1) return;
      const popup = state.activeEvents[idx];
      if (popup.targetNationId !== actorId) return;

      const optPreview = popup.options.find((o) => o.id === cmd.optionId);
      if (!optPreview || optPreview.lockedReason) return;

      state.activeEvents.splice(idx, 1);
      applyPopupOptionResolution(state, popup, cmd.optionId);
      return;
    }

    case "SET_DOCTRINE": {
      if (state.day < nation.doctrineCooldownUntilDay) return;
      if (nation.politicalPower < DOCTRINE_SWITCH_PP_COST) return;

      if (cmd.slot === "FOREIGN") {
        if (!isForeignDoctrine(cmd.value) || nation.foreignDoctrine === cmd.value) return;
        nation.foreignDoctrine = cmd.value;
      } else if (cmd.slot === "ECONOMIC") {
        if (!isEconomicDoctrine(cmd.value) || nation.economicDoctrine === cmd.value) return;
        nation.economicDoctrine = cmd.value;
      } else if (cmd.slot === "GOVERNANCE") {
        if (!isGovernanceDoctrine(cmd.value) || nation.governanceDoctrine === cmd.value) return;
        nation.governanceDoctrine = cmd.value;
      } else {
        return;
      }

      nation.politicalPower = clamp(nation.politicalPower - DOCTRINE_SWITCH_PP_COST, 0, 500);
      nation.doctrineCooldownUntilDay = state.day + DOCTRINE_COOLDOWN_DAYS;

      if (nation.isMajor || actorId === state.playerNationId) {
        pushNewsWire(
          state,
          "WIRE",
          `DOCTRINE SHIFT: ${nation.name} adopts ${formatDoctrineLabel(cmd.value)} (${cmd.slot.toLowerCase()} doctrine).`,
          actorId,
        );
      }
      return;
    }

    case "EXECUTIVE_DECREE": {
      const isHuman = actorId === state.playerNationId;
      const cdKey = `decree_cd_${cmd.decree}`;
      const existingCd = nation.flags[cdKey];
      if (existingCd) {
        const untilDay =
          existingCd.expiresOnDay ??
          (typeof existingCd.value === "number"
            ? existingCd.value
            : existingCd.setOnDay + DECREE_COOLDOWN_DAYS);
        if (state.day < untilDay) return;
      }

      const decreeCostMap: Record<
        Extract<GameCommand, { type: "EXECUTIVE_DECREE" }>["decree"],
        number
      > = {
        WAR_BONDS: 30,
        DRAFT_CALLUP: 35,
        MEDIA_BLITZ: 35,
        CABINET_RESHUFFLE: 45,
        NATIONAL_EMERGENCY: 60,
      };
      const cost = decreeCostMap[cmd.decree];
      if (cost === undefined) return;

      if (!isHuman && nation.politicalPower < cost) return;
      if (cmd.decree === "NATIONAL_EMERGENCY" && !isHuman && !isAtWar(state, nation) && nation.stability >= 40) {
        return;
      }

      nation.politicalPower = clamp(
        nation.politicalPower - Math.min(nation.politicalPower, cost),
        0,
        500,
      );
      nation.flags[cdKey] = {
        value: state.day + DECREE_COOLDOWN_DAYS,
        setOnDay: state.day,
        expiresOnDay: state.day + DECREE_COOLDOWN_DAYS,
      };

      if (cmd.decree === "WAR_BONDS") {
        nation.treasuryB = Math.round((nation.treasuryB + 45) * 100) / 100;
        nation.debtB = Math.round((nation.debtB + 50) * 100) / 100;
        nation.approval = clamp(nation.approval - 4, 0, 100);
        nation.warExhaustion = clamp(nation.warExhaustion + 2, 0, 100);

        if (isHuman || nation.isMajor) {
          pushNewsWire(
            state,
            "MARKET",
            `WAR BONDS ISSUED: ${nation.name} raises $45B in sovereign defense bonds to bankroll strategic operations.`,
            actorId,
          );
        }
        return;
      }

      if (cmd.decree === "DRAFT_CALLUP") {
        nation.manpowerPoolK = Math.round((nation.manpowerPoolK + 45) * 100) / 100;
        nation.stability = clamp(nation.stability - 6, 5, 100);
        nation.approval = clamp(nation.approval - 4, 0, 100);
        nation.warExhaustion = clamp(nation.warExhaustion + 4, 0, 100);

        if (isHuman || nation.isMajor) {
          pushNewsWire(
            state,
            isAtWar(state, nation) ? "CONFLICT" : "WIRE",
            `RESERVE CALL-UP: ${nation.name} mobilizes 45,000 additional military reservists into active service.`,
            actorId,
          );
        }
        return;
      }

      if (cmd.decree === "MEDIA_BLITZ") {
        nation.approval = clamp(nation.approval + 8, 0, 100);
        nation.stability = clamp(nation.stability + 4, 5, 100);
        nation.warExhaustion = clamp(nation.warExhaustion - 6, 0, 100);

        if (isHuman || nation.isMajor) {
          pushNewsWire(
            state,
            "WIRE",
            `NATIONAL BROADCAST: ${nation.name} launches prime-time strategic media blitz, boosting domestic morale and stability.`,
            actorId,
          );
        }
        return;
      }

      if (cmd.decree === "CABINET_RESHUFFLE") {
        nation.regimeCohesion = clamp(nation.regimeCohesion + 14, 0, 100);
        nation.doctrineCooldownUntilDay = 0;

        if (isHuman || nation.isMajor) {
          pushNewsWire(
            state,
            "WIRE",
            `CABINET RESHUFFLE: ${nation.name} overhauls ministerial leadership, restoring regime cohesion and clearing doctrine cooldowns.`,
            actorId,
          );
        }
        return;
      }

      if (cmd.decree === "NATIONAL_EMERGENCY") {
        nation.stability = clamp(nation.stability + 15, 5, 100);
        nation.governanceDoctrine = "TECHNOCRATIC_EMERGENCY";
        nation.approval = clamp(nation.approval - 5, 0, 100);

        pushNewsWire(
          state,
          "WIRE",
          `STATE OF EMERGENCY: ${nation.name} invokes emergency constitutional powers to restore internal stability.`,
          actorId,
        );
        return;
      }
      return;
    }
  }
}
