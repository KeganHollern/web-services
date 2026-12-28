import { lookupInitialResistance } from "../data/occupation-affinity";
import { RESOURCE_DEPOSITS } from "../data/resource-deposits";
import { COUNTRY_GEOM_BY_ID } from "../data/scenario-2024";
import { clamp } from "./geo";
import { getEffectiveLandOwnerAtPoint } from "./nav";
import type {
  CityState,
  GameState,
  GeoPoint,
  NationId,
  OccupationLaw,
  OccupationRecord,
  ResourceDepositState,
} from "./types";

/** Resistance falls one point a month, twelve a year. */
export const RESISTANCE_DECAY_PER_DAY = 12 / 365;
/** At or above this, partisans start preparing an armed uprising. */
export const UPRISING_RESISTANCE = 70;
/** A deposit counts like a small town when averaging resistance across a country. */
const DEPOSIT_WEIGHT_POP_M = 0.4;

/** A city or deposit: anything whose income depends on who holds it. */
type HeldSite = Pick<
  CityState | ResourceDepositState,
  "countryId" | "controllerId" | "pos" | "resistance" | "resistanceHolderId"
>;

export function createDeposits(): Record<string, ResourceDepositState> {
  const out: Record<string, ResourceDepositState> = {};
  for (const seed of RESOURCE_DEPOSITS) {
    out[seed.id] = {
      id: seed.id,
      countryId: seed.countryId,
      controllerId: seed.countryId,
      resource: seed.resource,
      name: seed.name,
      pos: { lon: seed.lon, lat: seed.lat },
      amount: seed.amount,
    };
  }
  return out;
}

/** True when this place is under foreign rule. An overlord inside its own puppet is not an occupier. */
export function isOccupiedSite(state: GameState, site: HeldSite): boolean {
  return (
    site.controllerId !== site.countryId &&
    state.nations[site.countryId]?.puppetOf !== site.controllerId
  );
}

/** Resistance a new occupier would meet at one spot, before any time has passed. */
export function getInitialResistance(
  state: GameState,
  occupierId: NationId,
  ownerId: NationId,
  pos: GeoPoint,
): number {
  const occupier = state.nations[occupierId];
  const owner = state.nations[ownerId];
  if (!occupier || !owner) return 78;
  return lookupInitialResistance(occupier, owner, pos.lon, pos.lat);
}

/** Current resistance at a city or deposit, 0..100. Zero for home soil. */
export function getSiteResistance(state: GameState, site: HeldSite): number {
  if (!isOccupiedSite(state, site)) return 0;
  if (site.resistance !== undefined && site.resistanceHolderId === site.controllerId) {
    return site.resistance;
  }
  return getInitialResistance(state, site.controllerId, site.countryId, site.pos);
}

/** Share of a place's income that reaches its holder. 50% resistance pays 50%. */
export function getSiteYield(state: GameState, site: HeldSite): number {
  return 1 - getSiteResistance(state, site) / 100;
}

function syncSite(state: GameState, site: HeldSite): void {
  if (!isOccupiedSite(state, site)) {
    delete site.resistance;
    delete site.resistanceHolderId;
    return;
  }
  if (site.resistance === undefined || site.resistanceHolderId !== site.controllerId) {
    site.resistance = getInitialResistance(state, site.controllerId, site.countryId, site.pos);
    site.resistanceHolderId = site.controllerId;
  }
}

/** Hands each deposit to whoever holds its ground, and starts resistance wherever a holder is new. */
export function syncHeldSites(state: GameState): void {
  for (const deposit of Object.values(state.deposits)) {
    deposit.controllerId =
      getEffectiveLandOwnerAtPoint(state, deposit.pos, deposit.countryId) ?? deposit.countryId;
    syncSite(state, deposit);
  }
  for (const city of Object.values(state.cities)) syncSite(state, city);
}

function forEachHeldSite(
  state: GameState,
  occupierId: NationId,
  ownerId: NationId,
  visit: (site: HeldSite, weight: number) => void,
): void {
  for (const city of Object.values(state.cities)) {
    if (city.countryId === ownerId && city.controllerId === occupierId) {
      visit(city, Math.max(0.1, city.popM));
    }
  }
  for (const deposit of Object.values(state.deposits)) {
    if (deposit.countryId === ownerId && deposit.controllerId === occupierId) {
      visit(deposit, DEPOSIT_WEIGHT_POP_M);
    }
  }
}

/** Average resistance across everything one country holds in another, or null if it holds no site. */
function averageHeldResistance(
  state: GameState,
  occupierId: NationId,
  ownerId: NationId,
): number | null {
  let sum = 0;
  let weight = 0;
  forEachHeldSite(state, occupierId, ownerId, (site, w) => {
    sum += getSiteResistance(state, site) * w;
    weight += w;
  });
  return weight > 0 ? sum / weight : null;
}

/** Returns the occupation record for land held in another country, creating it if needed. */
export function ensureOccupationRecord(
  state: GameState,
  occupierId: NationId,
  ownerId: NationId,
  law: OccupationLaw = "MILITARY_GOVERNOR",
): OccupationRecord | null {
  const occupier = state.nations[occupierId];
  if (!occupier || occupierId === ownerId) return null;
  const existing = occupier.occupations[ownerId];
  if (existing) return existing;

  const label = COUNTRY_GEOM_BY_ID[ownerId]?.labelPos;
  const centre = label ? { lon: label[0], lat: label[1] } : { lon: 0, lat: 0 };
  const record: OccupationRecord = {
    originalOwnerId: ownerId,
    occupierId,
    law,
    resistance:
      averageHeldResistance(state, occupierId, ownerId) ??
      getInitialResistance(state, occupierId, ownerId, centre),
    garrisonFulfillment: 1,
    highResistanceDays: 0,
    inExile: false,
  };
  occupier.occupations[ownerId] = record;
  return record;
}

/** Raises or lowers resistance everywhere one country holds land in another. */
export function adjustOccupationResistance(
  state: GameState,
  occupierId: NationId,
  ownerId: NationId,
  delta: number,
): void {
  const record = state.nations[occupierId]?.occupations[ownerId];
  if (!record) return;
  forEachHeldSite(state, occupierId, ownerId, (site) => {
    site.resistance = clamp(getSiteResistance(state, site) + delta, 0, 100);
    site.resistanceHolderId = occupierId;
  });
  record.resistance =
    averageHeldResistance(state, occupierId, ownerId) ?? clamp(record.resistance + delta, 0, 100);
}

/** One day of settling down. A rival funding separatists turns the monthly drop into a monthly rise. */
export function stepResistance(state: GameState): void {
  const stirred = new Set<NationId>();
  for (const nation of Object.values(state.nations)) {
    if (!nation.alive) continue;
    for (const [peerId, edge] of Object.entries(nation.relations)) {
      if (edge.fundingSeparatists) stirred.add(peerId);
    }
  }
  for (const nation of Object.values(state.nations)) {
    if (!nation.alive) continue;
    const delta = stirred.has(nation.id) ? RESISTANCE_DECAY_PER_DAY : -RESISTANCE_DECAY_PER_DAY;
    for (const ownerId of Object.keys(nation.occupations)) {
      adjustOccupationResistance(state, nation.id, ownerId, delta);
    }
  }
}
