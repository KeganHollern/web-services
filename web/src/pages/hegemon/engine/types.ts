// Core renderer-agnostic & multiplayer-ready types for HEGEMON (Nov 2024 Grand Strategy)

export type NationId = string; // ISO-A3 e.g. 'USA', 'CHN', 'RUS', 'UKR'
export type CityId = string;
export type UnitId = string;
export type StrikeId = string;
export type ChokepointId = string;

export interface GeoPoint {
  readonly lon: number; // [-180, 180]
  readonly lat: number; // [-90, 90]
  readonly altKm?: number; // 0 for surface, >0 for cruise/ballistic trajectories
}

export type ResourceKey = "ENG" | "MIN" | "CHIP";
export type StockpileMode = "HOLD" | "FILL" | "RELEASE";
export type CreditRating = "AAA" | "AA" | "A" | "BBB" | "JUNK";
export type MobilizationTier = 0 | 1 | 2 | 3;

export type UnitDomain = "GROUND" | "AIR" | "NAVAL" | "STRATEGIC";
export type UnitType =
  | "MECH_ARMOR"
  | "SPEC_OPS"
  | "STRIKE_WING"
  | "DRONE_SWARM"
  | "CARRIER_GROUP"
  | "MISSILE_SUB"
  | "SAM_ABM"
  | "OTH_RADAR"
  | "MISSILE_COMPLEX";

export interface UnitBlueprint {
  readonly type: UnitType;
  readonly name: string;
  readonly shortLabel: string;
  readonly domain: UnitDomain;
  readonly costMilIC: number;
  readonly buildDays: number;
  readonly manpowerK: number;
  readonly resourceCost: Readonly<Record<ResourceKey, number>>;
  readonly upkeepMilIC: number;
  readonly fuelUse: number;
  readonly speedKmh: number;
  readonly maxHp: number;
  readonly maxOrg: number;
  readonly attack: number;
  readonly defense: number;
  readonly combatRadiusKm: number;
  readonly strikeRangeKm: number;
  readonly sensorKm: number;
  readonly signature: number; // 0.05..1.0
  readonly frontlineWeight: number; // >0 for GROUND units that paint territory
  readonly footprintKm: number;
  readonly magazineMax: number;
  readonly supplyDemand: number;
  readonly requiredTech?: string;
}

export type AirStance = "CAP" | "STRIKE";

export interface UnitState {
  id: UnitId;
  nationId: NationId;
  type: UnitType;
  name: string;
  pos: GeoPoint;
  headingRad: number;
  hp: number;
  maxHp: number;
  org: number;
  maxOrg: number;
  supplyStock: number; // 0..1
  entrenchment: number; // 0..0.5
  magazine: number;
  magazineMax: number;
  reloadProgress: number; // 0..1
  emcon: boolean; // Radar off for SAM_ABM ambush
  airStance: AirStance;
  revealUntilTick: number; // Launch datum flash or recon reveal
  waypoints: GeoPoint[];
  posture: "HOLD" | "MOVE" | "ATTACK" | "FRONTLINE" | "RETREAT";
  targetUnitId?: UnitId;
  targetCityId?: CityId;
  engagedWithId?: UnitId;
  /** Worn out in combat. It pulls back once by itself, then does what it is told until it has rested. */
  isExhausted?: boolean;
  isInsurgent?: boolean;
  encircled: boolean;
  /** True while a ground/strategic force is embarked on sea-lift transports crossing water. */
  atSea?: boolean;
  /** Remaining 3-hour ticks of amphibious beach-landing disorganization (-45% Atk / -35% Def). */
  amphibiousLandingTicks?: number;
  /** Generational equipment mark unlocked via R&D (1 = base, 2..4 = upgraded hardware). */
  upgradeTier?: number;
}

export interface ProductionQueueItem {
  id: string;
  unitType: UnitType;
  progressIC: number;
  totalIC: number;
  deployCityId: CityId;
}

export type TechTrackId = "DRONES" | "HYPERSONICS" | "CYBER" | "AI_CHIPS" | "LOGISTICS";

