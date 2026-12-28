import worldRaw from "./world-2024.json";
import type {
  AIDoctrineArchetype,
  BlocId,
  ChokepointId,
  CyberAbilityId,
  EconomicDoctrine,
  ForeignDoctrine,
  GeoPoint,
  GovernanceDoctrine,
  NationId,
  RegimeType,
  ResourceKey,
  TechDefinition,
  UnitBlueprint,
  UnitType,
} from "../engine/types";

export interface WorldCountryGeometry {
  readonly id: NationId;
  readonly name: string;
  readonly continent: string;
  readonly popM: number;
  readonly gdpB: number;
  readonly labelPos: readonly [number, number];
  readonly bbox: readonly [number, number, number, number]; // [minLon, minLat, maxLon, maxLat]
  readonly polygons: readonly (readonly (readonly (readonly [number, number])[])[])[];
  readonly neighbors: readonly NationId[];
}

export interface WorldCitySeed {
  readonly id: string;
  readonly countryId: NationId;
  readonly name: string;
  readonly lon: number;
  readonly lat: number;
  readonly isCapital: boolean;
  readonly vp: number;
  readonly popM: number;
  readonly baseGdpB: number;
  readonly resources: Readonly<Record<ResourceKey, number>>;
}

export interface WorldChokepointSeed {
  readonly id: ChokepointId;
  readonly name: string;
  readonly lon: number;
  readonly lat: number;
  readonly radiusKm: number;
  readonly globalEngShare: number;
  readonly globalChipShare: number;
  readonly littorals: readonly NationId[];
}

export const WORLD_COUNTRIES = worldRaw.countries as unknown as readonly WorldCountryGeometry[];

/** Cities the raw map leaves out, each carved out of the capital so country totals stay the same. */
const SPLIT_CITIES: readonly WorldCitySeed[] = [
  {
    // Russia's rail hub and headquarters for the southern front. `vp` sets how many units a city can supply.
    id: "RUS_6",
    countryId: "RUS",
    name: "Rostov-on-Don",
    lon: 39.72,
    lat: 47.24,
    isCapital: false,
    vp: 15,
    popM: 1.14,
    baseGdpB: 109,
    resources: { ENG: 4.88, MIN: 3.6, CHIP: 0.53 },
  },
  {
    id: "UKR_3",
    countryId: "UKR",
    name: "Donetsk",
    lon: 37.8,
    lat: 48.0,
    isCapital: false,
    vp: 8,
    popM: 0.9,
    baseGdpB: 6,
    resources: { ENG: 0.4, MIN: 0, CHIP: 0 },
  },
  {
    id: "UKR_4",
    countryId: "UKR",
    name: "Sevastopol",
    lon: 33.6,
    lat: 44.62,
    isCapital: false,
    vp: 8,
    popM: 0.5,
    baseGdpB: 5,
    resources: { ENG: 0.3, MIN: 0, CHIP: 0 },
  },
];

function splitFromCapital(city: WorldCitySeed): WorldCitySeed {
  const parts = SPLIT_CITIES.filter((part) => city.isCapital && part.countryId === city.countryId);
  if (parts.length === 0) return city;
  const minus = (value: number, pick: (part: WorldCitySeed) => number): number =>
    Math.round((value - parts.reduce((sum, part) => sum + pick(part), 0)) * 100) / 100;
  return {
    ...city,
    popM: minus(city.popM, (p) => p.popM),
    baseGdpB: minus(city.baseGdpB, (p) => p.baseGdpB),
    resources: {
      ENG: minus(city.resources.ENG, (p) => p.resources.ENG),
      MIN: minus(city.resources.MIN, (p) => p.resources.MIN),
      CHIP: minus(city.resources.CHIP, (p) => p.resources.CHIP),
    },
  };
}

export const WORLD_CITIES: readonly WorldCitySeed[] = [
  ...(worldRaw.cities as unknown as readonly WorldCitySeed[]).map(splitFromCapital),
  ...SPLIT_CITIES,
];
export const WORLD_CHOKEPOINTS = worldRaw.chokepoints as unknown as readonly WorldChokepointSeed[];

export const COUNTRY_GEOM_BY_ID: Readonly<Record<NationId, WorldCountryGeometry>> = Object.fromEntries(
  WORLD_COUNTRIES.map((c) => [c.id, c]),
);

// All units are physical, positionable map units that AUTOMATICALLY fire/engage enemies within range!
// Zero tedious manual target-clicking micro required.
export const MANEUVER_UNIT_TYPES: readonly UnitType[] = [
  "MECH_ARMOR",
  "SPEC_OPS",
  "CARRIER_GROUP",
  "STRIKE_WING",
  "DRONE_SWARM",
  "SAM_ABM",
  "OTH_RADAR",
  "MISSILE_COMPLEX",
];

export const REGIONAL_SUPPORT_TYPES: readonly UnitType[] = [];

export function isRegionalSupportUnitType(_type: UnitType): boolean {
  void _type;
  return false;
}

