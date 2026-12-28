import { cityResourcesWithoutDeposits } from "../data/resource-deposits";
import type { WORLD_CITIES } from "../data/scenario-2024";
import type { CityState } from "./types";

/** A city as it stands at the start of a campaign, in its own country's hands. */
export function createCity(seed: (typeof WORLD_CITIES)[number]): CityState {
  return {
    id: seed.id,
    countryId: seed.countryId,
    controllerId: seed.countryId,
    name: seed.name,
    pos: { lon: seed.lon, lat: seed.lat },
    isCapital: seed.isCapital,
    vp: seed.vp,
    popM: seed.popM,
    baseGdpB: seed.baseGdpB,
    infraLevel: 1.0,
    nodeHealth: 1.0,
    supplyDamage: 0,
    baseResources: cityResourcesWithoutDeposits(seed.countryId, seed.resources),
    siegeProgress: 0,
    siegeWedgesMask: 0,
    supplyCapacity: seed.isCapital ? 90 : seed.vp * 4.5,
    supplyConnected: 1.0,
    encircled: false,
    nuclearFalloutTicks: 0,
  };
}