export interface TechDefinition {
  readonly id: string;
  readonly track: TechTrackId;
  readonly tier: 1 | 2 | 3 | 4;
  readonly name: string;
  readonly costRD: number;
  readonly summary: string;
  readonly effects: readonly string[];
}

export type CyberAbilityId = "SAT_RECON" | "GPS_JAM" | "GHOST_SALVO" | "CYBER_BLACKOUT";
export type SatelliteKind = "ISR" | "GPS" | "SBIRS";
export type StrategicCyberOpId = "SIPHON_FUNDS" | "STUXNET_SABOTAGE" | "ASAT_STRIKE";

export interface ActiveCyberEffect {
  id: string;
  ability: CyberAbilityId;
  actorId: NationId;
  targetNationId?: NationId;
  center: GeoPoint;
  endPos?: GeoPoint;
  radiusKm: number;
  expiresAtTick: number;
}

export interface StrikeState {
  id: StrikeId;
  actorId: NationId;
  targetNationId: NationId;
  launcherId: UnitId;
  origin: GeoPoint;
  waypoint?: GeoPoint;
  target: GeoPoint;
  currentPos: GeoPoint;
  profile: "CRUISE" | "BALLISTIC" | "HYPERSONIC" | "INTERCEPTOR";
  warhead: "CONVENTIONAL" | "NUCLEAR";
  speedKmh: number;
  apogeeKm: number;
  progress: number; // 0..1
  launchDelayTicks: number; // For synchronized Time-on-Target salvos
  evasion: number;
  isDecoy?: boolean;
  targetStrikeId?: StrikeId; // When profile === 'INTERCEPTOR'
  intercepted?: boolean;
  detonated?: boolean;
}

export interface ImpactMarker {
  id: string;
  pos: GeoPoint;
  kind: "INTERCEPT" | "CONVENTIONAL_HIT" | "NUCLEAR_HIT" | "CITY_CAPTURE";
  createdAtTick: number;
  expiresAtTick: number;
  radiusKm: number;
  label?: string;
}

export type OccupationLaw =
  | "LOCAL_AUTONOMY"
  | "MILITARY_GOVERNOR"
  | "MARTIAL_LAW"
  | "HARSH_EXTRACTION";

export interface OccupationRecord {
  originalOwnerId: NationId;
  occupierId: NationId;
  law: OccupationLaw;
  resistance: number; // 0..100, population-weighted average of the places held
  garrisonFulfillment: number; // 0..1
  highResistanceDays: number;
  inExile: boolean;
}

export type DiploStance =
  | "ALLY"
  | "STRATEGIC_PARTNER"
  | "NEUTRAL"
  | "RIVAL_TARIFFED"
  | "SANCTIONED_EMBARGOED"
  | "PROXY_HOSTILITY"
  | "DECLARED_WAR";

export type CeasefireTerms = "RETAIN_GAINS" | "RESTORE_BORDERS";

export type BlocId = "WESTERN_NATO" | "EURASIAN_BRICS" | "NON_ALIGNED";

/** One side of a signed swap. Amounts are daily income, fixed on the day of signing. */
export interface TradeDeal {
  gives: ResourceKey;
  givesAmount: number;
  gets: ResourceKey;
  getsAmount: number;
  signedDay: number;
}

export interface BilateralEdge {
  stance: DiploStance;
  relation: number; // -100..+100
  threat: number; // 0..100 (how much target fears actor -> stored on observer or directed)
  tariffExtra: number; // 0..1.0
  tradeDeal?: TradeDeal;
  guarantee: boolean;
  advisorTier: 0 | 1 | 2 | 3;
  fundingOpposition: boolean;
  fundingSeparatists: boolean;
  truceUntilTick: number;
  cooldownUntilTick: number;
  conflictStartedDay?: number;
  /** Who declared the war these two are in. */
  warStartedBy?: NationId;
  /** Day the alliance was signed. Missing for alliances from before the campaign. */
  alliedSinceDay?: number;
  frozenBorderChains?: GeoPoint[][];
  frozenOccupiedPolygons?: GeoPoint[][];
}