// Unit & Regional Support Blueprints
export const UNIT_BLUEPRINTS: Readonly<Record<UnitType, UnitBlueprint>> = {
  MECH_ARMOR: {
    type: "MECH_ARMOR",
    name: "Tank Division",
    shortLabel: "TNK",
    domain: "GROUND",
    costMilIC: 14,
    buildDays: 42,
    manpowerK: 12,
    resourceCost: { ENG: 2, MIN: 4, CHIP: 1 },
    upkeepMilIC: 0.22,
    fuelUse: 1.4,
    speedKmh: 7.5,
    maxHp: 110,
    maxOrg: 100,
    attack: 28,
    defense: 23,
    combatRadiusKm: 95,
    strikeRangeKm: 0,
    sensorKm: 200,
    signature: 0.85,
    frontlineWeight: 1.05,
    footprintKm: 245,
    magazineMax: 0,
    supplyDemand: 5,
  },
  SPEC_OPS: {
    type: "SPEC_OPS",
    name: "Infantry Brigade",
    shortLabel: "INF",
    domain: "GROUND",
    costMilIC: 9,
    buildDays: 27,
    manpowerK: 10,
    resourceCost: { ENG: 0.8, MIN: 2, CHIP: 1 },
    upkeepMilIC: 0.14,
    fuelUse: 0.6,
    speedKmh: 5.0,
    maxHp: 95,
    maxOrg: 115,
    attack: 18,
    defense: 26,
    combatRadiusKm: 85,
    strikeRangeKm: 0,
    sensorKm: 210,
    signature: 0.5,
    frontlineWeight: 0.78,
    footprintKm: 200,
    magazineMax: 0,
    supplyDemand: 3,
  },
  STRIKE_WING: {
    type: "STRIKE_WING",
    name: "Multi-Role Fighter / Strike Wing",
    shortLabel: "AIR",
    domain: "AIR",
    costMilIC: 28,
    buildDays: 66,
    manpowerK: 3,
    resourceCost: { ENG: 3, MIN: 4, CHIP: 6 },
    upkeepMilIC: 0.38,
    fuelUse: 2.4,
    speedKmh: 60,
    maxHp: 85,
    maxOrg: 100,
    attack: 30,
    defense: 20,
    combatRadiusKm: 900, // CAP intercept radius
    strikeRangeKm: 1350, // Precision strike / SEAD radius
    sensorKm: 420,
    signature: 0.48,
    frontlineWeight: 0,
    footprintKm: 0,
    magazineMax: 4,
    supplyDemand: 4,
  },
  DRONE_SWARM: {
    type: "DRONE_SWARM",
    name: "Autonomous Drone Swarm",
    shortLabel: "UAV",
    domain: "AIR",
    costMilIC: 8,
    buildDays: 21,
    manpowerK: 1,
    resourceCost: { ENG: 0.5, MIN: 1.5, CHIP: 3 },
    upkeepMilIC: 0.1,
    fuelUse: 0.4,
    speedKmh: 20,
    maxHp: 45,
    maxOrg: 90,
    attack: 16,
    defense: 10,
    combatRadiusKm: 550,
    strikeRangeKm: 750,
    sensorKm: 280,
    signature: 0.3,
    frontlineWeight: 0,
    footprintKm: 0,
    magazineMax: 6,
    supplyDemand: 1.5,
  },
  CARRIER_GROUP: {
    type: "CARRIER_GROUP",
    name: "Carrier Strike Group (CSG)",
    shortLabel: "CSG",
    domain: "NAVAL",
    costMilIC: 68,
    buildDays: 126,
    manpowerK: 10,
    resourceCost: { ENG: 6, MIN: 12, CHIP: 10 },
    upkeepMilIC: 0.85,
    fuelUse: 3.5,
    speedKmh: 16,
    maxHp: 240,
    maxOrg: 110,
    attack: 36,
    defense: 40,
    combatRadiusKm: 550, // Aegis SAM/ABM dome
    strikeRangeKm: 2000, // VLS Cruise missiles
    sensorKm: 600,
    signature: 0.95,
    frontlineWeight: 0,
    footprintKm: 0,
    magazineMax: 8,
    supplyDemand: 7,
  },
  MISSILE_SUB: {
    type: "MISSILE_SUB",
    name: "Stealth Missile Sub (SSGN/SSBN)",
    shortLabel: "SUB",
    domain: "NAVAL",
    costMilIC: 52,
    buildDays: 102,
    manpowerK: 2,
    resourceCost: { ENG: 4, MIN: 8, CHIP: 9 },
    upkeepMilIC: 0.62,
    fuelUse: 1.2,
    speedKmh: 14,
    maxHp: 95,
    maxOrg: 100,
    attack: 32,
    defense: 22,
    combatRadiusKm: 320,
    strikeRangeKm: 9500, // Cruise (2400km) + SLBM (9500km)
    sensorKm: 280,
    signature: 0.08, // Ultra-stealth until launch datum flash!
    frontlineWeight: 0,
    footprintKm: 0,
    magazineMax: 6,
    supplyDemand: 3,
  },
  SAM_ABM: {
    type: "SAM_ABM",
    name: "SAM Battery",
    shortLabel: "SAM",
    domain: "STRATEGIC",
    costMilIC: 18,
    buildDays: 42,
    manpowerK: 3,
    resourceCost: { ENG: 1, MIN: 3, CHIP: 5 },
    upkeepMilIC: 0.22,
    fuelUse: 0.5,
    speedKmh: 3.6,
    maxHp: 75,
    maxOrg: 100,
    attack: 6,
    defense: 12,
    combatRadiusKm: 260, // Standalone short-range radar & intercept (expands to 620+ km when linked to a stationary Radar!)
    strikeRangeKm: 0,
    sensorKm: 260, // Small built-in radar range
    signature: 0.68,
    frontlineWeight: 0,
    footprintKm: 0,
    magazineMax: 8,
    supplyDemand: 2.5,
  },
  OTH_RADAR: {
    type: "OTH_RADAR",
    name: "Mobile Radar Station",
    shortLabel: "RDR",
    domain: "STRATEGIC",
    costMilIC: 14,
    buildDays: 36,
    manpowerK: 1.5,
    resourceCost: { ENG: 2, MIN: 2, CHIP: 5 },
    upkeepMilIC: 0.16,
    fuelUse: 0.6,
    speedKmh: 1.8, // Very slow crawl when redeploying; OFFLINE while in transit!
    maxHp: 55,
    maxOrg: 100,
    attack: 0,
    defense: 8,
    combatRadiusKm: 800, // IADS link radius to friendly SAM sites
    strikeRangeKm: 0,
    sensorKm: 1750, // Huge long-range visibility & missile tracking when deployed (0 while moving!)
    signature: 0.95,
    frontlineWeight: 0,
    footprintKm: 0,
    magazineMax: 0,
    supplyDemand: 1.5,
  },
  MISSILE_COMPLEX: {
    type: "MISSILE_COMPLEX",
    name: "Mobile SRBM Launcher",
    shortLabel: "SRBM",
    domain: "STRATEGIC",
    costMilIC: 26,
    buildDays: 54,
    manpowerK: 2.5,
    resourceCost: { ENG: 2, MIN: 5, CHIP: 6 },
    upkeepMilIC: 0.34,
    fuelUse: 0.8,
    speedKmh: 3.0, // Mobile TEL truck; auto-fires ballistic missiles at war enemies in range when parked!
    maxHp: 70,
    maxOrg: 100,
    attack: 34,
    defense: 10,
    combatRadiusKm: 0,
    strikeRangeKm: 1350, // Theater SRBM auto-fire range (1,350 km)
    sensorKm: 160,
    signature: 0.55,
    frontlineWeight: 0,
    footprintKm: 0,
    magazineMax: 4,
    supplyDemand: 3.0,
  },
};

