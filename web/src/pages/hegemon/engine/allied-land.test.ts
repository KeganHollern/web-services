import { describe, expect, it } from "vitest";

import { COUNTRY_GEOM_BY_ID } from "../data/scenario-2024";
import {
  ensureOccupationGrid,
  extractSmoothContours,
  groupOccupiersIntoSides,
  paintRegionForFaction,
  stepFrontlinesAndSupply,
} from "./frontline";
import { createInitialGameState, startCampaignForPlayer } from "./simulation";
import type { DiploStance, GameState, NationId, SerializedOccupationGrid } from "./types";

function setStance(state: GameState, a: NationId, b: NationId, stance: DiploStance): void {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ]) {
    state.nations[from].relations[to] = {
      stance,
      relation: stance === "ALLY" ? 80 : -100,
      threat: 0,
      tariffExtra: 0,
      guarantee: false,
      advisorTier: 0,
      fundingOpposition: false,
      fundingSeparatists: false,
      truceUntilTick: 0,
      cooldownUntilTick: 0,
    };
  }
}

/** Germany and Czechia are at war with Poland as allies, with no troops anywhere. */
function invadedPoland(): { state: GameState; grid: SerializedOccupationGrid } {
  const state = startCampaignForPlayer(createInitialGameState("DEU"), "DEU");
  state.units = {};
  setStance(state, "DEU", "CZE", "ALLY");
  for (const id of ["DEU", "CZE"]) setStance(state, id, "POL", "DECLARED_WAR");
  return { state, grid: ensureOccupationGrid(state, "POL")! };
}

function countCells(grid: SerializedOccupationGrid, holder: NationId): number {
  return grid.landMask.filter(
    (land, idx) => land === 1 && grid.factions.every((id) => grid.weights[id][idx] <= grid.weights[holder][idx]),
  ).length;
}

const [midLon, midLat] = COUNTRY_GEOM_BY_ID.POL.labelPos;

describe("land that allies occupy together", () => {
  it("is one side's, unless the occupiers fight each other or are at peace with the owner", () => {
    const { state } = invadedPoland();
    const factions = ["POL", "DEU", "CZE", "SVK"];
    expect(groupOccupiersIntoSides(state, "POL", factions)).toEqual([0, 1, 1, 3]);
    setStance(state, "DEU", "CZE", "DECLARED_WAR");
    expect(groupOccupiersIntoSides(state, "POL", factions)).toEqual([0, 1, 2, 3]);
  });

  it("has a single outline and no front where the allies meet", () => {
    const { state, grid } = invadedPoland();
    // The west is taken, Germany's part north of Czechia's
    paintRegionForFaction(grid, "DEU", (lon, lat) => lon < midLon && lat >= midLat);
    paintRegionForFaction(grid, "CZE", (lon, lat) => lon < midLon && lat < midLat);
    const contours = extractSmoothContours(state, grid);
    const parts = contours.filter(({ occupierId }) => occupierId !== "POL");
    expect(parts.map(({ occupierId }) => occupierId).sort()).toEqual(["CZE", "DEU"]);
    expect(new Set(parts.map(({ sideLeadId }) => sideLeadId)).size).toBe(1);
    expect(parts.filter(({ sidePolygons }) => sidePolygons?.length)).toHaveLength(1);

    const cellWidth = (grid.maxLon - grid.minLon) / grid.width;
    for (const { frontlines } of parts) {
      const points = frontlines.flat();
      expect(points.length).toBeGreaterThan(4);
      for (const { lon } of points) expect(Math.abs(lon - midLon)).toBeLessThan(cellWidth * 2.5);
    }

    paintRegionForFaction(grid, "DEU", (lon) => lon >= midLon);
    expect(extractSmoothContours(state, grid).flatMap(({ frontlines }) => frontlines)).toEqual([]);
  });

  it("does have a front where the occupiers fight each other", () => {
    const { state, grid } = invadedPoland();
    setStance(state, "DEU", "CZE", "DECLARED_WAR");
    paintRegionForFaction(grid, "DEU", (_, lat) => lat >= midLat);
    paintRegionForFaction(grid, "CZE", (_, lat) => lat < midLat);
    const contours = extractSmoothContours(state, grid);
    expect(contours.flatMap(({ frontlines }) => frontlines).length).toBeGreaterThan(0);
    expect(contours.every(({ sideLeadId }) => sideLeadId === undefined)).toBe(true);
  });

  it("takes in a cut-off pocket from all sides instead of giving it to one ally", () => {
    const { state, grid } = invadedPoland();
    for (const city of Object.values(state.cities)) if (city.countryId === "POL") city.controllerId = "DEU";
    const isPocket = (lon: number, lat: number) => Math.hypot(lon - midLon, (lat - midLat) * 1.6) < 1.6;
    paintRegionForFaction(grid, "DEU", (lon, lat) => lon < midLon && !isPocket(lon, lat));
    paintRegionForFaction(grid, "CZE", (lon, lat) => lon >= midLon && !isPocket(lon, lat));
    const before = { DEU: countCells(grid, "DEU"), CZE: countCells(grid, "CZE"), POL: countCells(grid, "POL") };
    expect(before.POL).toBeGreaterThan(8);

    for (let hour = 0; hour < 24 * 30 && countCells(grid, "POL") > 0; hour += 3) {
      state.tick += 1;
      stepFrontlinesAndSupply(state, 3);
    }
    expect(countCells(grid, "POL")).toBe(0);
    expect(countCells(grid, "DEU")).toBeGreaterThan(before.DEU);
    expect(countCells(grid, "CZE")).toBeGreaterThan(before.CZE);
  });
});