export type RegimeType = "LIBERAL_DEMOCRACY" | "HYBRID_POPULIST" | "AUTOCRACY";

export type ForeignDoctrine =
  | "SOVEREIGN_REALISM"
  | "FORWARD_DETERRENCE"
  | "MULTILATERAL_COALITION"
  | "GREY_ZONE_ASYMMETRIC";

export type EconomicDoctrine =
  | "FREE_MARKET_GLOBALISM"
  | "ECONOMIC_NATIONALISM"
  | "STATE_INDUSTRIAL_POLICY"
  | "WAR_ECONOMY_MOBILIZATION";

export type GovernanceDoctrine =
  | "OPEN_PLURALISM"
  | "POPULIST_MOBILIZATION"
  | "TECHNOCRATIC_EMERGENCY"
  | "MARTIAL_LAW_CENSORSHIP";

export type AIDoctrineArchetype =
  | "HEGEMON_EXPEDITIONARY"
  | "FORTRESS_DETERRENCE"
  | "ASYMMETRIC_DENIAL"
  | "ECONOMIC_TECHNOCRAT"
  | "OPPORTUNIST_REGIONAL";

export interface CityState {
  id: CityId;
  countryId: NationId; // Core sovereign owner
  controllerId: NationId; // Current actual controller
  name: string;
  pos: GeoPoint;
  isCapital: boolean;
  vp: number;
  popM: number;
  baseGdpB: number;
  infraLevel: number; // 0.5..2.0
  nodeHealth: number; // 0.1..1.0
  supplyDamage: number; // 0..1 from missile/SEAD hits
  baseResources: Record<ResourceKey, number>;
  siegeProgress: number; // 0..1
  siegeAttackerId?: NationId;
  siegeWedgesMask: number; // 6-bit directional encirclement mask
  supplyCapacity: number;
  supplyConnected: number; // 0..1 efficiency to homeland
  encircled: boolean;
  nuclearFalloutTicks: number;
  fortLevel?: number; // 0..3 urban fortifications
  resistance?: number; // 0..100 while held by a foreign country
  resistanceHolderId?: NationId; // whose rule that resistance is against
}

/** A natural oil or mineral site on terrain. Its income goes to whoever holds the ground. */
export interface ResourceDepositState {
  id: string;
  countryId: NationId;
  controllerId: NationId;
  resource: ResourceKey;
  name: string;
  pos: GeoPoint;
  amount: number;
  resistance?: number;
  resistanceHolderId?: NationId;
}

/** Where a nation's daily income of one resource comes from and goes to. */
export interface ResourceFlow {
  home: number; // cities and deposits held
  dealsIn: number;
  dealsOut: number;
  market: number; // bought on the open market
  army: number; // part of the nation's use that goes to its armed forces
}

export type NationModifierStat =
  | "ENG_INCOME"
  | "MIN_INCOME"
  | "CHIP_INCOME"
  | "GROWTH"
  | "MIL_IC"
  | "RD"
  | "BOND_YIELD"
  | "CREDIT_NOTCHES";

/** A lasting effect from an event, applied again by each daily economy pass. */
export interface NationModifier {
  stat: NationModifierStat;
  value: number;
  untilDay?: number; // absent = permanent
}

export interface ChokepointState {
  id: ChokepointId;
  name: string;
  pos: GeoPoint;
  radiusKm: number;
  globalEngShare: number;
  globalChipShare: number;
  littorals: NationId[];
  disruption: number; // 0..1
  blockadedBy?: NationId;
  disruptors?: NationId[];
}

export interface CountryFlagValue {
  value: boolean | number | string;
  setOnDay: number;
  expiresOnDay?: number;
}

export interface NationRegionalArsenal {
  DRONES: number; // Auto regional frontline drone wings (650 km)
  PLANES: number; // Auto regional air cover & bombing wings (1,200 km)
  AIR_DEFENSE: number; // Auto regional SAM/ABM shields (520 km)
  SRBM: number; // Auto regional ballistic/cruise batteries (1,850 km)
  srbmAutoFire: boolean; // Auto-fire regional SRBMs in active wars vs Hold Fire
}