// 5 Modern R&D Tracks x 4 Tiers = 20 Generational Hardware Upgrades & Strategic Capabilities
export const TECH_CATALOG: readonly TechDefinition[] = [
  // Track 1: Airframes & Autonomous Drone Warfare
  {
    id: "DRONES_T1",
    track: "DRONES",
    tier: 1,
    name: "FPV Hunter-Killer Swarms",
    costRD: 1050,
    summary: "Upgrades all Drone Swarms with shaped-charge FPV cells and larger launch racks.",
    effects: ["Upgrades all Drone Swarms (+15 HP, +4 Atk, +2 mag)", "Drone build cost -20%"],
  },
  {
    id: "DRONES_T2",
    track: "DRONES",
    tier: 2,
    name: "5th-Gen Stealth Strike Fighters",
    costRD: 2150,
    summary: "Refits Fighter Wings with low-observable airframes and EW-hardened optical seekers.",
    effects: ["Upgrades all Fighter Wings (+20 HP, +7 Atk, -35% radar sig)", "Ignores 50% GPS Jamming"],
  },
  {
    id: "DRONES_T3",
    track: "DRONES",
    tier: 3,
    name: "Loyal Wingman CCA Escorts",
    costRD: 3500,
    summary: "Pairs autonomous wingman jets with every Fighter Wing to absorb SAM fire.",
    effects: ["Upgrades all Fighter Wings (+350 km range, +2 mag)", "First SAM intercept absorbed"],
  },
  {
    id: "DRONES_T4",
    track: "DRONES",
    tier: 4,
    name: "6th-Gen Air Dominance & Swarm Mesh",
    costRD: 5300,
    summary: "Adaptive-cycle stealth fighters and robotic recon platoons across every front.",
    effects: ["Upgrades Fighter Wings (+25 HP, +10 Atk)", "All ground combat & frontline push +25%"],
  },

  // Track 2: Missiles, ABM & Nuclear Warheads
  {
    id: "HYPERSONICS_T1",
    track: "HYPERSONICS",
    tier: 1,
    name: "Hit-to-Kill Terminal ABM",
    costRD: 1120,
    summary: "Upgrades all SAM Batteries with kinetic ballistic missile interceptors.",
    effects: ["Upgrades all SAMs (+20 HP, +2 mag, 600 km Ballistic ABM)", "SRBM reload +20%"],
  },
  {
    id: "HYPERSONICS_T2",
    track: "HYPERSONICS",
    tier: 2,
    name: "Mach-8 Hypersonics & Enrichment",
    costRD: 2250,
    summary: "Maneuvering boost-glide warheads and weapons-grade centrifuge enrichment.",
    effects: ["Strikes fly Mach-8 Hypersonic (-22% enemy ABM)", "Unlocks Nuclear Warhead construction"],
  },
  {
    id: "HYPERSONICS_T3",
    track: "HYPERSONICS",
    tier: 3,
    name: "Exo-Atmospheric Space ABM Shield",
    costRD: 3650,
    summary: "Upgrades SAMs and Carriers with space-intercept midcourse missiles.",
    effects: ["Upgrades SAMs & Ships (+25 HP, 1,250 km ABM dome)", "Midcourse + terminal ABM shots"],
  },
  {
    id: "HYPERSONICS_T4",
    track: "HYPERSONICS",
    tier: 4,
    name: "MIRV Warhead Bus & Decoys",
    costRD: 5600,
    summary: "Multiple independently targetable reentry vehicles with radar penetration decoys.",
    effects: ["Every SRBM & Sub missile splits into 2 warheads + 1 decoy"],
  },

  // Track 3: Radar Arrays, Space Constellation & Cyber Warfare
  {
    id: "CYBER_T1",
    track: "CYBER",
    tier: 1,
    name: "GaN Phased-Array OTH Radar",
    costRD: 1020,
    summary: "Upgrades all Mobile Radar Stations with gallium-nitride long-range arrays.",
    effects: ["Upgrades all Radars (+20 HP, +350 km range)", "Cyber Bandwidth regen +30%"],
  },
  {
    id: "CYBER_T2",
    track: "CYBER",
    tier: 2,
    name: "Stuxnet Virus & Theater Blackout",
    costRD: 2100,
    summary: "Industrial centrifuge/factory malware and regional IADS air-defense grid blackouts.",
    effects: ["Unlocks Stuxnet Sabotage (-55% enemy builds/R&D)", "Unlocks 15d Theater Blackout"],
  },
  {
    id: "CYBER_T3",
    track: "CYBER",
    tier: 3,
    name: "Direct-Ascent ASAT & SAR Recon",
    costRD: 3400,
    summary: "Anti-satellite interceptors destroy rival orbital assets while SAR tracks mobile TELs.",
    effects: ["Unlocks ASAT Satellite Kill-Vehicles", "Recon Satellites +25% bonus"],
  },
  {
    id: "CYBER_T4",
    track: "CYBER",
    tier: 4,
    name: "Zero-Day National Grid Collapse",
    costRD: 5150,
    summary: "Deep SCADA zero-days paralyze an entire war front's radars, SAMs, and logistics.",
    effects: ["Expands Theater Blackout to 950 km & 24 days", "Immune to rival Treasury Heists"],
  },

  // Track 4: Submarines, Fleet & Sovereign AI
  {
    id: "AI_CHIPS_T1",
    track: "AI_CHIPS",
    tier: 1,
    name: "Sub-5nm Military Chip Fabs",
    costRD: 1150,
    summary: "Domestic extreme-ultraviolet lithography and precision munition processors.",
    effects: ["Domestic Chips output +30%", "All Research speed +15%"],
  },
  {
    id: "AI_CHIPS_T2",
    track: "AI_CHIPS",
    tier: 2,
    name: "Pump-Jet Stealth Submarines",
    costRD: 2220,
    summary: "Refits all Submarines with ultra-quiet pump-jets, extra VLS tubes, and networked fire.",
    effects: ["Upgrades all Submarines (+25 HP, +2 mag, +6 Atk, -40% sig)", "Silent SAM remote cueing"],
  },
  {
    id: "AI_CHIPS_T3",
    track: "AI_CHIPS",
    tier: 3,
    name: "Nuclear Supercarriers & Sonar AI",
    costRD: 3600,
    summary: "Upgrades Carrier Groups with electromagnetic launch decks and acoustic sub-hunting AI.",
    effects: ["Upgrades all Ships (+60 HP, +4 mag, +8 Atk/Def)", "ABM +16% & 2x anti-sub detection"],
  },
  {
    id: "AI_CHIPS_T4",
    track: "AI_CHIPS",
    tier: 4,
    name: "Ballistic Super-Subs & War-Room AGI",
    costRD: 5750,
    summary: "Next-gen SSBN fleet and autonomous operational fire-control synthesis.",
    effects: ["Upgrades all Submarines (+35 HP, +2 mag, +10 Atk)", "All reloads +40% & GDP +6%"],
  },

  // Track 5: Armor Generations & Amphibious Projection
  {
    id: "LOGISTICS_T1",
    track: "LOGISTICS",
    tier: 1,
    name: "Gen-3+ Composite Armor & Airlift",
    costRD: 1080,
    summary: "Refits all Tank Divisions with depleted-uranium composite armor and heavy airlift.",
    effects: ["Upgrades all Tanks (+25 HP, +6 Atk, +4 Def)", "Paradrop +500 km & city repair +45%"],
  },
  {
    id: "LOGISTICS_T2",
    track: "LOGISTICS",
    tier: 2,
    name: "Active Protection Armor (Trophy APS)",
    costRD: 2150,
    summary: "Hard-kill radar interceptors on all Tanks and Infantry IFVs defeat missiles & drones.",
    effects: ["Upgrades Tanks & Infantry (+20 HP, +6 Def, +18% speed)", "-30% strike/drone damage"],
  },
  {
    id: "LOGISTICS_T3",
    track: "LOGISTICS",
    tier: 3,
    name: "Amphibious Assault Fleet & Sealift",
    costRD: 3480,
    summary: "Dedicated LHD assault ships and armored landing craft transform overseas invasions.",
    effects: ["Cuts Naval Invasion landing penalty by 75%", "Sea-lift speed +50% & Infantry +25 HP"],
  },
  {
    id: "LOGISTICS_T4",
    track: "LOGISTICS",
    tier: 4,
    name: "Gen-5 Autonomous MBT & Stealth TELs",
    costRD: 5400,
    summary: "Unmanned-turret main battle tanks and camouflaged heavy missile transporters.",
    effects: ["Upgrades all Tanks (+35 HP, +10 Atk)", "Upgrades SRBM Launchers (+40% HP, -28% sig)"],
  },
];

