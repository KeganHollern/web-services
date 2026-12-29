import { describe, expect, it } from "vitest";

import {
  BORDER_SKIRMISH_MAX_DEPTH_KM,
  getStaticBorderConflictChains,
  minDistanceToChainsKm,
} from "./conflict";
import { ensureOccupationGrid, getCoreLandHeldRatio, paintRegionForFaction, stepFrontlinesAndSupply } from "./frontline";
import { getGridLines, isFinelyDivided, layGridLines } from "./grid-lines";
import { getEffectiveLandOwnerAtPoint } from "./nav";
import { createInitialGameState, startCampaignForPlayer } from "./simulation";
import type { GameState, GeoPoint } from "./types";

/** Ukraine in border hostilities with Russia, with tanks at `spots` and no other troops anywhere. */
function ukraineWithTanksAt(spots: readonly GeoPoint[]): GameState {
  const state = startCampaignForPlayer(createInitialGameState("UKR"), "UKR");
  const tank = Object.values(state.units).find((u) => u.nationId === "UKR" && u.type === "MECH_ARMOR")!;
  state.units = {};
  spots.forEach((pos, i) => {
    const id = `tank${i}`;
    state.units[id] = { ...structuredClone(tank), id, pos, waypoints: [], hp: tank.maxHp, org: tank.maxOrg };
  });
  return state;
}

function fight(state: GameState, hours: number): void {
  for (let i = 0; i < hours; i++) {
    for (const unit of Object.values(state.units)) unit.supplyStock = 1;
    stepFrontlinesAndSupply(state, 1);
  }
}

const NEAR_BELGOROD = [
  { lon: 36.2, lat: 50.9 },
  { lon: 37.6, lat: 50.7 },
  { lon: 39.0, lat: 50.4 },
];

describe("the front during hostilities", () => {
  it("runs along the maximum ground line inside a country as large as Russia", () => {
    const state = ukraineWithTanksAt(NEAR_BELGOROD);
    fight(state, 72);
    const { cachedContours } = state.occupationGrids.RUS;
    const front = cachedContours.filter((c) => c.occupierId === "UKR").flatMap((c) => c.frontlines.flat());
    const border = getStaticBorderConflictChains(state, "UKR", "RUS");
    const depths = front.map((pt) => minDistanceToChainsKm(pt, border));

    expect(front.length).toBeGreaterThan(40);
    expect(Math.max(...depths)).toBeLessThan(BORDER_SKIRMISH_MAX_DEPTH_KM + 20);
    const onTheLine = depths.filter((km) => Math.abs(km - BORDER_SKIRMISH_MAX_DEPTH_KM) < 20);
    expect(onTheLine.length / depths.length).toBeGreaterThan(0.5);
  });

  it("does not lay out new squares while the ones there still fit", () => {
    const state = ukraineWithTanksAt(NEAR_BELGOROD);
    fight(state, 2);
    const grid = state.occupationGrids.RUS;
    expect(grid.lonLines).toBeDefined();
    expect(grid.width * grid.height).toBeLessThanOrEqual(6500);
    state.units.tank0.pos = { lon: 36.8, lat: 51.2 };
    fight(state, 2);
    expect(state.occupationGrids.RUS).toBe(grid);
  });

  it("keeps the land already held when the fighting moves elsewhere", () => {
    const state = ukraineWithTanksAt([]);
    // As in a save from before large countries had squares of different sizes
    const before = ensureOccupationGrid(state, "RUS")!;
    paintRegionForFaction(before, "UKR", (lon, lat) => lon > 36 && lon < 48 && lat > 50 && lat < 57);
    const lost = 1 - getCoreLandHeldRatio(state, "RUS");
    const [kursk, voronezh, omsk] = [
      { lon: 39.5, lat: 54.5 },
      { lon: 42, lat: 52 },
      { lon: 73, lat: 55 },
    ];
    expect(getEffectiveLandOwnerAtPoint(state, voronezh)).toBe("UKR");

    state.units = ukraineWithTanksAt([{ lon: 60, lat: 56 }]).units;
    fight(state, 1);
    const after = state.occupationGrids.RUS;
    expect(after).not.toBe(before);
    expect(getEffectiveLandOwnerAtPoint(state, kursk)).toBe("UKR");
    expect(getEffectiveLandOwnerAtPoint(state, voronezh)).toBe("UKR");
    expect(getEffectiveLandOwnerAtPoint(state, omsk)).toBe("RUS");
    expect((1 - getCoreLandHeldRatio(state, "RUS")) / lost).toBeCloseTo(1, 1);
    expect(lost).toBeGreaterThan(0.02);
  });

  it("keeps the land already held when Kaliningrad is attacked as well", () => {
    const state = ukraineWithTanksAt(NEAR_BELGOROD);
    fight(state, 24);
    const belgorod = { lon: 37.6, lat: 50.7 };
    expect(getEffectiveLandOwnerAtPoint(state, belgorod)).toBe("UKR");
    const westernEdge = state.occupationGrids.RUS.minLon;

    state.units.tank2.pos = { lon: 21.2, lat: 54.7 };
    fight(state, 24);
    const grid = state.occupationGrids.RUS;
    expect(grid.minLon).toBeLessThan(westernEdge);
    expect(grid.landMask.length).toBe(grid.width * grid.height);
    expect(isFinelyDivided(grid.lonLines, 21, 21.5)).toBe(true);
    expect(getEffectiveLandOwnerAtPoint(state, belgorod)).toBe("UKR");
  });

  it("leaves small countries with squares of one size", () => {
    const state = ukraineWithTanksAt([{ lon: 38.4, lat: 48.6 }]);
    fight(state, 4);
    expect(state.occupationGrids.UKR.lonLines).toBeUndefined();
  });
});

describe("grid lines", () => {
  it("are close together only where they need to be", () => {
    const lines = layGridLines(0, 100, [[40, 50]], 1, 10);
    expect(lines[0]).toBe(0);
    expect(lines[lines.length - 1]).toBe(100);
    expect(isFinelyDivided(lines, 40, 50)).toBe(true);
    expect(isFinelyDivided(lines, 30, 50)).toBe(false);
    expect(lines.length).toBe(1 + 4 + 10 + 5);
  });

  it("find the square of a place whether or not all squares are the same size", () => {
    const state = ukraineWithTanksAt(NEAR_BELGOROD);
    fight(state, 1);
    for (const grid of [state.occupationGrids.UKR, state.occupationGrids.RUS]) {
      const lines = getGridLines(grid);
      for (let x = -1; x <= grid.width; x++) expect(lines.colAt(lines.lonOf(x))).toBe(x);
      for (let y = -1; y <= grid.height; y++) expect(lines.rowAt(lines.latOf(y))).toBe(y);
    }
  });
});