export interface NationState {
  id: NationId;
  name: string;
  continent: string;
  color: string;
  popM: number;
  isMajor: boolean;
  alive: boolean;
  puppetOf?: NationId;

  // Domestic & Regime
  regimeType: RegimeType;
  politicalPower: number; // 0..500
  approval: number; // 0..100
  stability: number; // 0..100
  warExhaustion: number; // 0..100
  regimeCohesion: number; // 0..100
  warSupport: number; // 0..1 (National Unity for capitulation threshold)
  credibility: number; // 0.2..1.2 deterrence reliability
  nextElectionDay: number;

  // Doctrines
  foreignDoctrine: ForeignDoctrine;
  economicDoctrine: EconomicDoctrine;
  governanceDoctrine: GovernanceDoctrine;
  doctrineCooldownUntilDay: number;
  aiArchetype: AIDoctrineArchetype;

  // Diplomacy & Alignment
  bloc: BlocId;
  alignX: number; // -100 (BRICS) .. +100 (NATO)
  alignY: number; // -100 (Transactional) .. +100 (Multilateral)
  relations: Record<NationId, BilateralEdge>; // Sparse: missing peers default to NEUTRAL

  // Macroeconomics & Policy Levers
  gdpB: number;
  gdpGrowthAnnual: number;
  treasuryB: number;
  debtB: number;
  protectedReserveRatio: number; // 0..1 Gold/Vaults immune to SWIFT freeze
  reserveCurrencyMod: number;
  creditRating: CreditRating;
  effectiveYield: number;
  dsi: number;
  inflation: number; // e.g. 0.024 = 2.4%
  dailySurplusB: number;
  dailyMilIC: number;
  dailyRD: number;
  activeUpkeepIC: number;
  garrisonUpkeepIC: number;
  garrisonManpowerReqK: number;
  swiftSanctioned: boolean;

  // Player/AI Policy Controls
  taxRate: number; // 0.10..0.50
  interestRate: number; // 0.00..0.15
  milSpendShare: number; // 0.01..0.35
  socialSpendShare: number; // 0.05..0.30
  rdShareOfMil: number; // 0.10..0.50 split of milSpend between R&D vs IC
  baseTariff: 0 | 0.1 | 0.25 | 0.5;
  mobilizationTier: MobilizationTier;

  // Strategic Resources & Stockpiles
  resourceSupply: Record<ResourceKey, number>;
  resourceDemand: Record<ResourceKey, number>;
  resourceNet: Record<ResourceKey, number>;
  resourceShortage: Record<ResourceKey, number>; // 0..1
  resourceFlow?: Record<ResourceKey, ResourceFlow>;
  stockpile: Record<ResourceKey, number>;
  stockpileCap: Record<ResourceKey, number>;
  stockpileMode: Record<ResourceKey, StockpileMode>;
  manpowerPoolK: number;
  manpowerCapK?: number;
  spawnPoint?: GeoPoint;
  spawnLabel?: string;

  // Tech, Production & Strategic Bandwidth
  researchedTechs: string[];
  activeResearch?: { techId: string; progressRD: number; totalRD: number };
  productionQueue: ProductionQueueItem[];
  warheadQueue?: Array<{ id: string; progressIC: number; totalIC: number }>;
  satellites?: Record<SatelliteKind, number>;
  cyberBandwidth: number; // 0..100
  cyberCooldowns: Partial<Record<CyberAbilityId | StrategicCyberOpId | "SAT_LAUNCH", number>>;
  firewallImmunityUntilTick: number;
  nuclearWarheads: number;
  nuclearAuthorized: boolean;
  defcon?: 1 | 2 | 3 | 4 | 5;
  regional: NationRegionalArsenal;

  // Occupation of foreign countries held by this nation (keyed by occupied countryId)
  occupations: Record<NationId, OccupationRecord>;
  flags: Record<string, CountryFlagValue>;
  modifiers?: NationModifier[];
}