export const TECH_BY_ID: Readonly<Record<string, TechDefinition>> = Object.fromEntries(
  TECH_CATALOG.map((t) => [t.id, t]),
);

export interface CyberAbilitySpec {
  readonly id: CyberAbilityId;
  readonly name: string;
  readonly costBandwidth: number;
  readonly cooldownTicks: number;
  readonly durationTicks: number;
  readonly radiusKm: number;
  readonly minDefcon: 1 | 2 | 3 | 4 | 5;
  readonly requiredTech?: string;
  readonly summary: string;
}

export const CYBER_ABILITIES: Readonly<Record<CyberAbilityId, CyberAbilitySpec>> = {
  SAT_RECON: {
    id: "SAT_RECON",
    name: "Orbital Recon Sweep",
    costBandwidth: 25,
    cooldownTicks: 144, // 18 days
    durationTicks: 96, // 12 days
    radiusKm: 1100,
    minDefcon: 5,
    summary: "12-day focused satellite pass reveals all stealth submarines, SAMs, and launchers in sector.",
  },
  GPS_JAM: {
    id: "GPS_JAM",
    name: "Spectrum & GPS Jamming",
    costBandwidth: 30,
    cooldownTicks: 168, // 21 days
    durationTicks: 96, // 12 days
    radiusKm: 520,
    minDefcon: 5,
    requiredTech: "CYBER_T2",
    summary: "Slows enemy ground units by 45% and degrades enemy drone/cruise accuracy for 12 days.",
  },
  GHOST_SALVO: {
    id: "GHOST_SALVO",
    name: "Ghost Decoy Salvo",
    costBandwidth: 35,
    cooldownTicks: 192, // 24 days
    durationTicks: 48,
    radiusKm: 400,
    minDefcon: 5,
    requiredTech: "CYBER_T2",
    summary: "Injects phantom missile tracks toward target sector to drain enemy SAM magazines.",
  },
  CYBER_BLACKOUT: {
    id: "CYBER_BLACKOUT",
    name: "Theater Grid & IADS Blackout",
    costBandwidth: 45,
    cooldownTicks: 280, // 35 days
    durationTicks: 120, // 15 days
    radiusKm: 650,
    minDefcon: 5,
    requiredTech: "CYBER_T2",
    summary: "Paralyzes an enemy front for 15 days: shuts down Radars & SAMs, slows troops -45%, and disrupts supply.",
  },
};

