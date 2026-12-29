import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Crosshair,
  Flag,
  Globe,
  Landmark,
  Play,
  Radiation,
  Shield,
  X,
} from "lucide-react";
import {
  useId,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import {
  CYBER_ABILITIES,
  SATELLITE_COST_B,
  SATELLITE_COST_BW,
  SATELLITE_COST_CHIP,
  SATELLITE_MAX_PER_KIND,
  TECH_CATALOG,
  UNIT_BLUEPRINTS,
  WARHEAD_BUILD_CHIP,
  WARHEAD_BUILD_COST_B,
  WARHEAD_BUILD_MIL_IC,
  WARHEAD_BUILD_MIN,
} from "../data/scenario-2024";
import { createCallJudge } from "../engine/ally-calls";
import {
  areAlliedOrPartner,
  areAtFullWar,
  areDynamicNeighbors,
  areHostileOrAtWar,
  areInHostilities,
  canActorLaunchNuclear,
  checkEscalateToTotalWar,
  checkNationDefconEligibility,
  checkStrategicCyberOpEligibility,
  evaluateCeasefireAcceptance,
  evaluateDiploProposalAcceptance,
  getNationDefcon,
  getNationDynamicNeighbors,
  getSymmetricStance,
  getWorldHighestNuclearDefcon,
  hasNuclearArsenal,
  isFormalAlly,
} from "../engine/conflict";
import {
  checkCallAllyToWar,
  getTruceRemainingTicks,
} from "../engine/diplomacy";
import {
  computeEffectiveFactoryIC,
  computeUnitLineMaxDailyIC,
  MAX_PARALLEL_BUILD_LINES,
  MOBILIZATION_POP_RATIO,
} from "../engine/economy";
import { clamp } from "../engine/geo";
import { isNationCoastal } from "../engine/nav";
import { describeOffer, describeTradeDeal, quoteTradeDeal, RESOURCE_LABEL } from "../engine/trade";
import type {
  CityId,
  CyberAbilityId,
  GameCommand,
  GameState,
  GeoPoint,
  MobilizationTier,
  NationId,
  NationState,
  ResourceKey,
  TradeDeal,
  SatelliteKind,
  TechTrackId,
  UnitId,
  UnitState,
  UnitType,
} from "../engine/types";
import { TradeDesk } from "./trade-desk";
import { canNationBuildNuclearWarheads, computeUnitTechBonuses } from "../engine/warfare";
import { UnitGlyph } from "./unit-glyph";

export type CommandTabId = "ECON" | "FORCES" | "TECH" | "STATE" | "DIPLO";

export interface MacroPreviewInput {
  readonly taxRate: number;
  readonly interestRate: number;
  readonly milSpendShare: number;
  readonly socialSpendShare: number;
  readonly rdShareOfMil: number;
}

export interface MacroEquilibriumPreview {
  readonly equilibriumGdpGrowthAnnual: number;
  readonly projectedDailySurplusB: number;
  readonly projectedInflation: number;
  readonly projectedDailyMilIC: number;
  readonly projectedDailyRD: number;
}

export interface CommandSidebarProps {
  readonly state: GameState;
  readonly inspectedNationId: NationId;
  readonly activeCyberTargeting: CyberAbilityId | null;
  readonly activeNuclearTargeting?: boolean;
  readonly activeTab?: CommandTabId;
  readonly onTabChange?: (tab: CommandTabId) => void;
  readonly collapsed?: boolean;
  readonly onCollapsedChange?: (collapsed: boolean) => void;
  readonly expandSignal?: number;
  readonly paused?: boolean;
  readonly onResumeClock?: () => void;
  readonly selectedUnitIds?: readonly UnitId[];
  readonly deployCityId?: CityId | null;
  readonly onDeployCityChange?: (cityId: CityId | null) => void;
  readonly settingSpawnPoint?: boolean;
  readonly onToggleSettingSpawn?: () => void;
  readonly onFocusGeo?: (pos: GeoPoint) => void;
  readonly onCommand: (command: GameCommand) => void;
  readonly onInspectNation: (nationId: NationId, keepCurrentTab?: boolean) => void;
  readonly onStartCyberTargeting: (ability: CyberAbilityId | null) => void;
  readonly onStartNuclearStrike?: () => void;
  readonly onPreviewMacro?: (
    nation: NationState,
    draft: MacroPreviewInput,
  ) => MacroEquilibriumPreview;
}

const SIDEBAR_TABS: ReadonlyArray<{
  readonly id: CommandTabId;
  readonly label: string;
  readonly renderIcon: () => ReactNode;
}> = [
  { id: "ECON", label: "Economy", renderIcon: () => <Landmark size={16} aria-hidden="true" /> },
  { id: "FORCES", label: "Military", renderIcon: () => <Shield size={16} aria-hidden="true" /> },
  { id: "TECH", label: "Research", renderIcon: () => <Cpu size={16} aria-hidden="true" /> },
  { id: "STATE", label: "Strategic", renderIcon: () => <Radiation size={16} aria-hidden="true" /> },
  { id: "DIPLO", label: "Diplomacy", renderIcon: () => <Globe size={16} aria-hidden="true" /> },
];

const ALL_BUILD_UNITS: ReadonlyArray<{
  readonly unitType: UnitType;
  readonly label: string;
}> = [
  { unitType: "MECH_ARMOR", label: "Tank" },
  { unitType: "SPEC_OPS", label: "Infantry" },
  { unitType: "CARRIER_GROUP", label: "Ship" },
  { unitType: "MISSILE_SUB", label: "Sub" },
  { unitType: "STRIKE_WING", label: "Jet" },
  { unitType: "DRONE_SWARM", label: "Drone" },
  { unitType: "MISSILE_COMPLEX", label: "SRBM" },
  { unitType: "SAM_ABM", label: "SAM" },
  { unitType: "OTH_RADAR", label: "Radar" },
];

const QUEUE_DISPLAY_NAME: Readonly<Record<UnitType, string>> = {
  MECH_ARMOR: "Tank",
  SPEC_OPS: "Infantry",
  CARRIER_GROUP: "Ship",
  MISSILE_SUB: "Sub",
  STRIKE_WING: "Jet",
  DRONE_SWARM: "Drone",
  MISSILE_COMPLEX: "SRBM",
  SAM_ABM: "SAM",
  OTH_RADAR: "Radar",
};

const RESOURCE_CARDS: ReadonlyArray<{
  readonly key: ResourceKey;
  readonly label: string;
  readonly outPenalty: string;
}> = [
  { key: "ENG", label: "Oil", outPenalty: "-65% Spd" },
  { key: "MIN", label: "Minerals", outPenalty: "-60% Build" },
  { key: "CHIP", label: "Chips", outPenalty: "-60% Tech" },
];

const DEAL_SHORT_LABEL: Readonly<Record<ResourceKey, string>> = {
  ENG: "Oil",
  MIN: "Min",
  CHIP: "Chips",
};

const TARIFF_OPTIONS: ReadonlyArray<{
  readonly rate: 0 | 0.25 | 0.5;
  readonly label: string;
}> = [
  { rate: 0, label: "0% Free" },
  { rate: 0.25, label: "25%" },
  { rate: 0.5, label: "50%" },
];

const POSTURE_OPTIONS: ReadonlyArray<{
  readonly tier: MobilizationTier;
  readonly label: string;
}> = [
  { tier: 0, label: "Peace" },
  { tier: 1, label: "Ready" },
  { tier: 2, label: "War" },
  { tier: 3, label: "Total" },
];

const SATELLITE_SPECS: ReadonlyArray<{
  readonly kind: SatelliteKind;
  readonly label: string;
  readonly bonus: string;
}> = [
  { kind: "ISR", label: "Recon Sat", bonus: "+25% Vis/Aim" },
  { kind: "GPS", label: "GPS Mesh", bonus: "+12% Spd/Atk" },
  { kind: "SBIRS", label: "ABM Sat", bonus: "+9% Intercept" },
];

const TECH_TRACK_META: ReadonlyArray<{
  readonly track: TechTrackId;
  readonly category: string;
  readonly unitType: UnitType;
}> = [
  { track: "LOGISTICS", category: "Armor & Assault", unitType: "MECH_ARMOR" },
  { track: "AI_CHIPS", category: "Subs, Fleet & AI", unitType: "MISSILE_SUB" },
  { track: "DRONES", category: "Jets & Swarms", unitType: "STRIKE_WING" },
  { track: "HYPERSONICS", category: "Missiles & Nuclear", unitType: "MISSILE_COMPLEX" },
  { track: "CYBER", category: "Radar & Cyber", unitType: "OTH_RADAR" },
];

const QUICK_MAJOR_IDS: readonly NationId[] = [
  "USA",
  "CHN",
  "RUS",
  "UKR",
  "DEU",
  "FRA",
  "GBR",
  "ISR",
  "IRN",
  "TWN",
  "IND",
];

function sliderStyle(val: number, min: number, max: number): CSSProperties {
  return {
    "--control-value": String(val),
    "--attr-min": String(min),
    "--attr-max": String(max),
  } as CSSProperties;
}

function syncSliderVars(e: FormEvent<HTMLInputElement>) {
  const el = e.currentTarget;
  el.style.setProperty("--attr-min", el.min || "0");
  el.style.setProperty("--attr-max", el.max || "100");
  el.style.setProperty("--control-value", el.value);
}

function formatCompactGdp(gdpB: number): string {
  if (gdpB >= 1000) return `$${(gdpB / 1000).toFixed(1)}T`;
  return `$${Math.round(gdpB).toLocaleString("en-US")}B`;
}

function formatManpowerK(valK: number): string {
  const k = Math.max(0, valK);
  if (k >= 1000) return `${(k / 1000).toFixed(2).replace(/\.?0+$/, "")}M`;
  return `${Math.round(k)}k`;
}

function formatRate(net: number): string {
  const abs = Math.abs(net);
  const num = abs >= 10 ? String(Math.round(abs)) : abs.toFixed(1);
  return net >= 0 ? `+${num}` : `-${num}`;
}

/** "−7.5 Oil +5.2 Chips": what a deal costs and brings per day, short enough for a button. */
function formatDealShort(
  deal: Pick<TradeDeal, "gives" | "givesAmount" | "gets" | "getsAmount">,
): string {
  const parts: string[] = [];
  if (deal.givesAmount > 0) parts.push(`−${deal.givesAmount.toFixed(1)} ${DEAL_SHORT_LABEL[deal.gives]}`);
  if (deal.getsAmount > 0) parts.push(`+${deal.getsAmount.toFixed(1)} ${DEAL_SHORT_LABEL[deal.gets]}`);
  return parts.join(" ");
}

function getDecreeCooldownDays(
  nation: NationState,
  decree: "WAR_BONDS" | "DRAFT_CALLUP" | "MEDIA_BLITZ",
  day: number,
): number {
  const flag = nation.flags[`decree_cd_${decree}`];
  if (!flag) return 0;
  const untilDay =
    flag.expiresOnDay ?? (typeof flag.value === "number" ? flag.value : flag.setOnDay + 30);
  return Math.max(0, Math.ceil(untilDay - day));
}

/** Who the player is fighting, allied with and watching. Read on every render, because `state` changes in place. */
function summarizeDiplomacy(state: GameState, player: NationState | undefined) {
  if (!player) {
    return {
      warCountryIds: [] as NationId[],
      hostileCountryIds: [] as NationId[],
      allyCountryIds: [] as NationId[],
      quickCountryIds: [] as NationId[],
      cyberRivalIds: [] as NationId[],
      topPowers: [] as NationState[],
      maxCoalitionThreat: 0,
    };
  }

  const unitCountByNation: Record<NationId, number> = {};
  for (const u of Object.values(state.units)) {
    if (u.hp <= 0 || u.isInsurgent) continue;
    unitCountByNation[u.nationId] = (unitCountByNation[u.nationId] ?? 0) + 1;
  }

  const aliveNations = Object.values(state.nations).filter((n) => n.alive);
  const ranked = aliveNations
    .map((n) => ({
      nation: n,
      score:
        n.gdpB +
        (unitCountByNation[n.id] ?? 0) * 180 +
        n.dailyMilIC * 110 +
        Math.min(2200, n.nuclearWarheads * 45),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((r) => r.nation);

  const dynamicNeighbors = getNationDynamicNeighbors(state, player.id);
  const neighborSet = new Set<NationId>(dynamicNeighbors);
  let neighborThreat = 0;
  let globalThreat = 0;

  const wars: NationId[] = [];
  const hostiles: NationId[] = [];
  const allies: NationId[] = [];
  for (const n of aliveNations) {
    if (n.id === player.id) continue;
    if (areAtFullWar(state, player.id, n.id)) {
      wars.push(n.id);
      continue;
    }
    if (areInHostilities(state, player.id, n.id)) {
      hostiles.push(n.id);
      const t = n.relations[player.id]?.threat ?? 0;
      if (t > globalThreat) globalThreat = t;
      if (neighborSet.has(n.id) && t > neighborThreat) neighborThreat = t;
      continue;
    }

    if (isFormalAlly(state, player.id, n.id)) {
      allies.push(n.id);
    } else {
      const t = n.relations[player.id]?.threat ?? 0;
      if (t > globalThreat) globalThreat = t;
      if (neighborSet.has(n.id) && t > neighborThreat) neighborThreat = t;
    }
  }

  const rankNationId = (a: NationId, b: NationId) =>
    Number(state.nations[b]?.isMajor ?? 0) - Number(state.nations[a]?.isMajor ?? 0) ||
    (state.nations[b]?.gdpB ?? 0) - (state.nations[a]?.gdpB ?? 0);

  wars.sort(rankNationId);
  hostiles.sort(rankNationId);
  allies.sort(rankNationId);

  const topAllies = allies.slice(0, 3);
  const seen = new Set<NationId>([player.id, ...wars, ...hostiles, ...topAllies]);
  const others: NationId[] = [];
  for (const nb of dynamicNeighbors) {
    if (!seen.has(nb) && state.nations[nb]?.alive) {
      seen.add(nb);
      others.push(nb);
    }
  }
  for (const maj of QUICK_MAJOR_IDS) {
    if (!seen.has(maj) && state.nations[maj]?.alive) {
      seen.add(maj);
      others.push(maj);
    }
  }

  const quickSlice = others.slice(
    0,
    Math.max(2, 8 - wars.length - hostiles.length - topAllies.length),
  );

  const rivalPool: NationId[] = [];
  const pushRival = (id: NationId) => {
    if (
      id !== player.id &&
      state.nations[id]?.alive &&
      !areAlliedOrPartner(state, player.id, id) &&
      !rivalPool.includes(id)
    ) {
      rivalPool.push(id);
    }
  };
  for (const id of wars) pushRival(id);
  for (const id of hostiles) pushRival(id);
  for (const id of quickSlice) pushRival(id);
  for (const id of others) pushRival(id);
  for (const id of QUICK_MAJOR_IDS) pushRival(id);

  return {
    warCountryIds: wars,
    hostileCountryIds: hostiles,
    allyCountryIds: allies,
    quickCountryIds: quickSlice,
    cyberRivalIds: rivalPool.slice(0, 4),
    topPowers: ranked,
    maxCoalitionThreat: neighborThreat >= 25 ? neighborThreat : globalThreat,
  };
}

export function CommandSidebar({
  state,
  inspectedNationId,
  activeCyberTargeting,
  activeNuclearTargeting,
  activeTab: controlledTab,
  onTabChange,
  collapsed: controlledCollapsed,
  onCollapsedChange,
  expandSignal,
  paused,
  onResumeClock,
  selectedUnitIds,
  settingSpawnPoint = false,
  onToggleSettingSpawn,
  onFocusGeo,
  onCommand,
  onInspectNation,
  onStartCyberTargeting,
  onStartNuclearStrike,
  onPreviewMacro,
}: CommandSidebarProps) {
  const baseId = useId();
  const tablistRef = useRef<HTMLDivElement>(null);

  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const [seenExpandSignal, setSeenExpandSignal] = useState(expandSignal);
  if (expandSignal !== seenExpandSignal) {
    setSeenExpandSignal(expandSignal);
    if (expandSignal !== undefined) {
      setInternalCollapsed(false);
    }
  }

  const collapsed = controlledCollapsed ?? internalCollapsed;
  const toggleCollapsed = () => {
    const next = !collapsed;
    setInternalCollapsed(next);
    onCollapsedChange?.(next);
  };

  const [internalTab, setInternalTab] = useState<CommandTabId>("ECON");
  const [volunteerPickerForId, setVolunteerPickerForId] = useState<NationId | null>(null);
  const [volunteerPage, setVolunteerPage] = useState(0);
  const [callAlliesPickerForId, setCallAlliesPickerForId] = useState<NationId | null>(null);
  const [ceasefirePickerForId, setCeasefirePickerForId] = useState<NationId | null>(null);
  const [tradePickerForId, setTradePickerForId] = useState<NationId | null>(null);
  const [tradeDeskFor, setTradeDeskFor] = useState<ResourceKey | null>(null);

  const visibleTab: CommandTabId = controlledTab ?? internalTab;
  const player = state.nations[state.playerNationId];

  const selectTab = (tab: CommandTabId, focusElement = false) => {
    setInternalTab(tab);
    onTabChange?.(tab);

    const list = tablistRef.current;
    if (list && focusElement) {
      const btn = list.querySelector<HTMLButtonElement>(`[data-tab-id="${tab}"]`);
      btn?.focus();
    }
  };

  const handleTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype) return;
    const idx = SIDEBAR_TABS.findIndex((t) => t.id === visibleTab);
    let nextIdx: number | null = null;

    if (e.key === "ArrowRight") {
      nextIdx = (idx + 1) % SIDEBAR_TABS.length;
    } else if (e.key === "ArrowLeft") {
      nextIdx = (idx - 1 + SIDEBAR_TABS.length) % SIDEBAR_TABS.length;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = SIDEBAR_TABS.length - 1;
    }

    if (nextIdx !== null) {
      e.preventDefault();
      selectTab(SIDEBAR_TABS[nextIdx].id, true);
    }
  };

  const coastal = player ? isNationCoastal(player.id) : true;

  const macro =
    player && onPreviewMacro
      ? onPreviewMacro(player, {
          taxRate: player.taxRate,
          interestRate: player.interestRate,
          milSpendShare: player.milSpendShare,
          socialSpendShare: player.socialSpendShare,
          rdShareOfMil: player.rdShareOfMil,
        })
      : null;

  const {
    warCountryIds,
    hostileCountryIds,
    allyCountryIds,
    quickCountryIds,
    cyberRivalIds,
    topPowers,
    maxCoalitionThreat,
  } = summarizeDiplomacy(state, player);

  if (!player) return null;

  // Compute all 5 Tech Tracks live on render (never stale on in-place player.researchedTechs mutations!)
  const techTracksView = TECH_TRACK_META.map(({ track, category, unitType }) => {
    const trackTechs = TECH_CATALOG.filter((t) => t.track === track);
    const completedCount = trackTechs.filter((t) => player.researchedTechs.includes(t.id)).length;
    const nextTech = trackTechs.find((t) => !player.researchedTechs.includes(t.id)) ?? null;
    const lastTech = trackTechs[trackTechs.length - 1];
    return {
      track,
      category,
      unitType,
      completedCount,
      totalTiers: trackTechs.length,
      nextTech,
      lastTech,
    };
  });

  const hasAvailableTech = techTracksView.some((t) => t.nextTech !== null);
  const researchIdle = !player.activeResearch && hasAvailableTech;
  const factoryIdle = player.productionQueue.length === 0;
  const resourceAlert =
    player.resourceShortage.ENG > 0.15 ||
    player.resourceShortage.MIN > 0.15 ||
    player.resourceShortage.CHIP > 0.15;

  const taxPct = Math.round(clamp(player.taxRate * 100, 10, 50));
  const ratePct = Math.round(clamp(player.interestRate * 100, 0, 15) * 2) / 2;
  const milPct = Math.round(clamp(player.milSpendShare * 100, 1, 30));
  const socPct = Math.round(clamp(player.socialSpendShare * 100, 5, 30));
  const rdPct = Math.round(clamp(player.rdShareOfMil * 100, 10, 50));

  const incomeB = macro ? macro.projectedDailySurplusB : player.dailySurplusB;
  const growthPct = (macro ? macro.equilibriumGdpGrowthAnnual : player.gdpGrowthAnnual) * 100;
  const inflPct = (macro ? macro.projectedInflation : player.inflation) * 100;

  const taxId = `${baseId}-tax`;
  const rateId = `${baseId}-rate`;
  const milId = `${baseId}-mil`;
  const socId = `${baseId}-soc`;
  const rdId = `${baseId}-rd`;

  const rateLabel = `${ratePct % 1 === 0 ? ratePct.toFixed(0) : ratePct.toFixed(1)}%`;
  const creditColor =
    player.creditRating === "JUNK"
      ? "var(--red)"
      : player.creditRating === "BBB"
        ? "var(--amber)"
        : "var(--cream)";
  const approvalPct = Math.round(player.approval);
  const approvalColor =
    approvalPct >= 60 ? "var(--teal)" : approvalPct < 38 ? "var(--red)" : "var(--cream)";

  // Diplomacy target resolution
  const fallbackDiploId =
    warCountryIds[0] ??
    hostileCountryIds[0] ??
    quickCountryIds[0] ??
    (player.id === "USA" ? "CHN" : "USA");
  const targetId =
    inspectedNationId !== player.id && state.nations[inspectedNationId]?.alive
      ? inspectedNationId
      : fallbackDiploId;
  const target = state.nations[targetId];

  const symStance = target ? getSymmetricStance(state, player.id, target.id) : "NEUTRAL";
  const isWar = target ? areAtFullWar(state, player.id, target.id) : false;
  const isHostile = target ? areInHostilities(state, player.id, target.id) : false;
  const isConflict = isWar || isHostile;
  const isAlly =
    !isConflict && Boolean(target && isFormalAlly(state, player.id, target.id));
  const isPartner =
    !isConflict && !isAlly && Boolean(target && areAlliedOrPartner(state, player.id, target.id));
  const isSanctioned =
    !isConflict &&
    !isAlly &&
    !isPartner &&
    symStance === "SANCTIONED_EMBARGOED";

  const truceTicksLeft = target ? getTruceRemainingTicks(state, player.id, target.id) : 0;
  const truceDaysLeft = Math.ceil(truceTicksLeft / 8);
  const hasTruce = !isConflict && truceDaysLeft > 0;
  const truceSpanLabel =
    truceDaysLeft >= 365
      ? `${(truceDaysLeft / 365).toFixed(1)}y`
      : `${Math.max(1, Math.ceil(truceDaysLeft / 30))}m`;

  const sharesBorder = Boolean(target && areDynamicNeighbors(state, player.id, target.id));
  const statusLabel = isWar
    ? "AT WAR"
    : isHostile
      ? sharesBorder
        ? "BORDER CONFLICT"
        : "HOSTILITIES"
      : isAlly
        ? "ALLY"
        : isPartner
          ? "PARTNER"
          : hasTruce
            ? `TRUCE · ${truceSpanLabel}`
            : isSanctioned
              ? "SANCTIONED"
              : "NEUTRAL";
  const statusTone = isWar
    ? "negative"
    : isHostile || isSanctioned
      ? "warning"
      : isAlly || isPartner || hasTruce
        ? "teal"
        : "neutral";

  const isGuaranteed = Boolean(target && player.relations[target.id]?.guarantee);
  const activeDeal = target ? player.relations[target.id]?.tradeDeal : undefined;
  const isFundingRebels = Boolean(target && player.relations[target.id]?.fundingSeparatists);

  const targetCoastal = target ? isNationCoastal(target.id) : false;
  const selectedUnitSet = new Set<UnitId>(selectedUnitIds ?? []);

  let targetLandDivs = 0;
  const eligibleVolunteerUnits: UnitState[] = [];
  for (const u of Object.values(state.units)) {
    if (u.hp <= 0) continue;
    if (u.nationId === player.id && !u.isInsurgent) {
      const dom = UNIT_BLUEPRINTS[u.type]?.domain;
      if (dom && (dom !== "NAVAL" || targetCoastal)) {
        eligibleVolunteerUnits.push(u);
      }
    } else if (target && u.nationId === target.id) {
      if (u.type === "MECH_ARMOR" || u.type === "SPEC_OPS") {
        targetLandDivs++;
      }
    }
  }
  eligibleVolunteerUnits.sort((a, b) => {
    const aSel = selectedUnitSet.has(a.id) ? 0 : 1;
    const bSel = selectedUnitSet.has(b.id) ? 0 : 1;
    if (aSel !== bSel) return aSel - bSel;
    const aEng = a.engagedWithId ? 1 : 0;
    const bEng = b.engagedWithId ? 1 : 0;
    if (aEng !== bEng) return aEng - bEng;
    return a.type.localeCompare(b.type) || a.name.localeCompare(b.name);
  });

  const volunteerPickerOpen =
    Boolean(target) &&
    volunteerPickerForId === target?.id &&
    !isConflict &&
    eligibleVolunteerUnits.length > 0;

  const callJudge = isWar || isAlly ? createCallJudge(state, player.id) : undefined;
  const uncalledAlliesForWar =
    isWar && target
      ? allyCountryIds
          .filter((aid) => !areAtFullWar(state, aid, target.id))
          .map((aid) => ({
            ally: state.nations[aid]!,
            check: checkCallAllyToWar(state, player.id, aid, target.id, callJudge),
          }))
          .sort((a, b) => Number(b.check.ok) - Number(a.check.ok))
      : [];
  const readyAlliesForWar = uncalledAlliesForWar.filter((x) => x.check.ok);

  const unjoinedWarsForAlly =
    isAlly && target
      ? warCountryIds
          .filter((eid) => !areAtFullWar(state, target.id, eid))
          .map((eid) => ({
            enemy: state.nations[eid]!,
            check: checkCallAllyToWar(state, player.id, target.id, eid, callJudge),
          }))
      : [];
  const readyWarsForAlly = unjoinedWarsForAlly.filter((x) => x.check.ok);

  const callAlliesPickerOpen =
    Boolean(target) &&
    callAlliesPickerForId === target?.id &&
    ((isWar && readyAlliesForWar.length >= 2) || (isAlly && readyWarsForAlly.length >= 2));

  const ceasefirePickerOpen =
    Boolean(target) && ceasefirePickerForId === target?.id && (isHostile || isWar);
  // One choice per resource: what the selected country would sell, and what it costs
  const tradeChoices = target
    ? RESOURCE_CARDS.map(({ key }) => ({
        key,
        quote: quoteTradeDeal(state, player.id, target.id, key),
        verdict: evaluateDiploProposalAcceptance(state, player.id, target.id, "TRADE_PACT", key),
      }))
    : [];
  const canTrade = tradeChoices.some((choice) => choice.verdict.accept);
  // "None To Spare" says little on its own, so prefer any other reason
  const noTradeReason =
    tradeChoices.find((choice) => choice.verdict.reason !== "None To Spare")?.verdict.reason ??
    "They Have No Surplus";
  const tradePickerOpen =
    Boolean(target) && tradePickerForId === target?.id && !activeDeal && canTrade;

  const targetWarNames: string[] = [];
  if (target) {
    for (const other of Object.values(state.nations)) {
      if (!other.alive || other.id === target.id) continue;
      if (areHostileOrAtWar(state, target.id, other.id)) {
        targetWarNames.push(other.name);
      }
    }
  }

  const warheadUnlocked = canNationBuildNuclearWarheads(player);
  const warheadQueue = player.warheadQueue ?? [];
  const cannotAffordWarhead =
    player.treasuryB < WARHEAD_BUILD_COST_B ||
    player.resourceShortage.MIN > 0.6 ||
    player.resourceShortage.CHIP > 0.6 ||
    warheadQueue.length >= 6;
  const nuclearArmed = hasNuclearArsenal(player);
  const myDefcon = getNationDefcon(player);
  const worldDefcon = getWorldHighestNuclearDefcon(state);
  const nukeGate = canActorLaunchNuclear(state, player.id);

  return (
    <div className="heg-sidebar-shell">
      <aside
        className="heg-sidebar"
        data-collapsed={collapsed || undefined}
        aria-label="National Command"
      >
        <div
          ref={tablistRef}
          role="tablist"
          aria-label="Command panels"
          className="heg-tablist"
          onKeyDown={handleTabKeyDown}
          {...({ focusgroup: "tablist nomemory" } as Record<string, string>)}
        >
          {SIDEBAR_TABS.map((tab) => {
            const selected = visibleTab === tab.id;
            const badgeTone =
              tab.id === "TECH" && researchIdle
                ? "amber"
                : tab.id === "FORCES" && factoryIdle
                  ? "amber"
                  : tab.id === "ECON" && resourceAlert
                    ? "red"
                    : tab.id === "STATE" && nuclearArmed && nukeGate.ok
                      ? "red"
                      : tab.id === "DIPLO" && warCountryIds.length > 0
                        ? "red"
                        : tab.id === "DIPLO" && hostileCountryIds.length > 0
                          ? "amber"
                          : null;

            return (
              <button
                key={tab.id}
                id={`${baseId}-tab-${tab.id}`}
                data-tab-id={tab.id}
                role="tab"
                type="button"
                className="heg-tab heg-icon-tab"
                aria-label={tab.label}
                title={tab.label}
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                onClick={() => selectTab(tab.id)}
                {...(selected ? ({ focusgroupstart: "" } as Record<string, string>) : {})}
              >
                {tab.renderIcon()}
                {badgeTone && (
                  <span className="heg-tab-dot" data-tone={badgeTone} aria-hidden="true" />
                )}
              </button>
            );
          })}
        </div>

        {/* ===============================================================
            TAB 1: ECONOMY (BUDGET, MACRO & AUTOMATIC STOCKPILES)
            =============================================================== */}
        <div
          role="tabpanel"
          className="heg-tabpanel"
          aria-labelledby={`${baseId}-tab-ECON`}
          hidden={visibleTab !== "ECON" || undefined}
        >
          {!collapsed && visibleTab === "ECON" && (
            <div className="heg-tabpanel-inner">
              <div className="heg-panel-title-row">
                <span className="heg-panel-title">Economy</span>
                <span className="heg-panel-sub">GDP {formatCompactGdp(player.gdpB)}</span>
              </div>

              <div className="heg-section">
                <div className="heg-slider-row">
                  <div className="heg-slider-head">
                    <label htmlFor={taxId} className="heg-slider-label">
                      Taxes
                    </label>
                    <span className="heg-slider-val">{taxPct}%</span>
                  </div>
                  <input
                    id={taxId}
                    type="range"
                    className="heg-slider"
                    min={10}
                    max={50}
                    step={1}
                    value={taxPct}
                    aria-valuetext={`${taxPct}%`}
                    style={sliderStyle(taxPct, 10, 50)}
                    onInput={syncSliderVars}
                    onChange={(e) =>
                      onCommand({ type: "SET_POLICY", taxRate: Number(e.target.value) / 100 })
                    }
                  />
                </div>

                <div className="heg-slider-row">
                  <div className="heg-slider-head">
                    <label htmlFor={rateId} className="heg-slider-label">
                      Interest
                    </label>
                    <span className="heg-slider-val">{rateLabel}</span>
                  </div>
                  <input
                    id={rateId}
                    type="range"
                    className="heg-slider"
                    min={0}
                    max={15}
                    step={0.5}
                    value={ratePct}
                    aria-valuetext={rateLabel}
                    style={sliderStyle(ratePct, 0, 15)}
                    onInput={syncSliderVars}
                    onChange={(e) =>
                      onCommand({ type: "SET_POLICY", interestRate: Number(e.target.value) / 100 })
                    }
                  />
                </div>

                <div className="heg-slider-row">
                  <div className="heg-slider-head">
                    <label htmlFor={milId} className="heg-slider-label">
                      Military
                    </label>
                    <span className="heg-slider-val">{milPct}%</span>
                  </div>
                  <input
                    id={milId}
                    type="range"
                    className="heg-slider"
                    min={1}
                    max={30}
                    step={1}
                    value={milPct}
                    aria-valuetext={`${milPct}%`}
                    style={sliderStyle(milPct, 1, 30)}
                    onInput={syncSliderVars}
                    onChange={(e) =>
                      onCommand({ type: "SET_POLICY", milSpendShare: Number(e.target.value) / 100 })
                    }
                  />
                </div>

                <div className="heg-slider-row">
                  <div className="heg-slider-head">
                    <label htmlFor={socId} className="heg-slider-label">
                      Social
                    </label>
                    <span className="heg-slider-val">{socPct}%</span>
                  </div>
                  <input
                    id={socId}
                    type="range"
                    className="heg-slider"
                    min={5}
                    max={30}
                    step={1}
                    value={socPct}
                    aria-valuetext={`${socPct}%`}
                    style={sliderStyle(socPct, 5, 30)}
                    onInput={syncSliderVars}
                    onChange={(e) =>
                      onCommand({
                        type: "SET_POLICY",
                        socialSpendShare: Number(e.target.value) / 100,
                      })
                    }
                  />
                </div>
              </div>

              <div className="heg-grid-4">
                <div className="heg-kv">
                  <span className="heg-kv-label">Income</span>
                  <span
                    className="heg-kv-val heg-kv-tight"
                    style={{ color: incomeB >= 0 ? "var(--teal)" : "var(--red)" }}
                  >
                    {incomeB >= 0 ? "+" : "-"}${Math.abs(incomeB).toFixed(1)}B
                  </span>
                </div>
                <div className="heg-kv">
                  <span className="heg-kv-label">Growth</span>
                  <span
                    className="heg-kv-val heg-kv-tight"
                    style={{ color: growthPct >= 0 ? "var(--teal)" : "var(--red)" }}
                  >
                    {growthPct >= 0 ? "+" : ""}
                    {growthPct.toFixed(1)}%
                  </span>
                </div>
                <div className="heg-kv">
                  <span className="heg-kv-label">Inflation</span>
                  <span
                    className="heg-kv-val heg-kv-tight"
                    style={{
                      color:
                        inflPct > 5
                          ? "var(--red)"
                          : inflPct > 3.5
                            ? "var(--amber)"
                            : "var(--cream)",
                    }}
                  >
                    {inflPct.toFixed(1)}%
                  </span>
                </div>
                <div
                  className="heg-kv"
                  title={`Debt ${formatCompactGdp(player.debtB)} · Approval ${approvalPct}%`}
                >
                  <span className="heg-kv-label">Credit</span>
                  <span className="heg-kv-val heg-kv-tight" style={{ color: creditColor }}>
                    {player.creditRating} · <span style={{ color: approvalColor }}>{approvalPct}%</span>
                  </span>
                </div>
              </div>

              <div className="heg-section">
                <div className="heg-subhead-row heg-subhead-top">
                  <span className="heg-mini-head">Resources &amp; Stockpiles</span>
                  <span className="heg-mini-note">Pick one to trade</span>
                </div>
                <div className="heg-grid-3">
                  {RESOURCE_CARDS.map(({ key, label, outPenalty }) => {
                    const stock = Math.round(player.stockpile[key] ?? 0);
                    const cap = Math.max(1, Math.round(player.stockpileCap[key] ?? 100));
                    const net = player.resourceNet[key] ?? 0;
                    const shortage = player.resourceShortage[key] ?? 0;
                    const isDepleted = shortage > 0.05;
                    const tone = isDepleted ? "red" : net >= 0 ? "teal" : "amber";
                    const fillPct = clamp(Math.round((stock / cap) * 100), 0, 100);

                    return (
                      <button
                        type="button"
                        key={key}
                        className="heg-res-card"
                        data-tone={tone}
                        aria-expanded={tradeDeskFor === key}
                        onClick={() => setTradeDeskFor(tradeDeskFor === key ? null : key)}
                        title={
                          isDepleted
                            ? `${label} depleted (0/${cap}, ${formatRate(net)}/d) — ${outPenalty}`
                            : `${label} Stockpile: ${stock}/${cap} (${formatRate(net)}/day)`
                        }
                      >
                        <div className="heg-res-top">
                          <span className="heg-res-name">{label}</span>
                          <span className="heg-res-bal" data-tone={tone}>
                            {formatRate(net)}/d
                          </span>
                        </div>
                        <progress
                          className="heg-progress"
                          data-tone={isDepleted ? "red" : net < 0 ? "amber" : undefined}
                          value={fillPct}
                          max={100}
                          aria-label={`${label} stockpile`}
                        />
                        <div className="heg-res-bot">
                          <span className="heg-res-stock">{stock.toLocaleString("en-US")}</span>
                          <span className="heg-res-status" data-tone={tone}>
                            {isDepleted ? outPenalty : `/${cap}`}
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              {tradeDeskFor ? (
                <TradeDesk
                  state={state}
                  resource={tradeDeskFor}
                  onClose={() => setTradeDeskFor(null)}
                  onCommand={onCommand}
                  onInspectNation={onInspectNation}
                />
              ) : (
                <div className="heg-section">
                  <div className="heg-subhead-row heg-subhead-top">
                    <span className="heg-mini-head">Tariffs</span>
                    <span className="heg-mini-note">★{Math.round(player.politicalPower)} PP</span>
                  </div>
                  <div className="heg-grid-3">
                    {TARIFF_OPTIONS.map((opt) => (
                      <button
                        key={opt.rate}
                        type="button"
                        className="heg-btn heg-btn-compact"
                        aria-pressed={player.baseTariff === opt.rate}
                        onClick={() => onCommand({ type: "SET_POLICY", baseTariff: opt.rate })}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                  <div className="heg-grid-2">
                    {(() => {
                      const bondsCd = getDecreeCooldownDays(player, "WAR_BONDS", state.day);
                      const mediaCd = getDecreeCooldownDays(player, "MEDIA_BLITZ", state.day);
                      return (
                        <>
                          <button
                            type="button"
                            className="heg-btn heg-btn-compact"
                            aria-disabled={bondsCd > 0 || undefined}
                            onClick={() => {
                              if (bondsCd > 0) return;
                              onCommand({ type: "EXECUTIVE_DECREE", decree: "WAR_BONDS" });
                            }}
                          >
                            {bondsCd > 0 ? `Bonds (${bondsCd}d)` : "War Bonds (+$45B)"}
                          </button>
                          <button
                            type="button"
                            className="heg-btn heg-btn-compact"
                            aria-disabled={mediaCd > 0 || undefined}
                            onClick={() => {
                              if (mediaCd > 0) return;
                              onCommand({ type: "EXECUTIVE_DECREE", decree: "MEDIA_BLITZ" });
                            }}
                          >
                            {mediaCd > 0 ? `Media (${mediaCd}d)` : "Media (+Approval)"}
                          </button>
                        </>
                      );
                    })()}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* ===============================================================
            TAB 2: MILITARY (POSTURE, SPAWN POINT & 3x3 UNIT BUILDER)
            =============================================================== */}
        <div
          role="tabpanel"
          className="heg-tabpanel"
          aria-labelledby={`${baseId}-tab-FORCES`}
          hidden={visibleTab !== "FORCES" || undefined}
        >
          {!collapsed && visibleTab === "FORCES" && (
            <div className="heg-tabpanel-inner">
              <div className="heg-panel-title-row">
                <span className="heg-panel-title">Military</span>
                <span className="heg-panel-sub">
                  {formatManpowerK(player.manpowerPoolK)}
                  {player.manpowerCapK ? ` / ${formatManpowerK(player.manpowerCapK)}` : ""} MP
                </span>
              </div>

              <div className="heg-section">
                <div className="heg-subhead-row heg-subhead-top">
                  <span className="heg-mini-head">Mobilization Posture</span>
                  <span className="heg-mini-note">
                    {(MOBILIZATION_POP_RATIO[player.mobilizationTier] * 100).toFixed(1)}% pop pool
                  </span>
                </div>
                <div className="heg-grid-4">
                  {POSTURE_OPTIONS.map((opt) => (
                    <button
                      key={opt.tier}
                      type="button"
                      className="heg-btn heg-btn-compact heg-posture-btn"
                      aria-pressed={player.mobilizationTier === opt.tier}
                      title={`${opt.label}: ${(MOBILIZATION_POP_RATIO[opt.tier] * 100).toFixed(1)}% of population available for Manpower`}
                      onClick={() => onCommand({ type: "SET_POLICY", mobilizationTier: opt.tier })}
                    >
                      <span>{opt.label}</span>
                      <span className="heg-posture-pct">
                        {(MOBILIZATION_POP_RATIO[opt.tier] * 100).toFixed(1)}%
                      </span>
                    </button>
                  ))}
                </div>

                <div className="heg-spawn-row">
                  <button
                    type="button"
                    className="heg-spawn-loc"
                    title="Center map on current unit spawn point"
                    onClick={() => {
                      if (player.spawnPoint) onFocusGeo?.(player.spawnPoint);
                    }}
                  >
                    <Flag size={12} aria-hidden="true" />
                    <span className="heg-spawn-text">
                      Spawn: <strong>{player.spawnLabel ?? player.name}</strong>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="heg-btn heg-btn-teal heg-spawn-btn"
                    aria-pressed={settingSpawnPoint}
                    onClick={() => onToggleSettingSpawn?.()}
                  >
                    {settingSpawnPoint ? "Click Map..." : "Set Spawn"}
                  </button>
                </div>
              </div>

              <div className="heg-section">
                <div className="heg-subhead-row heg-subhead-top">
                  <span className="heg-mini-head">Deploy Forces</span>
                  <span className="heg-mini-note">
                    {computeEffectiveFactoryIC(player).toFixed(1)} IC/d
                  </span>
                </div>

                <div className="heg-unit-grid-3">
                  {ALL_BUILD_UNITS.map(({ unitType, label }) => {
                    const bp = UNIT_BLUEPRINTS[unitType];
                    const isNavalBlocked = bp.domain === "NAVAL" && !coastal;
                    const bonuses = computeUnitTechBonuses(player, unitType);
                    const mkTag = bonuses.upgradeTier > 1 ? ` Mk.${bonuses.upgradeTier}` : "";

                    return (
                      <button
                        key={unitType}
                        type="button"
                        className="heg-build-tile"
                        aria-disabled={isNavalBlocked || undefined}
                        title={
                          isNavalBlocked
                            ? "Requires coastal access"
                            : `${bp.name}${mkTag} · ${bp.buildDays}d · ${bp.manpowerK}k Manpower`
                        }
                        onClick={() => {
                          if (isNavalBlocked) return;
                          onCommand({
                            type: "QUEUE_PRODUCTION",
                            unitType,
                            quantity: 1,
                          });
                        }}
                      >
                        <span className="heg-build-tile-top">
                          <UnitGlyph type={unitType} size={16} />
                          <span className="heg-build-days">
                            {isNavalBlocked ? "—" : `${bp.buildDays}d`}
                          </span>
                        </span>
                        <span className="heg-build-tile-name">
                          {label}
                          {mkTag}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {player.productionQueue.length > 0 &&
                  (() => {
                    const totalFactoryIC = computeEffectiveFactoryIC(player, state.day);
                    let poolDailyIC = totalFactoryIC;
                    let linesAllocated = 0;

                    const rowComputed = player.productionQueue.map((item, idx) => {
                      const bp = UNIT_BLUEPRINTS[item.unitType];
                      const totalIC = Math.max(1, item.totalIC || bp?.costMilIC || 10);
                      const maxLineDailyIC = computeUnitLineMaxDailyIC(
                        player,
                        item.unitType,
                        totalIC,
                      );
                      const remainingIC = Math.max(0, totalIC - item.progressIC);
                      let allocatedDailyIC = 0;
                      if (remainingIC > 0 && linesAllocated < MAX_PARALLEL_BUILD_LINES) {
                        linesAllocated += 1;
                        allocatedDailyIC = Math.min(poolDailyIC, maxLineDailyIC);
                        poolDailyIC = Math.max(0, poolDailyIC - allocatedDailyIC);
                      }
                      return { item, idx, bp, totalIC, remainingIC, allocatedDailyIC };
                    });

                    const activeLines = rowComputed.filter((r) => r.allocatedDailyIC > 0.01).length;
                    const waitingLines = rowComputed.length - activeLines;
                    const visibleRows = rowComputed.slice(0, 4);
                    const hiddenCount = Math.max(0, rowComputed.length - 4);

                    return (
                      <div className="heg-queue-list">
                        <div className="heg-queue-head">
                          <span className="heg-mini-head">
                            Building ({activeLines} active
                            {waitingLines > 0 ? ` · ${waitingLines} next` : ""})
                          </span>
                          {paused && onResumeClock ? (
                            <button
                              type="button"
                              className="heg-resume-pill"
                              onClick={onResumeClock}
                              title="Game clock is paused — click to resume building"
                            >
                              <Play size={10} aria-hidden="true" />
                              <span>Resume</span>
                            </button>
                          ) : hiddenCount > 0 ? (
                            <span className="heg-mini-note">+{hiddenCount} more</span>
                          ) : null}
                        </div>

                        {visibleRows.map(
                          ({ item, idx, bp, totalIC, remainingIC, allocatedDailyIC }) => {
                            const exactPct = clamp((item.progressIC / totalIC) * 100, 0, 100);
                            const isBuilding = allocatedDailyIC > 0.01;
                            const visualPct =
                              exactPct > 0
                                ? Math.max(2.5, exactPct)
                                : isBuilding && !paused
                                  ? 2.0
                                  : 0;
                            const lowManpower =
                              exactPct >= 99.5 &&
                              bp !== undefined &&
                              player.manpowerPoolK < bp.manpowerK;
                            const estDaysLeft = isBuilding
                              ? Math.max(1, Math.ceil(remainingIC / allocatedDailyIC))
                              : (bp?.buildDays ?? 14);
                            const pctText =
                              exactPct < 10
                                ? `${exactPct.toFixed(1)}%`
                                : `${Math.round(exactPct)}%`;

                            const metaLabel = lowManpower
                              ? "Low MP"
                              : isBuilding
                                ? paused && exactPct === 0
                                  ? `Paused · ${estDaysLeft}d`
                                  : `${pctText} · ${estDaysLeft}d`
                                : `Line ${idx + 1} · ~${estDaysLeft}d`;

                            const plain = QUEUE_DISPLAY_NAME[item.unitType];

                            return (
                              <div key={item.id} className="heg-queue-row">
                                <UnitGlyph type={item.unitType} size={14} />
                                <span className="heg-queue-name">{plain}</span>
                                <progress
                                  className="heg-progress heg-queue-bar"
                                  data-tone={
                                    lowManpower ? "amber" : !isBuilding ? "dim" : undefined
                                  }
                                  value={visualPct}
                                  max={100}
                                  aria-label={`${plain} build progress`}
                                />
                                <span
                                  className="heg-queue-meta"
                                  data-tone={
                                    lowManpower
                                      ? "amber"
                                      : !isBuilding || (paused && exactPct === 0)
                                        ? "dim"
                                        : undefined
                                  }
                                >
                                  {metaLabel}
                                </span>
                                <button
                                  type="button"
                                  className="heg-queue-cancel"
                                  aria-label={`Cancel ${plain}`}
                                  onClick={() =>
                                    onCommand({ type: "CANCEL_PRODUCTION", queueItemId: item.id })
                                  }
                                >
                                  <X size={12} aria-hidden="true" />
                                </button>
                              </div>
                            );
                          },
                        )}
                      </div>
                    );
                  })()}
              </div>
            </div>
          )}
        </div>

        {/* ===============================================================
            TAB 3: RESEARCH (DEDICATED GENERATIONAL TECH TREE)
            =============================================================== */}
        <div
          role="tabpanel"
          className="heg-tabpanel"
          aria-labelledby={`${baseId}-tab-TECH`}
          hidden={visibleTab !== "TECH" || undefined}
        >
          {!collapsed && visibleTab === "TECH" && (
            <div className="heg-tabpanel-inner">
              <div className="heg-panel-title-row">
                <span className="heg-panel-title">Research</span>
                <span className="heg-panel-sub">
                  +{(macro ? macro.projectedDailyRD : player.dailyRD).toFixed(1)} RD/d
                </span>
              </div>

              <div className="heg-section heg-section-tight">
                <div className="heg-slider-row">
                  <div className="heg-slider-head">
                    <label htmlFor={rdId} className="heg-slider-label">
                      R&amp;D Budget Share
                    </label>
                    <span className="heg-slider-val">{rdPct}%</span>
                  </div>
                  <input
                    id={rdId}
                    type="range"
                    className="heg-slider"
                    min={10}
                    max={50}
                    step={5}
                    value={rdPct}
                    aria-valuetext={`${rdPct}%`}
                    style={sliderStyle(rdPct, 10, 50)}
                    onInput={syncSliderVars}
                    onChange={(e) =>
                      onCommand({ type: "SET_POLICY", rdShareOfMil: Number(e.target.value) / 100 })
                    }
                  />
                </div>
              </div>

              <div className="heg-tech-list">
                {techTracksView.map(
                  ({ track, category, unitType, completedCount, totalTiers, nextTech, lastTech }) => {
                    if (!nextTech) {
                      return (
                        <div
                          key={track}
                          className="heg-tech-row heg-tech-maxed"
                          aria-label={`${category} completed`}
                        >
                          <div className="heg-tech-top">
                            <span className="heg-tech-title-wrap">
                              <UnitGlyph type={unitType} size={15} />
                              <span className="heg-tech-name">{lastTech.name}</span>
                            </span>
                            <span className="heg-badge" data-tone="teal">
                              T{totalTiers}/{totalTiers} ✓
                            </span>
                          </div>
                          <span className="heg-tech-effect">{lastTech.effects[0]}</span>
                        </div>
                      );
                    }

                    const isCurrent = player.activeResearch?.techId === nextTech.id;
                    const chipPenalty = 1 - 0.6 * clamp(player.resourceShortage.CHIP, 0, 1);
                    const aiBonus = player.researchedTechs.includes("AI_CHIPS_T1") ? 1.15 : 1.0;
                    const effDailyRD = Math.max(0.35, player.dailyRD * chipPenalty * aiBonus);

                    const pct = isCurrent
                      ? clamp(
                          (player.activeResearch!.progressRD /
                            Math.max(1, player.activeResearch!.totalRD)) *
                            100,
                          0,
                          100,
                        )
                      : 0;
                    const remRD = isCurrent
                      ? Math.max(
                          0,
                          player.activeResearch!.totalRD - player.activeResearch!.progressRD,
                        )
                      : nextTech.costRD;
                    const estDays = Math.max(1, Math.ceil(remRD / effDailyRD));

                    return (
                      <button
                        key={nextTech.id}
                        type="button"
                        className="heg-tech-row"
                        data-active={isCurrent || undefined}
                        title={nextTech.summary}
                        onClick={() => onCommand({ type: "START_TECH", techId: nextTech.id })}
                      >
                        <div className="heg-tech-top">
                          <span className="heg-tech-title-wrap">
                            <UnitGlyph type={unitType} size={15} />
                            <span className="heg-tech-name">{nextTech.name}</span>
                          </span>
                          <span className="heg-tech-meta">
                            T{completedCount + 1}/{totalTiers} ·{" "}
                            {isCurrent ? `${Math.round(pct)}% (${estDays}d)` : `${estDays}d`}
                          </span>
                        </div>
                        <span className="heg-tech-effect">{nextTech.effects.join(" · ")}</span>
                        {isCurrent && (
                          <progress
                            className="heg-progress"
                            value={Math.max(2, pct)}
                            max={100}
                            aria-label={`${nextTech.name} research progress`}
                          />
                        )}
                      </button>
                    );
                  },
                )}
              </div>
            </div>
          )}
        </div>

        {/* ===============================================================
            TAB 4: STRATEGIC (NUCLEAR WARHEAD CONSTRUCTION & CYBER OPS)
            =============================================================== */}
        <div
          role="tabpanel"
          className="heg-tabpanel"
          aria-labelledby={`${baseId}-tab-STATE`}
          hidden={visibleTab !== "STATE" || undefined}
        >
          {!collapsed && visibleTab === "STATE" && (
            <div className="heg-tabpanel-inner">
              <div className="heg-panel-title-row">
                <span className="heg-panel-title">Strategic</span>
                <span className="heg-panel-sub">☢ {player.nuclearWarheads} Warheads</span>
              </div>

              <div className="heg-section">
                <div className="heg-subhead-row heg-subhead-top">
                  <span className="heg-mini-head">Nuclear Warhead Production</span>
                  <span className="heg-mini-note">
                    ${WARHEAD_BUILD_COST_B}B · {WARHEAD_BUILD_MIL_IC} IC
                  </span>
                </div>

                {warheadUnlocked ? (
                  <>
                    <button
                      type="button"
                      className="heg-btn heg-btn-danger heg-warhead-build-btn"
                      aria-disabled={cannotAffordWarhead || undefined}
                      title={`Build 1 Strategic Nuclear Warhead ($${WARHEAD_BUILD_COST_B}B, ${WARHEAD_BUILD_MIL_IC} Military IC, ${WARHEAD_BUILD_MIN} Minerals, ${WARHEAD_BUILD_CHIP} Chips)`}
                      onClick={() => {
                        if (cannotAffordWarhead) return;
                        onCommand({ type: "BUILD_NUCLEAR_WARHEAD", quantity: 1 });
                      }}
                    >
                      <Radiation size={14} aria-hidden="true" />
                      <span>
                        + Build Nuclear Warhead (${WARHEAD_BUILD_COST_B}B · {WARHEAD_BUILD_MIN} Min ·{" "}
                        {WARHEAD_BUILD_CHIP} Chip)
                      </span>
                    </button>

                    {warheadQueue.length > 0 && (
                      <div className="heg-queue-list">
                        {warheadQueue.slice(0, 2).map((wh, idx) => {
                          const pct = clamp(
                            (wh.progressIC / Math.max(1, wh.totalIC)) * 100,
                            0,
                            100,
                          );
                          const dailyRate = Math.min(
                            computeEffectiveFactoryIC(player),
                            3.4 * (1 + player.mobilizationTier * 0.1),
                          );
                          const daysLeft = Math.max(
                            1,
                            Math.ceil((wh.totalIC - wh.progressIC) / Math.max(0.35, dailyRate)),
                          );
                          return (
                            <div key={wh.id} className="heg-queue-row">
                              <Radiation size={13} aria-hidden="true" />
                              <span className="heg-queue-name">Warhead #{idx + 1}</span>
                              <progress
                                className="heg-progress heg-queue-bar"
                                data-tone="amber"
                                value={Math.max(2, pct)}
                                max={100}
                                aria-label="Nuclear warhead enrichment progress"
                              />
                              <span className="heg-queue-meta" data-tone="amber">
                                {Math.round(pct)}% · {daysLeft}d
                              </span>
                              <button
                                type="button"
                                className="heg-queue-cancel"
                                aria-label="Cancel warhead build"
                                onClick={() =>
                                  onCommand({ type: "CANCEL_NUCLEAR_WARHEAD", itemId: wh.id })
                                }
                              >
                                <X size={12} aria-hidden="true" />
                              </button>
                            </div>
                          );
                        })}
                        {warheadQueue.length > 2 && (
                          <span className="heg-mini-note">
                            +{warheadQueue.length - 2} queued in enrichment cascade
                          </span>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="heg-warhead-locked">
                    <span>Requires Mach-8 Hypersonics &amp; Enrichment (Missiles T2)</span>
                    <button
                      type="button"
                      className="heg-btn heg-btn-compact"
                      onClick={() => selectTab("TECH")}
                    >
                      Open Research
                    </button>
                  </div>
                )}

                {nuclearArmed ? (
                  <>
                    <div className="heg-defcon-card-block">
                      <div className="heg-subhead-row">
                        <span className="heg-mini-head">Nuclear Readiness (DEFCON)</span>
                        <span className="heg-mini-note">
                          {worldDefcon < myDefcon
                            ? `World DEFCON ${worldDefcon}`
                            : `Posture DEFCON ${myDefcon}`}
                        </span>
                      </div>
                      <div
                        className="heg-grid-4"
                        role="group"
                        aria-label="National DEFCON readiness"
                      >
                        {(
                          [
                            { lvl: 4 as const, rule: "Ready" },
                            { lvl: 3 as const, rule: "War" },
                            { lvl: 2 as const, rule: "Losing War" },
                            { lvl: 1 as const, rule: "Severe Loss" },
                          ] as const
                        ).map(({ lvl, rule }) => {
                          const elig = checkNationDefconEligibility(state, player.id, lvl);
                          const active = myDefcon === lvl;
                          return (
                            <button
                              key={lvl}
                              type="button"
                              className="heg-btn heg-btn-compact heg-defcon-tile"
                              data-level={lvl}
                              aria-pressed={active}
                              aria-disabled={!elig.ok || undefined}
                              title={
                                elig.ok
                                  ? `Switch to DEFCON ${lvl} (${rule})`
                                  : `DEFCON ${lvl} Locked: ${elig.reason}`
                              }
                              onClick={() => {
                                if (!elig.ok) return;
                                onCommand({ type: "SET_DEFCON", level: lvl });
                              }}
                            >
                              <span className="heg-defcon-tile-top">DEFCON {lvl}</span>
                              <span className="heg-defcon-tile-sub">
                                {active ? "Active" : elig.ok ? "Unlocked" : rule}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {nukeGate.ok ? (
                      <div className="heg-grid-2">
                        <button
                          type="button"
                          className="heg-btn heg-btn-danger heg-btn-compact"
                          aria-pressed={player.nuclearAuthorized}
                          onClick={() =>
                            onCommand({
                              type: "AUTHORIZE_NUCLEAR",
                              authorized: !player.nuclearAuthorized,
                            })
                          }
                        >
                          {player.nuclearAuthorized ? "Release Armed" : "Authorize Release"}
                        </button>
                        <button
                          type="button"
                          className="heg-btn heg-btn-primary heg-btn-compact"
                          aria-pressed={Boolean(activeNuclearTargeting)}
                          onClick={() => {
                            if (!player.nuclearAuthorized) {
                              onCommand({ type: "AUTHORIZE_NUCLEAR", authorized: true });
                            }
                            onStartNuclearStrike?.();
                          }}
                        >
                          <Crosshair size={13} aria-hidden="true" />
                          <span>Launch Strike</span>
                        </button>
                      </div>
                    ) : (
                      <div className="heg-nuke-gate-note">
                        Launch Locked · {nukeGate.reason ?? "Requires DEFCON 1 & Active Conflict"}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="heg-nuke-gate-note">
                    Build a Nuclear Warhead to unlock National DEFCON posture
                  </div>
                )}
              </div>

              <div className="heg-section">
                <div className="heg-subhead-row heg-subhead-top">
                  <span className="heg-mini-head">Space Constellation</span>
                  <span className="heg-mini-note">
                    ${SATELLITE_COST_B}B · {SATELLITE_COST_CHIP} Chip · {SATELLITE_COST_BW}⚡
                  </span>
                </div>
                <div className="heg-grid-3">
                  {SATELLITE_SPECS.map(({ kind, label, bonus }) => {
                    const count = player.satellites?.[kind] ?? 0;
                    const maxed = count >= SATELLITE_MAX_PER_KIND;
                    const cdRem = Math.max(0, (player.cyberCooldowns.SAT_LAUNCH ?? 0) - state.tick);
                    const cdDays = Math.ceil(cdRem / 8);
                    const disabled =
                      maxed ||
                      cdRem > 0 ||
                      player.treasuryB < SATELLITE_COST_B ||
                      Math.floor(player.cyberBandwidth) < SATELLITE_COST_BW;

                    return (
                      <button
                        key={kind}
                        type="button"
                        className="heg-cyber-btn"
                        aria-disabled={disabled || undefined}
                        title={`Launch ${label} (${bonus} per satellite, $${SATELLITE_COST_B}B + ${SATELLITE_COST_BW}⚡)`}
                        onClick={() => {
                          if (disabled) return;
                          onCommand({ type: "LAUNCH_SATELLITE", kind });
                        }}
                      >
                        <span className="heg-cyber-title">
                          {label} {count}/{SATELLITE_MAX_PER_KIND}
                        </span>
                        <span className="heg-cyber-sub">
                          {maxed ? "Max Orbit" : cdRem > 0 ? `Pad ${cdDays}d` : bonus}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="heg-section">
                <div className="heg-subhead-row heg-subhead-top">
                  <span className="heg-mini-head">
                    Cyber &amp; ASAT · vs {target?.name ?? "Rival"}
                  </span>
                  <span className="heg-mini-note">⚡{Math.floor(player.cyberBandwidth)}/100</span>
                </div>

                {cyberRivalIds.length > 0 && (
                  <div
                    className="heg-cyber-targets"
                    role="group"
                    aria-label="Select cyber target nation"
                  >
                    {cyberRivalIds.map((rid) => {
                      const rn = state.nations[rid];
                      if (!rn) return null;
                      const atWarWithRival = areAtFullWar(state, player.id, rid);
                      const inConflictWithRival = areHostileOrAtWar(state, player.id, rid);
                      return (
                        <button
                          key={rid}
                          type="button"
                          className="heg-cyber-target-pill"
                          data-hostile={inConflictWithRival || undefined}
                          aria-pressed={target?.id === rid}
                          title={`Target ${rn.name} for Cyber & ASAT operations`}
                          onClick={() => onInspectNation(rid, true)}
                        >
                          {atWarWithRival
                            ? `⚔ ${rn.id}`
                            : inConflictWithRival
                              ? `⚡ ${rn.id}`
                              : rn.id}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="heg-grid-2">
                  {(() => {
                    const heistCheck = checkStrategicCyberOpEligibility(
                      state,
                      player.id,
                      target?.id,
                      "SIPHON_FUNDS",
                    );
                    const stuxCheck = checkStrategicCyberOpEligibility(
                      state,
                      player.id,
                      target?.id,
                      "STUXNET_SABOTAGE",
                    );
                    const asatCheck = checkStrategicCyberOpEligibility(
                      state,
                      player.id,
                      target?.id,
                      "ASAT_STRIKE",
                    );

                    const boSpec = CYBER_ABILITIES.CYBER_BLACKOUT;
                    const boTech = player.researchedTechs.includes("CYBER_T2");
                    const boCd = Math.ceil(
                      Math.max(0, (player.cyberCooldowns.CYBER_BLACKOUT ?? 0) - state.tick) / 8,
                    );
                    const boActive = activeCyberTargeting === "CYBER_BLACKOUT";
                    const hasActiveConflict =
                      warCountryIds.length > 0 || hostileCountryIds.length > 0;
                    const boNeedBw = Math.floor(player.cyberBandwidth) < boSpec.costBandwidth;
                    const boDisabled = !boTech || boCd > 0 || !hasActiveConflict || boNeedBw;

                    return (
                      <>
                        <button
                          type="button"
                          className="heg-cyber-btn"
                          aria-disabled={!heistCheck.ok || undefined}
                          title={`Steal 14% of ${target?.name ?? "target"}'s Funds ($12B-$45B) and cut their tax revenue -20% for 30 days`}
                          onClick={() => {
                            if (!heistCheck.ok || !target) return;
                            onCommand({
                              type: "EXEC_CYBER_OP",
                              op: "SIPHON_FUNDS",
                              targetNationId: target.id,
                            });
                          }}
                        >
                          <span className="heg-cyber-title">Bank Heist 30⚡</span>
                          <span className="heg-cyber-sub">{heistCheck.reason}</span>
                        </button>

                        <button
                          type="button"
                          className="heg-cyber-btn"
                          aria-disabled={!stuxCheck.ok || undefined}
                          title={`Sabotage ${target?.name ?? "target"}'s factories, R&D & warhead centrifuges (-55% speed for 45 days)`}
                          onClick={() => {
                            if (!stuxCheck.ok || !target) return;
                            onCommand({
                              type: "EXEC_CYBER_OP",
                              op: "STUXNET_SABOTAGE",
                              targetNationId: target.id,
                            });
                          }}
                        >
                          <span className="heg-cyber-title">Stuxnet 40⚡</span>
                          <span className="heg-cyber-sub">{stuxCheck.reason}</span>
                        </button>

                        <button
                          type="button"
                          className="heg-cyber-btn"
                          aria-pressed={boActive}
                          aria-disabled={boDisabled || undefined}
                          title={boSpec.summary}
                          onClick={() => {
                            if (boDisabled) return;
                            onStartCyberTargeting(boActive ? null : "CYBER_BLACKOUT");
                          }}
                        >
                          <span className="heg-cyber-title">Blackout 45⚡</span>
                          <span className="heg-cyber-sub">
                            {!boTech
                              ? "Req Radar T2"
                              : boCd > 0
                                ? `CD ${boCd}d`
                                : !hasActiveConflict
                                  ? "Conflict Only"
                                  : boNeedBw
                                    ? `Need ${boSpec.costBandwidth}⚡`
                                    : "15d Front Off"}
                          </span>
                        </button>

                        <button
                          type="button"
                          className="heg-cyber-btn"
                          aria-disabled={!asatCheck.ok || undefined}
                          title="Destroy 1 enemy orbital satellite (SBIRS, GPS, or Recon) in active war or hostilities"
                          onClick={() => {
                            if (!asatCheck.ok || !target) return;
                            onCommand({
                              type: "EXEC_CYBER_OP",
                              op: "ASAT_STRIKE",
                              targetNationId: target.id,
                            });
                          }}
                        >
                          <span className="heg-cyber-title">ASAT Kill 50⚡</span>
                          <span className="heg-cyber-sub">{asatCheck.reason}</span>
                        </button>
                      </>
                    );
                  })()}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* ===============================================================
            TAB 5: DIPLOMACY (ZERO-SCROLL IN-PLACE PICKERS)
            =============================================================== */}
        <div
          role="tabpanel"
          className="heg-tabpanel"
          aria-labelledby={`${baseId}-tab-DIPLO`}
          hidden={visibleTab !== "DIPLO" || undefined}
        >
          {!collapsed && visibleTab === "DIPLO" && (
            <div className="heg-tabpanel-inner">
              <div className="heg-panel-title-row">
                <span className="heg-panel-title">Diplomacy</span>
                <span className="heg-panel-sub">★{Math.round(player.politicalPower)} PP</span>
              </div>

              <div className="heg-section heg-section-tight">
                <div className="heg-grid-4">
                  {topPowers.map((power, idx) => {
                    const isSelf = power.id === player.id;
                    const isSelected = !isSelf && targetId === power.id;
                    return (
                      <button
                        key={power.id}
                        type="button"
                        className="heg-power-chip"
                        data-active={isSelected || undefined}
                        data-self={isSelf || undefined}
                        aria-disabled={isSelf || undefined}
                        title={`${power.name} · GDP ${formatCompactGdp(power.gdpB)}${isSelf ? " (You)" : ""}`}
                        onClick={() => {
                          if (!isSelf) onInspectNation(power.id);
                        }}
                      >
                        #{idx + 1} {power.id}
                      </button>
                    );
                  })}
                </div>

                {maxCoalitionThreat >= 25 && (
                  <div
                    className="heg-threat-banner"
                    data-tone={maxCoalitionThreat >= 55 ? "red" : "amber"}
                  >
                    Threat {Math.round(maxCoalitionThreat)}% — Coalition at 55%
                  </div>
                )}
              </div>

              <div className="heg-chip-wrap" aria-label="Quick select country">
                {warCountryIds.slice(0, 3).map((id) => {
                  const n = state.nations[id];
                  if (!n) return null;
                  return (
                    <button
                      key={id}
                      type="button"
                      className="heg-country-chip"
                      data-war="true"
                      data-active={targetId === id || undefined}
                      onClick={() => onInspectNation(id)}
                    >
                      ⚔ {n.name}
                    </button>
                  );
                })}
                {hostileCountryIds.slice(0, 3).map((id) => {
                  const n = state.nations[id];
                  if (!n) return null;
                  return (
                    <button
                      key={id}
                      type="button"
                      className="heg-country-chip"
                      data-conflict="true"
                      data-active={targetId === id || undefined}
                      onClick={() => onInspectNation(id)}
                    >
                      ⚡ {n.name}
                    </button>
                  );
                })}
                {allyCountryIds.slice(0, 3).map((id) => {
                  const n = state.nations[id];
                  if (!n) return null;
                  return (
                    <button
                      key={id}
                      type="button"
                      className="heg-country-chip"
                      data-ally="true"
                      data-active={targetId === id || undefined}
                      onClick={() => onInspectNation(id)}
                    >
                      ★ {n.name}
                    </button>
                  );
                })}
                {quickCountryIds.map((id) => {
                  const n = state.nations[id];
                  if (!n) return null;
                  return (
                    <button
                      key={id}
                      type="button"
                      className="heg-country-chip"
                      data-active={targetId === id || undefined}
                      onClick={() => onInspectNation(id)}
                    >
                      {n.name}
                    </button>
                  );
                })}
              </div>

              {target && (
                <div className="heg-section">
                  <div className="heg-diplo-header">
                    <h2 className="heg-diplo-name">{target.name}</h2>
                    <span className="heg-status-pill" data-tone={statusTone}>
                      {statusLabel}
                    </span>
                  </div>

                  <div className="heg-diplo-intel">
                    {targetWarNames.length > 0 && (
                      <>
                        <span className="heg-diplo-fighting">
                          Fighting:{" "}
                          {targetWarNames.length <= 2
                            ? targetWarNames.join(", ")
                            : `${targetWarNames[0]} +${targetWarNames.length - 1}`}
                        </span>
                        <span className="heg-diplo-dot" aria-hidden="true">
                          ·
                        </span>
                      </>
                    )}
                    <span>Divs: {targetLandDivs}</span>
                    <span className="heg-diplo-dot" aria-hidden="true">
                      ·
                    </span>
                    <span>GDP: {formatCompactGdp(target.gdpB)}</span>
                    <span className="heg-diplo-dot" aria-hidden="true">
                      ·
                    </span>
                    {(() => {
                      const rawOp =
                        target.relations[player.id]?.relation ??
                        player.relations[target.id]?.relation ??
                        clamp(38 - Math.abs((player.alignX || 0) - (target.alignX || 0)) * 0.42, -55, 60);
                      const roundedOp = Math.round(rawOp);
                      return (
                        <span>
                          Opinion: {roundedOp >= 0 ? `+${roundedOp}` : roundedOp}
                        </span>
                      );
                    })()}
                    {isGuaranteed && (
                      <span className="heg-badge" data-tone="teal">
                        Guaranteed
                      </span>
                    )}
                    {activeDeal && (
                      <span className="heg-badge" data-tone="warning">
                        Trade Deal
                      </span>
                    )}
                  </div>

                  {ceasefirePickerOpen ? (
                    (() => {
                      const retainEval = evaluateCeasefireAcceptance(
                        state,
                        player.id,
                        target.id,
                        "RETAIN_GAINS",
                      );
                      const restoreEval = evaluateCeasefireAcceptance(
                        state,
                        player.id,
                        target.id,
                        "RESTORE_BORDERS",
                      );
                      const actionKind = isWar ? "OFFER_CEASEFIRE" : "DEESCALATE_HOSTILITIES";

                      return (
                        <div
                          className="heg-vol-picker"
                          role="region"
                          aria-label={`Ceasefire terms with ${target.name}`}
                        >
                          <div className="heg-vol-head">
                            <button
                              type="button"
                              className="heg-back-pill"
                              onClick={() => setCeasefirePickerForId(null)}
                            >
                              <ArrowLeft size={12} aria-hidden="true" />
                              <span>Back</span>
                            </button>
                            <span className="heg-mini-head">Ceasefire Terms</span>
                          </div>
                          <div className="heg-vol-list">
                            <button
                              type="button"
                              className="heg-vol-item"
                              data-selected={retainEval.accept || undefined}
                              title={
                                retainEval.accept
                                  ? `Likely to accept (${retainEval.reason}) — freeze & shift borders to keep occupied territory`
                                  : `Likely rejected (${retainEval.reason}) — ${retainEval.rejectionDetail}`
                              }
                              onClick={() => {
                                onCommand({
                                  type: "DIPLO_ACTION",
                                  targetNationId: target.id,
                                  action: actionKind,
                                  ceasefireTerms: "RETAIN_GAINS",
                                });
                                setCeasefirePickerForId(null);
                              }}
                            >
                              <span className="heg-vol-name">Keep Occupied Ground</span>
                              <span className="heg-vol-meta">
                                {retainEval.accept ? "Likely" : `Unlikely · ${retainEval.reason}`}
                              </span>
                            </button>

                            <button
                              type="button"
                              className="heg-vol-item"
                              data-selected={
                                (!retainEval.accept && restoreEval.accept) || undefined
                              }
                              title={
                                restoreEval.accept
                                  ? `Likely to accept (${restoreEval.reason}) — withdraw forces and restore original sovereign borders`
                                  : `Likely rejected (${restoreEval.reason}) — ${restoreEval.rejectionDetail}`
                              }
                              onClick={() => {
                                onCommand({
                                  type: "DIPLO_ACTION",
                                  targetNationId: target.id,
                                  action: actionKind,
                                  ceasefireTerms: "RESTORE_BORDERS",
                                });
                                setCeasefirePickerForId(null);
                              }}
                            >
                              <span className="heg-vol-name">Restore Original Borders</span>
                              <span className="heg-vol-meta">
                                {restoreEval.accept
                                  ? "Likely"
                                  : `Unlikely · ${restoreEval.reason}`}
                              </span>
                            </button>
                          </div>
                        </div>
                      );
                    })()
                  ) : tradePickerOpen ? (
                    <div
                      className="heg-vol-picker"
                      role="region"
                      aria-label={`Trade deal with ${target.name}`}
                    >
                      <div className="heg-vol-head">
                        <button
                          type="button"
                          className="heg-back-pill"
                          onClick={() => setTradePickerForId(null)}
                        >
                          <ArrowLeft size={12} aria-hidden="true" />
                          <span>Back</span>
                        </button>
                        <span className="heg-mini-head">Daily Swap</span>
                      </div>
                      <div className="heg-vol-list">
                        {tradeChoices.map(({ key, quote, verdict }) => (
                          <button
                            key={key}
                            type="button"
                            className="heg-vol-item"
                            aria-disabled={!verdict.accept || undefined}
                            onClick={() => {
                              if (!verdict.accept) return;
                              onCommand({
                                type: "DIPLO_ACTION",
                                targetNationId: target.id,
                                action: "SIGN_RESOURCE_PACT",
                                resource: key,
                              });
                              setTradePickerForId(null);
                            }}
                          >
                            <span className="heg-vol-name">Get {RESOURCE_LABEL[key]}</span>
                            {verdict.accept && quote.ok ? (
                              <span className="heg-trade-terms">
                                <span data-tone="teal">+{quote.gets.amount.toFixed(1)}</span>
                                <span data-tone="amber">−{describeOffer(quote.gives)}</span>
                              </span>
                            ) : (
                              <span className="heg-vol-meta">{verdict.reason}</span>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : callAlliesPickerOpen ? (
                    <div className="heg-vol-picker" role="region" aria-label="Call allies to war">
                      <div className="heg-vol-head">
                        <button
                          type="button"
                          className="heg-back-pill"
                          onClick={() => setCallAlliesPickerForId(null)}
                        >
                          <ArrowLeft size={12} aria-hidden="true" />
                          <span>Back</span>
                        </button>
                        <span className="heg-mini-head">
                          {isWar ? `Allies vs ${target.id}` : `Call ${target.id}`}
                        </span>
                      </div>
                      <div className="heg-vol-list">
                        {isWar ? (
                          <>
                            <button
                              type="button"
                              className="heg-vol-item"
                              data-selected="true"
                              onClick={() => {
                                for (const entry of readyAlliesForWar) {
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: entry.ally.id,
                                    action: "CALL_TO_ARMS",
                                    warEnemyId: target.id,
                                  });
                                }
                                setCallAlliesPickerForId(null);
                              }}
                            >
                              <span className="heg-vol-name">
                                Call All Ready ({readyAlliesForWar.length})
                              </span>
                              <span className="heg-vol-meta">Join Now</span>
                            </button>
                            {uncalledAlliesForWar.slice(0, 5).map(({ ally, check }) => (
                              <button
                                key={ally.id}
                                type="button"
                                className="heg-vol-item"
                                aria-disabled={!check.ok || undefined}
                                onClick={() => {
                                  if (!check.ok) return;
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: ally.id,
                                    action: "CALL_TO_ARMS",
                                    warEnemyId: target.id,
                                  });
                                }}
                              >
                                <span className="heg-vol-name">{ally.name}</span>
                                <span className="heg-vol-meta">
                                  {check.ok ? "Call" : check.reason}
                                </span>
                              </button>
                            ))}
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="heg-vol-item"
                              data-selected="true"
                              onClick={() => {
                                onCommand({
                                  type: "DIPLO_ACTION",
                                  targetNationId: target.id,
                                  action: "CALL_TO_ARMS",
                                });
                                setCallAlliesPickerForId(null);
                              }}
                            >
                              <span className="heg-vol-name">
                                Join All Wars ({readyWarsForAlly.length})
                              </span>
                              <span className="heg-vol-meta">Call All</span>
                            </button>
                            {readyWarsForAlly.slice(0, 5).map(({ enemy }) => (
                              <button
                                key={enemy.id}
                                type="button"
                                className="heg-vol-item"
                                onClick={() =>
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "CALL_TO_ARMS",
                                    warEnemyId: enemy.id,
                                  })
                                }
                              >
                                <span className="heg-vol-name">vs {enemy.name}</span>
                                <span className="heg-vol-meta">Call</span>
                              </button>
                            ))}
                          </>
                        )}
                      </div>
                    </div>
                  ) : volunteerPickerOpen ? (
                    (() => {
                      const pageSize = 5;
                      const totalPages = Math.max(
                        1,
                        Math.ceil(eligibleVolunteerUnits.length / pageSize),
                      );
                      const safePage = clamp(volunteerPage, 0, totalPages - 1);
                      const pageUnits = eligibleVolunteerUnits.slice(
                        safePage * pageSize,
                        (safePage + 1) * pageSize,
                      );

                      return (
                        <div
                          className="heg-vol-picker"
                          role="region"
                          aria-label={`Select unit to send to ${target.name}`}
                        >
                          <div className="heg-vol-head">
                            <button
                              type="button"
                              className="heg-back-pill"
                              onClick={() => setVolunteerPickerForId(null)}
                            >
                              <ArrowLeft size={12} aria-hidden="true" />
                              <span>Back</span>
                            </button>
                            {totalPages > 1 ? (
                              <span className="heg-pager">
                                <button
                                  type="button"
                                  className="heg-queue-cancel"
                                  aria-label="Previous units"
                                  onClick={() =>
                                    setVolunteerPage((safePage - 1 + totalPages) % totalPages)
                                  }
                                >
                                  <ChevronLeft size={12} aria-hidden="true" />
                                </button>
                                <span className="heg-mini-note">
                                  {safePage + 1}/{totalPages}
                                </span>
                                <button
                                  type="button"
                                  className="heg-queue-cancel"
                                  aria-label="Next units"
                                  onClick={() => setVolunteerPage((safePage + 1) % totalPages)}
                                >
                                  <ChevronRight size={12} aria-hidden="true" />
                                </button>
                              </span>
                            ) : (
                              <span className="heg-mini-head">Pick Volunteer Unit</span>
                            )}
                          </div>
                          <div className="heg-vol-list">
                            {pageUnits.map((u) => {
                              const hpPct = Math.round(
                                clamp((u.hp / Math.max(1, u.maxHp)) * 100, 1, 100),
                              );
                              const isMapSelected = selectedUnitSet.has(u.id);
                              return (
                                <button
                                  key={u.id}
                                  type="button"
                                  className="heg-vol-item"
                                  data-selected={isMapSelected || undefined}
                                  onClick={() => {
                                    onCommand({
                                      type: "DIPLO_ACTION",
                                      targetNationId: target.id,
                                      action: "SEND_VOLUNTEERS",
                                      volunteerUnitId: u.id,
                                    });
                                  }}
                                >
                                  <UnitGlyph type={u.type} size={15} />
                                  <span className="heg-vol-name">{u.name}</span>
                                  <span className="heg-vol-meta">
                                    {isMapSelected ? "Sel · " : ""}
                                    {hpPct}%
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()
                  ) : (
                    <div className="heg-diplo-actions">
                      {(() => {
                        const escCheck = checkEscalateToTotalWar(state, player.id, target.id);
                        const allyEval = evaluateDiploProposalAcceptance(
                          state,
                          player.id,
                          target.id,
                          "ALLY",
                        );

                        return (
                          <>
                            {isWar || isHostile ? (
                              <button
                                type="button"
                                className="heg-btn heg-btn-teal heg-diplo-btn"
                                title="Propose ceasefire terms (Keep Occupied Ground or Restore Original Borders)"
                                onClick={() => setCeasefirePickerForId(target.id)}
                              >
                                Offer Ceasefire
                              </button>
                            ) : isAlly ? (
                              <button
                                type="button"
                                className="heg-btn heg-btn-teal heg-diplo-btn"
                                aria-disabled={readyWarsForAlly.length === 0 || undefined}
                                onClick={() => {
                                  if (readyWarsForAlly.length === 0) return;
                                  if (readyWarsForAlly.length === 1) {
                                    onCommand({
                                      type: "DIPLO_ACTION",
                                      targetNationId: target.id,
                                      action: "CALL_TO_ARMS",
                                      warEnemyId: readyWarsForAlly[0].enemy.id,
                                    });
                                  } else {
                                    setCallAlliesPickerForId(target.id);
                                  }
                                }}
                              >
                                {warCountryIds.length === 0
                                  ? "Call · Peace"
                                  : unjoinedWarsForAlly.length === 0
                                    ? "In Your Wars"
                                    : readyWarsForAlly.length === 0
                                      ? `Call · ${unjoinedWarsForAlly[0].check.reason}`
                                      : readyWarsForAlly.length === 1
                                        ? `Call vs ${readyWarsForAlly[0].enemy.id}`
                                        : `Call to War (${readyWarsForAlly.length})`}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="heg-btn heg-btn-danger heg-diplo-btn"
                                aria-disabled={hasTruce || undefined}
                                title={
                                  hasTruce
                                    ? `Blocked by active truce (${truceSpanLabel} remaining)`
                                    : "Localized border or naval conflict within AoE"
                                }
                                onClick={() => {
                                  if (hasTruce) return;
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "ENTER_PROXY_HOSTILITY",
                                  });
                                }}
                              >
                                {hasTruce ? `Truce (${truceSpanLabel})` : "Start Hostilities"}
                              </button>
                            )}

                            {isWar ? (
                              <button
                                type="button"
                                className="heg-btn heg-btn-teal heg-diplo-btn"
                                aria-disabled={readyAlliesForWar.length === 0 || undefined}
                                onClick={() => {
                                  if (readyAlliesForWar.length === 0) return;
                                  if (readyAlliesForWar.length === 1) {
                                    onCommand({
                                      type: "DIPLO_ACTION",
                                      targetNationId: readyAlliesForWar[0].ally.id,
                                      action: "CALL_TO_ARMS",
                                      warEnemyId: target.id,
                                    });
                                  } else {
                                    setCallAlliesPickerForId(target.id);
                                  }
                                }}
                              >
                                {allyCountryIds.length === 0
                                  ? "No Allies"
                                  : uncalledAlliesForWar.length === 0
                                    ? "Allies In War"
                                    : readyAlliesForWar.length === 0
                                      ? `Allies · ${uncalledAlliesForWar[0].check.reason}`
                                      : readyAlliesForWar.length === 1
                                        ? `Call ${readyAlliesForWar[0].ally.name}`
                                        : `Call Allies (${readyAlliesForWar.length})`}
                              </button>
                            ) : isHostile ? (
                              <button
                                type="button"
                                className="heg-btn heg-btn-danger heg-diplo-btn"
                                aria-disabled={!escCheck.ok || undefined}
                                title={
                                  escCheck.ok
                                    ? "Escalate hostilities into full Total War"
                                    : (escCheck.reason ??
                                      `Escalate to Total War unlocks in ${escCheck.daysLeft}d`)
                                }
                                onClick={() => {
                                  if (!escCheck.ok) return;
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "DECLARE_WAR",
                                  });
                                }}
                              >
                                {escCheck.ok
                                  ? "Escalate to War"
                                  : escCheck.daysLeft > 0
                                    ? `War in ${escCheck.daysLeft}d`
                                    : `War · ${escCheck.reason ?? "Locked"}`}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="heg-btn heg-btn-danger heg-diplo-btn"
                                aria-disabled={isAlly || hasTruce || undefined}
                                onClick={() => {
                                  if (isAlly || hasTruce) return;
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "ISSUE_ULTIMATUM",
                                  });
                                }}
                              >
                                Ultimatum
                              </button>
                            )}

                            <button
                              type="button"
                              className="heg-btn heg-btn-teal heg-diplo-btn"
                              aria-disabled={
                                isConflict || eligibleVolunteerUnits.length === 0 || undefined
                              }
                              onClick={() => {
                                if (isConflict || eligibleVolunteerUnits.length === 0) return;
                                setVolunteerPage(0);
                                setVolunteerPickerForId(target.id);
                              }}
                            >
                              {!isConflict && eligibleVolunteerUnits.length === 0
                                ? "No Units"
                                : `Send Volunteers (${eligibleVolunteerUnits.length})`}
                            </button>

                            <button
                              type="button"
                              className="heg-btn heg-diplo-btn"
                              aria-disabled={isConflict || player.treasuryB < 10 || undefined}
                              title={
                                player.treasuryB < 10 ? "Requires $10B in Funds" : undefined
                              }
                              onClick={() => {
                                if (isConflict || player.treasuryB < 10) return;
                                onCommand({
                                  type: "DIPLO_ACTION",
                                  targetNationId: target.id,
                                  action: "SEND_ARMS_T2",
                                });
                              }}
                            >
                              Send Aid ($10B)
                            </button>

                            {activeDeal ? (
                              <button
                                type="button"
                                className="heg-btn heg-diplo-btn"
                                aria-pressed={true}
                                title={`End trade deal: ${describeTradeDeal(activeDeal)}`}
                                onClick={() =>
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "SIGN_RESOURCE_PACT",
                                  })
                                }
                              >
                                {`End · ${formatDealShort(activeDeal)}`}
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="heg-btn heg-diplo-btn"
                                aria-disabled={!canTrade || undefined}
                                title={canTrade ? "Choose a resource to buy" : `No deal: ${noTradeReason}`}
                                onClick={() => {
                                  if (canTrade) setTradePickerForId(target.id);
                                }}
                              >
                                {canTrade ? "Trade Deal" : `Trade · ${noTradeReason}`}
                              </button>
                            )}

                            {isAlly ? (
                              <button
                                type="button"
                                className="heg-btn heg-diplo-btn"
                                onClick={() =>
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "NORMALIZE",
                                  })
                                }
                              >
                                Leave Alliance
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="heg-btn heg-diplo-btn"
                                aria-disabled={!allyEval.accept || undefined}
                                title={
                                  allyEval.accept
                                    ? `Request Formal Alliance (Likely · ${allyEval.reason})`
                                    : `Alliance Blocked: ${allyEval.reason}`
                                }
                                onClick={() => {
                                  if (!allyEval.accept) return;
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "PROPOSE_ALLY",
                                  });
                                }}
                              >
                                {allyEval.accept
                                  ? "Request Ally"
                                  : `Ally · ${allyEval.reason}`}
                              </button>
                            )}

                            <button
                              type="button"
                              className="heg-btn heg-diplo-btn"
                              aria-disabled={isConflict || isAlly || undefined}
                              aria-pressed={!isConflict && !isAlly ? isGuaranteed : undefined}
                              onClick={() => {
                                if (isConflict || isAlly) return;
                                onCommand({
                                  type: "DIPLO_ACTION",
                                  targetNationId: target.id,
                                  action: "GUARANTEE_INDEPENDENCE",
                                });
                              }}
                            >
                              {isGuaranteed && !isAlly ? "End Guarantee" : "Guarantee"}
                            </button>

                            {isSanctioned ? (
                              <button
                                type="button"
                                className="heg-btn heg-diplo-btn"
                                onClick={() =>
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "NORMALIZE",
                                  })
                                }
                              >
                                Lift Sanctions
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="heg-btn heg-diplo-btn"
                                aria-disabled={isAlly || undefined}
                                onClick={() => {
                                  if (isAlly) return;
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "SANCTION_SWIFT",
                                  });
                                }}
                              >
                                Sanction
                              </button>
                            )}

                            {!isAlly && (
                              <button
                                type="button"
                                className="heg-btn heg-diplo-btn heg-diplo-rebels"
                                aria-pressed={isFundingRebels}
                                onClick={() =>
                                  onCommand({
                                    type: "DIPLO_ACTION",
                                    targetNationId: target.id,
                                    action: "FUND_SEPARATISTS",
                                  })
                                }
                              >
                                {isFundingRebels ? "Funding Rebels · Active" : "Fund Rebels"}
                              </button>
                            )}
                          </>
                        );
                      })()}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </aside>

      <button
        type="button"
        className="heg-sidebar-toggle"
        aria-label={collapsed ? "Show command panel" : "Hide command panel"}
        aria-expanded={!collapsed}
        title={collapsed ? "Show panel" : "Hide panel"}
        onClick={toggleCollapsed}
      >
        {collapsed ? (
          <ChevronRight size={15} aria-hidden="true" />
        ) : (
          <ChevronLeft size={15} aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