export interface OccupationContourSnapshot {
  occupierId: NationId;
  color: string;
  polygons: GeoPoint[][]; // Smooth Chaikin closed curves in (lon, lat)
  frontlines: GeoPoint[][]; // Interior contested boundary curves
  pockets: GeoPoint[][]; // Encircled disconnected contours
  intensity: number; // 0..1 active combat heat
  /** Set when allies hold this land together: the one with the most of it. */
  sideLeadId?: NationId;
  /** Outline of all the land the allies hold together, kept with the one who has the most of it. */
  sidePolygons?: GeoPoint[][];
}

export interface SerializedOccupationGrid {
  countryId: NationId;
  width: number;
  height: number;
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
  /** Edges of the columns and rows, west to east and south to north. Left out when they are all the same size. */
  lonLines?: number[];
  latLines?: number[];
  landMask: number[]; // 0 or 1
  factions: NationId[];
  weights: Record<NationId, number[]>; // Float weights per cell
  cachedContours: OccupationContourSnapshot[];
  dirty: boolean;
}

export interface EventOptionPreview {
  id: string;
  label: string;
  subtext: string;
  badges: Array<{ text: string; tone: "positive" | "negative" | "warning" | "neutral" }>;
  lockedReason?: string;
}

export interface ActivePopupEvent {
  uid: string;
  eventId: string;
  targetNationId: NationId;
  counterpartyId?: NationId;
  title: string;
  description: string;
  category: "GEOPOLITICS" | "ECONOMY" | "MILITARY" | "DOMESTIC" | "NUCLEAR" | "TECH";
  urgency: "ROUTINE" | "MAJOR" | "CRISIS_COUNTDOWN";
  createdDay: number;
  expiresDay: number;
  defaultOptionId: string;
  options: EventOptionPreview[];
  context?: Record<string, string | number | boolean>;
}

export interface PendingPeaceDeal {
  id: string;
  victorId: NationId;
  loserId: NationId;
  warScore: number;
  createdDay: number;
}

export interface NewsWireItem {
  id: string;
  day: number;
  dateStr: string;
  severity: "WIRE" | "MARKET" | "CONFLICT" | "DEFCON";
  headline: string;
  focusPos?: GeoPoint;
  actorId?: NationId;
}

export interface DelayedEventEntry {
  triggerDay: number;
  eventId: string;
  targetNationId: NationId;
  context?: Record<string, string | number | boolean>;
}

export type MapMode =
  | "POLITICAL"
  | "DIPLOMATIC"
  | "SUPPLY"
  | "STRATCOM"
  | "RESISTANCE"
  | "RESOURCES";

export interface GameState {
  version: 1;
  scenarioId: "NOV_2024";
  tick: number; // 1 tick = 3 game-hours (8 ticks = 1 game-day)
  day: number; // Days since 2024-11-06
  startDateUtcMs: number;
  simTimestampUtcMs: number;
  rngState: [number, number, number, number];
  stateHash: number;

  playerNationId: NationId;
  defcon: 1 | 2 | 3 | 4 | 5;
  globalEscalation: number; // GEI 0..100
  natoCohesion: number; // 0..100 (starts at 68 in Nov 2024)
  spotPrices: Record<ResourceKey, number>;
  priceShocks?: Partial<Record<ResourceKey, number>>; // event multipliers easing back to 1

  nations: Record<NationId, NationState>;
  cities: Record<CityId, CityState>;
  deposits: Record<string, ResourceDepositState>;
  chokepoints: Record<ChokepointId, ChokepointState>;
  units: Record<UnitId, UnitState>;
  strikes: Record<StrikeId, StrikeState>;
  impacts: ImpactMarker[];
  cyberEffects: ActiveCyberEffect[];
  occupationGrids: Record<NationId, SerializedOccupationGrid>;

  activeEvents: ActivePopupEvent[];
  pendingPeaceDeals: PendingPeaceDeal[];
  delayedEvents: DelayedEventEntry[];
  firedOnceGlobal: string[];
  firedOnceCountry: Record<string, number>; // `${nationId}:${eventId}` -> lastDay
  worldFlags: Record<string, boolean | number | string>;
  newsWire: NewsWireItem[];
}