// Nov 2024 Geopolitical Groupings
export const NATO_MEMBERS = new Set<NationId>([
  "USA", "CAN", "GBR", "FRA", "DEU", "ITA", "ESP", "POL", "TUR", "NOR",
  "DNK", "NLD", "BEL", "PRT", "GRC", "CZE", "HUN", "ROU", "BGR", "SVK",
  "SVN", "HRV", "ALB", "MNE", "MKD", "EST", "LVA", "LTU", "FIN", "SWE",
]);

export const BRICS_CORE = new Set<NationId>(["CHN", "RUS", "IRN", "BLR", "PRK"]);
export const BRICS_MULTIVECTOR = new Set<NationId>(["IND", "BRA", "ZAF", "EGY", "ARE", "ETH", "SAU"]);
export const US_PACIFIC_MIDEAST_PARTNERS = new Set<NationId>(["JPN", "KOR", "TWN", "AUS", "NZL", "PHL", "SGP", "ISR"]);

export const WARHEAD_BUILD_COST_B = 45;
export const WARHEAD_BUILD_MIL_IC = 330;
export const WARHEAD_BUILD_MIN = 14;
export const WARHEAD_BUILD_CHIP = 10;

export const SATELLITE_COST_B = 25;
export const SATELLITE_COST_CHIP = 6;
export const SATELLITE_COST_BW = 20;
export const SATELLITE_MAX_PER_KIND = 3;

// Ready unlocked strategic salvo packages at Nov 2024 start; expanding nuclear stockpiles requires expensive infrastructure & IC!
export const NUCLEAR_ARSENALS_2024: Readonly<Record<NationId, number>> = {
  RUS: 12,
  USA: 10,
  CHN: 6,
  FRA: 4,
  GBR: 4,
  IND: 3,
  PAK: 3,
  ISR: 2,
  PRK: 2,
};

export const MAJOR_POWERS = new Set<NationId>([
  "USA", "CHN", "RUS", "DEU", "GBR", "FRA", "IND", "JPN", "UKR", "ISR", "IRN", "TWN", "POL", "KOR", "TUR", "BRA", "SAU", "PRK",
]);

export const AUTOCRACIES_2024 = new Set<NationId>([
  "CHN", "RUS", "IRN", "PRK", "BLR", "SAU", "ARE", "QAT", "KWT", "OMN", "SYR", "VEN", "CUB",
  "NIC", "MMR", "AFG", "TKM", "UZB", "TJK", "KAZ", "AZE", "EGY", "DZA", "SDN", "ERI", "VNM", "LAO", "KHM",
]);

export const HYBRID_REGIMES_2024 = new Set<NationId>([
  "TUR", "HUN", "SRB", "GEO", "PAK", "NGA", "ETH", "KEN", "THA", "MYS", "SGP", "IRQ", "LBN", "YEM", "LBY", "MAR", "TUN",
]);

export interface NationPresetOverride {
  readonly color: string;
  readonly regimeType?: RegimeType;
  readonly bloc?: BlocId;
  readonly alignX?: number;
  readonly alignY?: number;
  readonly foreignDoctrine?: ForeignDoctrine;
  readonly economicDoctrine?: EconomicDoctrine;
  readonly governanceDoctrine?: GovernanceDoctrine;
  readonly aiArchetype?: AIDoctrineArchetype;
  readonly taxRate?: number;
  readonly interestRate?: number;
  readonly milSpendShare?: number;
  readonly socialSpendShare?: number;
  readonly mobilizationTier?: 0 | 1 | 2 | 3;
  readonly debtRatio?: number;
  readonly reserveCurrencyMod?: number;
  readonly protectedReserveRatio?: number;
  readonly swiftSanctioned?: boolean;
  readonly startingTechs?: readonly string[];
  readonly briefing?: string;
}

