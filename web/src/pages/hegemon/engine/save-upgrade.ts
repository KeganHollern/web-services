import { cityResourcesWithoutDeposits } from "../data/resource-deposits";
import { WORLD_CITIES } from "../data/scenario-2024";
import { createCity } from "./cities";
import { closeConflictsOfEliminatedNation } from "./conflict";
import { getEffectiveLandOwnerAtPoint } from "./nav";
import { createDeposits, ensureOccupationRecord, syncHeldSites } from "./occupation";
import type { BilateralEdge, GameState, OccupationRecord } from "./types";

type OldEdge = BilateralEdge & { resourcePact?: unknown };
type OldOccupation = OccupationRecord & { compliance?: number };

const CITY_SEEDS = new Map(WORLD_CITIES.map((city) => [city.id, city]));

/** Brings a campaign saved by an earlier version up to today's rules. A current save is left as it is. */
export function upgradeSave(state: GameState): void {
  const isBeforeDeposits = !state.deposits;
  const hasNewCities = addMissingCities(state, isBeforeDeposits);
  if (isBeforeDeposits) addDeposits(state);
  for (const nation of Object.values(state.nations)) {
    // Recounted at the next daily update
    if (nation.resourceFlow && nation.resourceFlow.ENG.army === undefined) delete nation.resourceFlow;
  }
  if (!isBeforeDeposits && !hasNewCities) return;

  syncHeldSites(state);
  for (const site of [...Object.values(state.cities), ...Object.values(state.deposits)]) {
    if (site.resistance !== undefined) ensureOccupationRecord(state, site.controllerId, site.countryId);
  }
}

/** Cities added to the map since the save take their people, economy and industry out of their capital. */
function addMissingCities(state: GameState, isBeforeDeposits: boolean): boolean {
  let hasAdded = false;
  for (const seed of WORLD_CITIES) {
    const capital = Object.values(state.cities).find((c) => c.isCapital && c.id.startsWith(`${seed.countryId}_`));
    if (state.cities[seed.id] || !capital) continue;
    const city = createCity(seed);
    city.countryId = capital.countryId;
    city.controllerId = getEffectiveLandOwnerAtPoint(state, city.pos) ?? capital.controllerId;
    const moved = isBeforeDeposits ? seed.resources : city.baseResources;
    capital.popM = Math.max(0.1, capital.popM - seed.popM);
    capital.baseGdpB = Math.max(1, capital.baseGdpB - seed.baseGdpB);
    for (const key of ["ENG", "MIN", "CHIP"] as const) {
      capital.baseResources[key] = Math.max(0, Math.round((capital.baseResources[key] - moved[key]) * 100) / 100);
    }
    if (isBeforeDeposits) city.baseResources = { ...seed.resources };
    state.cities[seed.id] = city;
    hasAdded = true;
  }
  return hasAdded;
}

/** Saves from before oil fields, mines, trade deals and lasting resistance. What the player built in a city is kept. */
function addDeposits(state: GameState): void {
  state.deposits = createDeposits();

  for (const city of Object.values(state.cities)) {
    const seed = CITY_SEEDS.get(city.id);
    if (!seed) continue;
    const today = cityResourcesWithoutDeposits(seed.countryId, seed.resources);
    for (const key of ["ENG", "CHIP"] as const) {
      const built = Math.max(0, city.baseResources[key] - seed.resources[key]);
      city.baseResources[key] = Math.round((today[key] + built) * 100) / 100;
    }
    city.baseResources.MIN = 0;
  }

  for (const nation of Object.values(state.nations)) {
    if (!nation.alive) closeConflictsOfEliminatedNation(state, nation.id);
    for (const record of Object.values(nation.occupations) as OldOccupation[]) delete record.compliance;
    // Old pacts paid both sides for nothing, so they lapse rather than turn into deals nobody agreed to
    for (const edge of Object.values(nation.relations) as OldEdge[]) delete edge.resourcePact;
  }
}