// Deterministic Command Bus (Single-Player & Lockstep Multiplayer Ready)
export type GameCommand =
  | {
      type: "SET_POLICY";
      taxRate?: number;
      interestRate?: number;
      milSpendShare?: number;
      socialSpendShare?: number;
      rdShareOfMil?: number;
      baseTariff?: 0 | 0.1 | 0.25 | 0.5;
      mobilizationTier?: MobilizationTier;
      protectedReserveRatio?: number;
    }
  | { type: "SET_STOCKPILE_MODE"; resource: ResourceKey; mode: StockpileMode }
  | {
      type: "MOVE_UNITS";
      unitIds: UnitId[];
      waypoints: GeoPoint[];
      posture: "MOVE" | "ATTACK" | "FRONTLINE";
      frontlineSpline?: GeoPoint[];
      targetCityId?: CityId;
      targetUnitId?: UnitId;
    }
  | { type: "PARADROP_UNIT"; unitId: UnitId; target: GeoPoint }
  | { type: "TOGGLE_UNIT_MODE"; unitIds: UnitId[]; emcon?: boolean; airStance?: AirStance }
  | {
      type: "LAUNCH_STRIKE";
      launcherIds: UnitId[];
      target: GeoPoint;
      waypoint?: GeoPoint;
      salvoSize: number;
      warhead: "CONVENTIONAL" | "NUCLEAR";
      synchronizeToT?: boolean;
    }
  | { type: "AUTHORIZE_NUCLEAR"; authorized: boolean; plan?: "COUNTER_FORCE" | "COUNTER_VALUE"; targetNationId?: NationId }
  | { type: "SET_REGIONAL_POSTURE"; srbmAutoFire: boolean }
  | { type: "CAST_CYBER"; ability: CyberAbilityId; target: GeoPoint; endPos?: GeoPoint; targetNationId?: NationId }
  | { type: "QUEUE_PRODUCTION"; unitType: UnitType; quantity: number; deployCityId?: CityId }
  | { type: "CANCEL_PRODUCTION"; queueItemId: string }
  | { type: "SET_SPAWN_POINT"; pos: GeoPoint }
  | { type: "BUILD_NUCLEAR_WARHEAD"; quantity?: number }
  | { type: "CANCEL_NUCLEAR_WARHEAD"; itemId?: string }
  | { type: "LAUNCH_SATELLITE"; kind: SatelliteKind }
  | { type: "EXEC_CYBER_OP"; op: StrategicCyberOpId; targetNationId: NationId }
  | { type: "SET_DEFCON"; level: 1 | 2 | 3 | 4 | 5 }
  | { type: "TOGGLE_CHOKEPOINT_DISRUPTION"; chokepointId: ChokepointId; active?: boolean }
  | { type: "BUILD_CITY_INFRA"; cityId: CityId; kind: "INFRA" | "CHIP_FAB" | "ENERGY_HUB" | "FORTIFY" }
  | { type: "START_TECH"; techId: string }
  | {
      type: "DIPLO_ACTION";
      targetNationId: NationId;
      action:
        | "PROPOSE_ALLY"
        | "PROPOSE_PARTNER"
        | "NORMALIZE"
        | "IMPOSE_TARIFF"
        | "SANCTION_SWIFT"
        | "ENTER_PROXY_HOSTILITY"
        | "DEESCALATE_HOSTILITIES"
        | "DECLARE_WAR"
        | "CALL_TO_ARMS"
        | "OFFER_CEASEFIRE"
        | "SEND_VOLUNTEERS"
        | "SEND_ARMS_T1"
        | "SEND_ARMS_T2"
        | "SEND_ARMS_T3"
        | "FUND_OPPOSITION"
        | "FUND_SEPARATISTS"
        | "SIGN_RESOURCE_PACT"
        | "ISSUE_ULTIMATUM"
        | "GUARANTEE_INDEPENDENCE"
        | "DISRUPT_CHOKEPOINT";
      resource?: ResourceKey; // what SIGN_RESOURCE_PACT asks the target for
      chokepointId?: ChokepointId;
      volunteerUnitId?: UnitId;
      warEnemyId?: NationId;
      ceasefireTerms?: CeasefireTerms;
    }
  | { type: "SET_OCCUPATION_LAW"; occupiedNationId: NationId; law: OccupationLaw }
  | {
      type: "RESOLVE_PEACE_DEAL";
      peaceDealId: string;
      settlement: "ANNEX" | "PUPPET" | "REPARATIONS_DMZ" | "CEASEFIRE_FREEZE" | "CONTINUE_WAR";
    }
  | { type: "RESOLVE_EVENT"; eventUid: string; optionId: string }
  | {
      type: "SET_DOCTRINE";
      slot: "FOREIGN" | "ECONOMIC" | "GOVERNANCE";
      value: ForeignDoctrine | EconomicDoctrine | GovernanceDoctrine;
    }
  | {
      type: "EXECUTIVE_DECREE";
      decree:
        | "MEDIA_BLITZ"
        | "CABINET_RESHUFFLE"
        | "NATIONAL_EMERGENCY"
        | "WAR_BONDS"
        | "DRAFT_CALLUP";
    };