export const NATION_OVERRIDES_2024: Readonly<Record<NationId, NationPresetOverride>> = {
  USA: {
    color: "#3b82f6",
    bloc: "WESTERN_NATO",
    alignX: 76,
    alignY: -45, // Post-Nov 2024 transactional "America First" pivot!
    foreignDoctrine: "SOVEREIGN_REALISM",
    economicDoctrine: "ECONOMIC_NATIONALISM",
    governanceDoctrine: "POPULIST_MOBILIZATION",
    aiArchetype: "HEGEMON_EXPEDITIONARY",
    taxRate: 0.22,
    interestRate: 0.0475,
    milSpendShare: 0.034,
    socialSpendShare: 0.18,
    debtRatio: 1.22,
    reserveCurrencyMod: 1.85,
    startingTechs: ["HYPERSONICS_T1", "CYBER_T1", "AI_CHIPS_T1", "LOGISTICS_T1"],
    briefing: "Nov 6, 2024: Donald Trump has won the presidency. Wield dollar hegemony, global carrier groups, tariff shockwaves, and NATO leverage while China eyes Taiwan and war rages in Ukraine.",
  },
  CHN: {
    color: "#dc2626",
    regimeType: "AUTOCRACY",
    bloc: "EURASIAN_BRICS",
    alignX: -82,
    alignY: -35,
    foreignDoctrine: "GREY_ZONE_ASYMMETRIC",
    economicDoctrine: "STATE_INDUSTRIAL_POLICY",
    governanceDoctrine: "TECHNOCRATIC_EMERGENCY",
    aiArchetype: "HEGEMON_EXPEDITIONARY",
    taxRate: 0.26,
    interestRate: 0.031,
    milSpendShare: 0.042,
    socialSpendShare: 0.14,
    debtRatio: 0.84,
    reserveCurrencyMod: 1.35,
    protectedReserveRatio: 0.45,
    startingTechs: ["DRONES_T1", "HYPERSONICS_T1", "HYPERSONICS_T2", "CYBER_T1"],
    briefing: "Command the world's largest industrial base and rare-earth monopoly. Weather the incoming US tariff blitz, expand hypersonic A2/AD umbrellas, and decide Taiwan's fate.",
  },
  RUS: {
    color: "#991b1b",
    regimeType: "AUTOCRACY",
    bloc: "EURASIAN_BRICS",
    alignX: -90,
    alignY: -65,
    foreignDoctrine: "GREY_ZONE_ASYMMETRIC",
    economicDoctrine: "WAR_ECONOMY_MOBILIZATION",
    governanceDoctrine: "MARTIAL_LAW_CENSORSHIP",
    aiArchetype: "FORTRESS_DETERRENCE",
    taxRate: 0.28,
    interestRate: 0.15, // High wartime central bank rate!
    milSpendShare: 0.085,
    socialSpendShare: 0.12,
    mobilizationTier: 2,
    debtRatio: 0.21,
    protectedReserveRatio: 0.72,
    swiftSanctioned: true,
    startingTechs: ["DRONES_T1", "LOGISTICS_T1", "HYPERSONICS_T1", "HYPERSONICS_T2", "CYBER_T1"],
    briefing: "Locked in a high-intensity war economy in Ukraine under SWIFT sanctions, backed by vast energy exports and the world's largest nuclear triad. Exploit Western fractures.",
  },
  UKR: {
    color: "#eab308",
    regimeType: "LIBERAL_DEMOCRACY",
    bloc: "WESTERN_NATO",
    alignX: 82,
    alignY: 65,
    foreignDoctrine: "FORWARD_DETERRENCE",
    economicDoctrine: "WAR_ECONOMY_MOBILIZATION",
    governanceDoctrine: "TECHNOCRATIC_EMERGENCY",
    aiArchetype: "ASYMMETRIC_DENIAL",
    taxRate: 0.30,
    interestRate: 0.13,
    milSpendShare: 0.24,
    socialSpendShare: 0.14,
    mobilizationTier: 2,
    debtRatio: 0.92,
    startingTechs: ["DRONES_T1", "DRONES_T2", "LOGISTICS_T1"],
    briefing: "Hold the eastern frontline with autonomous drone swarms and mobile SAMs as Washington's 2024 political earthquake puts future military aid and ceasefire terms in question.",
  },
  DEU: {
    color: "#64748b",
    bloc: "WESTERN_NATO",
    alignX: 85,
    alignY: 78,
    foreignDoctrine: "MULTILATERAL_COALITION",
    economicDoctrine: "FREE_MARKET_GLOBALISM",
    governanceDoctrine: "OPEN_PLURALISM",
    aiArchetype: "ECONOMIC_TECHNOCRAT",
    milSpendShare: 0.021,
    socialSpendShare: 0.24,
    debtRatio: 0.64,
    reserveCurrencyMod: 1.3,
    startingTechs: ["AI_CHIPS_T1", "LOGISTICS_T1"],
    briefing: "Europe's industrial engine faces energy shocks, US tariff threats, and an urgent NATO burden-sharing ultimatum. Lead an autonomous European Defense Pillar or strike a deal.",
  },
  FRA: {
    color: "#2563eb",
    bloc: "WESTERN_NATO",
    alignX: 80,
    alignY: 62,
    foreignDoctrine: "MULTILATERAL_COALITION",
    economicDoctrine: "STATE_INDUSTRIAL_POLICY",
    governanceDoctrine: "OPEN_PLURALISM",
    aiArchetype: "HEGEMON_EXPEDITIONARY",
    milSpendShare: 0.024,
    socialSpendShare: 0.25,
    debtRatio: 1.11,
    reserveCurrencyMod: 1.3,
    startingTechs: ["HYPERSONICS_T1", "CYBER_T1", "LOGISTICS_T1"],
    briefing: "Armed with an independent nuclear deterrent and expeditionary carrier power, champion European Strategic Autonomy while navigating high sovereign debt at home.",
  },
  GBR: {
    color: "#1d4ed8",
    bloc: "WESTERN_NATO",
    alignX: 84,
    alignY: 55,
    foreignDoctrine: "FORWARD_DETERRENCE",
    economicDoctrine: "FREE_MARKET_GLOBALISM",
    governanceDoctrine: "OPEN_PLURALISM",
    aiArchetype: "HEGEMON_EXPEDITIONARY",
    milSpendShare: 0.025,
    socialSpendShare: 0.21,
    debtRatio: 1.01,
    reserveCurrencyMod: 1.2,
    startingTechs: ["CYBER_T1", "AI_CHIPS_T1", "LOGISTICS_T1"],
    briefing: "Bridge the Atlantic intelligence alliance and European security with SSBN deterrence, blue-water carriers, and offensive cyber capability.",
  },
  POL: {
    color: "#e11d48",
    bloc: "WESTERN_NATO",
    alignX: 88,
    alignY: 50,
    foreignDoctrine: "FORWARD_DETERRENCE",
    economicDoctrine: "STATE_INDUSTRIAL_POLICY",
    governanceDoctrine: "POPULIST_MOBILIZATION",
    aiArchetype: "FORTRESS_DETERRENCE",
    milSpendShare: 0.042,
    socialSpendShare: 0.17,
    debtRatio: 0.52,
    startingTechs: ["DRONES_T1", "HYPERSONICS_T1"],
    briefing: "NATO's heavily armed eastern shield spending over 4% of GDP on armor, rocket artillery, and air defense on the doorstep of Belarus and Kaliningrad.",
  },
  ISR: {
    color: "#38bdf8",
    bloc: "NON_ALIGNED",
    alignX: 68,
    alignY: -30,
    foreignDoctrine: "FORWARD_DETERRENCE",
    economicDoctrine: "STATE_INDUSTRIAL_POLICY",
    governanceDoctrine: "TECHNOCRATIC_EMERGENCY",
    aiArchetype: "FORTRESS_DETERRENCE",
    milSpendShare: 0.068,
    mobilizationTier: 1,
    debtRatio: 0.68,
    startingTechs: ["DRONES_T1", "HYPERSONICS_T1", "HYPERSONICS_T3", "CYBER_T1", "AI_CHIPS_T1"],
    briefing: "Protected by multi-layered Arrow/Iron Dome ABM shields and elite strike wings, confront Iran's regional missile axis amid shifting superpower red lines.",
  },
  IRN: {
    color: "#15803d",
    regimeType: "AUTOCRACY",
    bloc: "EURASIAN_BRICS",
    alignX: -78,
    alignY: -55,
    foreignDoctrine: "GREY_ZONE_ASYMMETRIC",
    economicDoctrine: "ECONOMIC_NATIONALISM",
    governanceDoctrine: "MARTIAL_LAW_CENSORSHIP",
    aiArchetype: "ASYMMETRIC_DENIAL",
    milSpendShare: 0.055,
    debtRatio: 0.36,
    protectedReserveRatio: 0.65,
    swiftSanctioned: true,
    startingTechs: ["DRONES_T1", "HYPERSONICS_T1"],
    briefing: "Leverage drone swarms, theater ballistic missiles, regional proxies, and control over the Strait of Hormuz (21% of world energy) against sanctions and airstrikes.",
  },
  TWN: {
    color: "#14b8a6",
    bloc: "NON_ALIGNED",
    alignX: 74,
    alignY: 45,
    foreignDoctrine: "FORWARD_DETERRENCE",
    economicDoctrine: "STATE_INDUSTRIAL_POLICY",
    governanceDoctrine: "OPEN_PLURALISM",
    aiArchetype: "ASYMMETRIC_DENIAL",
    milSpendShare: 0.028,
    debtRatio: 0.28,
    startingTechs: ["DRONES_T1", "HYPERSONICS_T1", "AI_CHIPS_T1", "AI_CHIPS_T2"],
    briefing: "Guard Hsinchu's Silicon Shield—producing over half the world's advanced semiconductors—with dense coastal SAMs and drone swarms across a 180 km strait.",
  },
  IND: {
    color: "#f97316",
    bloc: "NON_ALIGNED",
    alignX: 8,
    alignY: -25,
    foreignDoctrine: "SOVEREIGN_REALISM",
    economicDoctrine: "STATE_INDUSTRIAL_POLICY",
    governanceDoctrine: "POPULIST_MOBILIZATION",
    aiArchetype: "OPPORTUNIST_REGIONAL",
    milSpendShare: 0.026,
    debtRatio: 0.82,
    startingTechs: ["HYPERSONICS_T1", "CYBER_T1"],
    briefing: "Play multi-vector grand strategy between Washington, Moscow, and Beijing—compounding rapid GDP growth while securing the Himalayas and Indian Ocean.",
  },
  JPN: {
    color: "#f43f5e",
    bloc: "NON_ALIGNED",
    alignX: 78,
    alignY: 58,
    foreignDoctrine: "FORWARD_DETERRENCE",
    economicDoctrine: "STATE_INDUSTRIAL_POLICY",
    aiArchetype: "FORTRESS_DETERRENCE",
    milSpendShare: 0.018,
    debtRatio: 2.1,
    reserveCurrencyMod: 1.45,
    startingTechs: ["HYPERSONICS_T1", "AI_CHIPS_T1", "LOGISTICS_T1"],
    briefing: "High-tech Aegis ABM archipelago rearming rapidly in the shadow of East China Sea and North Korean ballistic threats.",
  },
  KOR: {
    color: "#0ea5e9",
    bloc: "NON_ALIGNED",
    alignX: 76,
    alignY: 45,
    foreignDoctrine: "FORWARD_DETERRENCE",
    aiArchetype: "FORTRESS_DETERRENCE",
    milSpendShare: 0.028,
    debtRatio: 0.54,
    startingTechs: ["DRONES_T1", "HYPERSONICS_T1", "AI_CHIPS_T1"],
  },
  PRK: {
    color: "#7f1d1d",
    regimeType: "AUTOCRACY",
    bloc: "EURASIAN_BRICS",
    alignX: -92,
    alignY: -85,
    foreignDoctrine: "FORWARD_DETERRENCE",
    economicDoctrine: "WAR_ECONOMY_MOBILIZATION",
    governanceDoctrine: "MARTIAL_LAW_CENSORSHIP",
    aiArchetype: "FORTRESS_DETERRENCE",
    milSpendShare: 0.22,
    mobilizationTier: 2,
    protectedReserveRatio: 0.85,
    swiftSanctioned: true,
    startingTechs: ["HYPERSONICS_T1"],
  },
  TUR: {
    color: "#b91c1c",
    regimeType: "HYBRID_POPULIST",
    bloc: "WESTERN_NATO",
    alignX: 25,
    alignY: -45,
    foreignDoctrine: "SOVEREIGN_REALISM",
    aiArchetype: "OPPORTUNIST_REGIONAL",
    milSpendShare: 0.026,
    startingTechs: ["DRONES_T1", "DRONES_T2"],
  },
  BRA: {
    color: "#16a34a",
    bloc: "NON_ALIGNED",
    alignX: -12,
    alignY: 20,
    aiArchetype: "ECONOMIC_TECHNOCRAT",
    milSpendShare: 0.014,
  },
  SAU: {
    color: "#10b981",
    regimeType: "AUTOCRACY",
    bloc: "NON_ALIGNED",
    alignX: 10,
    alignY: -35,
    aiArchetype: "ECONOMIC_TECHNOCRAT",
    milSpendShare: 0.065,
    protectedReserveRatio: 0.4,
  },
};

