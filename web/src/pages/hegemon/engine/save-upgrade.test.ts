import { describe, expect, it } from "vitest";

import { WORLD_CITIES } from "../data/scenario-2024";
import { hydrateLoadedState } from "./saves";
import { createInitialGameState, startCampaignForPlayer, stepSimulation } from "./simulation";
import type { GameState, ResourceKey } from "./types";

const NEW_CITY_IDS = ["RUS_6", "UKR_3", "UKR_4"];

/** Puts cities that older maps did not have back into their capital. */
function foldNewCities(old: GameState, resourcesOf: (cityId: string) => Record<ResourceKey, number>): void {
  for (const id of NEW_CITY_IDS) {
    const city = old.cities[id];
    const capital = old.cities[`${city.countryId}_0`];
    capital.popM += city.popM;
    capital.baseGdpB += city.baseGdpB;
    for (const key of ["ENG", "MIN", "CHIP"] as const) capital.baseResources[key] += resourcesOf(id)[key];
    delete old.cities[id];
  }
}

/** Rewrites a new campaign into the shape older versions saved. */
function toOldSave(state: GameState): GameState {
  const old = JSON.parse(JSON.stringify(state)) as GameState;
  delete (old as Partial<GameState>).deposits;
  for (const seed of WORLD_CITIES) {
    old.cities[seed.id].baseResources = { ...seed.resources };
    delete old.cities[seed.id].resistance;
    delete old.cities[seed.id].resistanceHolderId;
  }
  foldNewCities(old, (id) => WORLD_CITIES.find((seed) => seed.id === id)!.resources);
  for (const nation of Object.values(old.nations)) {
    for (const record of Object.values(nation.occupations)) Object.assign(record, { compliance: 30 });
    for (const edge of Object.values(nation.relations)) delete edge.tradeDeal;
  }
  Object.assign(old.nations.USA.relations.JPN, { resourcePact: "CHIP" });
  return old;
}

describe("older saves", () => {
  it("gain deposits, keep what was built, lose old pacts and keep running", () => {
    const fresh = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    const old = toOldSave(fresh);
    old.cities.USA_0.baseResources.CHIP += 12;
    old.nations.LBN.alive = false;

    const loaded = hydrateLoadedState(old)!;
    expect(Object.keys(loaded.deposits)).toEqual(Object.keys(fresh.deposits));
    expect(loaded.cities.USA_0.baseResources.CHIP).toBeCloseTo(fresh.cities.USA_0.baseResources.CHIP + 12, 2);
    expect(loaded.cities.RUS_0.baseResources).toEqual(fresh.cities.RUS_0.baseResources);
    expect(loaded.nations.ISR.relations.LBN.stance).toBe("NEUTRAL");
    const json = JSON.stringify(loaded);
    expect(json).not.toContain("compliance");
    expect(json).not.toContain("resourcePact");

    for (let i = 0; i < 16; i++) stepSimulation(loaded, [], true);
    expect(Number.isFinite(loaded.nations.USA.resourceNet.ENG)).toBe(true);
  });

  it("gain the new cities, held by whoever holds the ground, without adding people or income", () => {
    const fresh = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    const beforeDeposits = toOldSave(fresh);
    const withDeposits = JSON.parse(JSON.stringify(fresh)) as GameState;
    foldNewCities(withDeposits, (id) => fresh.cities[id].baseResources);
    Object.values(withDeposits.nations).forEach((nation) => {
      for (const flow of Object.values(nation.resourceFlow ?? {})) delete (flow as { army?: number }).army;
    });

    for (const old of [beforeDeposits, withDeposits]) {
      const loaded = hydrateLoadedState(old)!;
      expect(loaded.cities.UKR_3.controllerId).toBe("RUS");
      expect(loaded.cities.UKR_4.controllerId).toBe("RUS");
      expect(loaded.cities.UKR_3.resistance).toBeGreaterThan(0);
      expect(loaded.cities.RUS_6.controllerId).toBe("RUS");
      for (const id of [...NEW_CITY_IDS, "RUS_0", "UKR_0"]) {
        expect(loaded.cities[id].popM).toBeCloseTo(fresh.cities[id].popM, 2);
        expect(loaded.cities[id].baseResources.ENG).toBeCloseTo(fresh.cities[id].baseResources.ENG, 1);
      }
      stepSimulation(loaded, [], true);
    }
  });

  it("leaves a current save untouched", () => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    const json = JSON.stringify(state);
    expect(JSON.stringify(hydrateLoadedState(JSON.parse(json) as GameState))).toBe(json);
  });
});