export interface StampedCommand {
  readonly id: string;
  readonly tick: number;
  readonly actorNationId: NationId;
  readonly seq: number;
  readonly command: GameCommand;
}

export interface CommandTransport {
  submit(actorNationId: NationId, command: GameCommand): void;
  drainForTick(tick: number): StampedCommand[];
}

// Renderer-Agnostic Snapshot & Viewport Interface (2D Canvas Today -> 3D Three.js Globe Ready)
export interface HudOverlayState {
  readonly isLobby?: boolean;
  readonly mapMode: MapMode;
  readonly inspectedNationId: NationId;
  readonly selectedUnitIds: readonly UnitId[];
  readonly selectedCityId: CityId | null;
  readonly selectedChokepointId: ChokepointId | null;
  readonly hoveredGeo: GeoPoint | null;
  readonly marqueeRect: { x0: number; y0: number; x1: number; y1: number } | null;
  readonly frontlineDrawPoints: readonly GeoPoint[] | null;
  readonly strikeTargeting: {
    active: boolean;
    warhead: "CONVENTIONAL" | "NUCLEAR";
    salvoSize: number;
    waypoint?: GeoPoint;
  } | null;
  readonly cyberTargeting: CyberAbilityId | null;
  readonly paradropUnitId: UnitId | null;
  readonly settingSpawnPoint?: boolean;
  readonly hoveredBorderSpline?: readonly GeoPoint[] | null;
  readonly moveNotice?: {
    readonly text: string;
    readonly pos: GeoPoint;
    readonly untilMs: number;
  } | null;
}

export interface MapViewportRenderer {
  mount(canvas: HTMLCanvasElement): void;
  resize(width: number, height: number, dpr: number): void;
  dispose(): void;
  panTo(target: GeoPoint, zoom?: number): void;
  zoomBy(factor: number, pivotScreenX?: number, pivotScreenY?: number): void;
  panByPixels(dx: number, dy: number): void;
  getCamera(): { centerLon: number; centerLat: number; zoom: number };
  screenToGeo(screenX: number, screenY: number): GeoPoint | null;
  geoToScreen(point: GeoPoint): { x: number; y: number; visible: boolean } | null;
  queryUnitsInScreenRect(state: GameState, x0: number, y0: number, x1: number, y1: number): UnitId[];
  pickAt(
    state: GameState,
    screenX: number,
    screenY: number,
    includeNations?: boolean,
  ):
    | { kind: "UNIT"; id: UnitId }
    | { kind: "CITY"; id: CityId }
    | { kind: "CHOKEPOINT"; id: ChokepointId }
    | { kind: "NATION"; id: NationId }
    | null;
  render(state: GameState, hud: HudOverlayState, nowMs: number): void;
}