export const FLASHPOINT_PRESETS: readonly {
  readonly id: NationId;
  readonly tag: string;
  readonly focusPos: GeoPoint;
  readonly zoom: number;
}[] = [
  { id: "USA", tag: "SUPERPOWER // NOV '24 MANDATE", focusPos: { lon: -96, lat: 38 }, zoom: 2.2 },
  { id: "CHN", tag: "SUPERPOWER // INDO-PACIFIC", focusPos: { lon: 112, lat: 32 }, zoom: 2.5 },
  { id: "RUS", tag: "ACTIVE WAR // EURASIAN TRIAD", focusPos: { lon: 45, lat: 53 }, zoom: 2.4 },
  { id: "UKR", tag: "ACTIVE WAR // EASTERN FRONT", focusPos: { lon: 33, lat: 48.5 }, zoom: 4.5 },
  { id: "DEU", tag: "EU CORE // STRATEGIC AUTONOMY", focusPos: { lon: 11, lat: 51 }, zoom: 3.8 },
  { id: "FRA", tag: "EU NUCLEAR // EXPEDITIONARY", focusPos: { lon: 3, lat: 47 }, zoom: 3.6 },
  { id: "GBR", tag: "NORTH ATLANTIC // CARRIER & CYBER", focusPos: { lon: -2, lat: 54 }, zoom: 3.8 },
  { id: "POL", tag: "NATO SHIELD // EASTERN FLANK", focusPos: { lon: 19.5, lat: 52 }, zoom: 4.2 },
  { id: "ISR", tag: "FLASHPOINT // IRON DOME & STRIKE", focusPos: { lon: 35.2, lat: 31.8 }, zoom: 5.2 },
  { id: "IRN", tag: "FLASHPOINT // HORMUZ & MISSILES", focusPos: { lon: 53, lat: 32 }, zoom: 3.6 },
  { id: "TWN", tag: "SILICON SHIELD // HSINCHU FABS", focusPos: { lon: 121, lat: 23.8 }, zoom: 5.5 },
  { id: "IND", tag: "RISING GIANT // MULTI-VECTOR", focusPos: { lon: 79, lat: 22 }, zoom: 2.8 },
];

/** Deterministic muted tactical color palette for all 176 countries. */
const PALETTE = [
  "#475569", "#334155", "#52525b", "#57534e", "#4d7c0f", "#0f766e",
  "#0369a1", "#4338ca", "#6d28d9", "#be185d", "#b45309", "#15803d",
];

export function getCountryColor(id: NationId): string {
  const override = NATION_OVERRIDES_2024[id]?.color;
  if (override) return override;
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return PALETTE[hash % PALETTE.length];
}
