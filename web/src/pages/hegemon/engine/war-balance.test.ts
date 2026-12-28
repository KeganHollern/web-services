import { describe, expect, it } from "vitest";

import { computeArmyUse, getCivilianUse } from "./consumption";
import { stepFrontlinesAndSupply } from "./frontline";
import { haversineKm } from "./geo";
import {
  advanceContinuousFrame,
  applyGameCommand,
  createInitialGameState,
  HOURS_PER_TICK,
  startCampaignForPlayer,
  stepSimulation,
  TICKS_PER_DAY,
} from "./simulation";
import { digIn, getExposure, getFireShare, getStrikeExposure, MAX_ENTRENCHMENT } from "./trenches";
import type { GameState, NationId, UnitState } from "./types";
import { spawnUnit } from "./warfare";

function campaign(nationId: NationId): GameState {
  return startCampaignForPlayer(createInitialGameState(nationId), nationId);
}

function brigades(state: GameState, id: NationId): UnitState[] {
  return Object.values(state.units).filter(
    (u) => u.nationId === id && (u.type === "MECH_ARMOR" || u.type === "SPEC_OPS"),
  );
}

function russianShareOfUkraine(state: GameState): number {
  const grid = state.occupationGrids.UKR!;
  let land = 0;
  let held = 0;
  for (let i = 0; i < grid.landMask.length; i++) {
    if (grid.landMask[i] !== 1) continue;
    land += 1;
    if ((grid.weights.RUS?.[i] ?? 0) > 0.5) held += 1;
  }
  return held / land;
}

/** Runs the game the way the page does: the map moves every frame, and each tick only adds the rest. */
function playLiveDays(state: GameState, days: number): void {
  const framesPerTick = 4;
  const frameHours = HOURS_PER_TICK / framesPerTick;
  for (let tick = 0; tick < days * TICKS_PER_DAY; tick++) {
    for (let frame = 0; frame < framesPerTick; frame++) {
      advanceContinuousFrame(state, frameHours, false);
      stepFrontlinesAndSupply(state, frameHours, false);
    }
    stepSimulation(state, [], true, true);
  }
}

describe("what uses up resources", () => {
  it("charges a big economy far more per dollar than a small one", () => {
    expect(getCivilianUse(4000).ENG / 4000).toBeGreaterThan(5 * (getCivilianUse(100).ENG / 100));
  });

  it("makes a large army cost more per unit than a small one, and a fighting one more than an idle one", () => {
    const state = campaign("PRT");
    for (const unit of Object.values(state.units)) if (unit.nationId === "PRT") delete state.units[unit.id];
    state.nations.PRT.regional = { DRONES: 0, PLANES: 0, AIR_DEFENSE: 0, SRBM: 0, srbmAutoFire: true };
    const addTanks = (count: number): void => {
      for (let i = 0; i < count; i++) spawnUnit(state, "PRT", "MECH_ARMOR", { lon: -8, lat: 39.5 }, `Tank ${i}`);
    };
    addTanks(2);
    const small = computeArmyUse(state).PRT.ENG;
    addTanks(18);
    const large = computeArmyUse(state).PRT.ENG;
    expect(large / 20).toBeGreaterThan(3 * (small / 2));

    for (const unit of brigades(state, "PRT")) unit.engagedWithId = "someone";
    expect(computeArmyUse(state).PRT.ENG).toBeCloseTo(large * 3, 5);
  });

  it("does not start small countries in deficit", () => {
    const state = campaign("USA");
    const small = Object.values(state.nations).filter((n) => n.alive && n.gdpB < 300);
    const short = small.filter((n) => Math.min(...Object.values(n.resourceNet)) < -0.5);
    expect(small.length).toBeGreaterThan(80);
    expect(short.length / small.length).toBeLessThan(0.05);
  });
});

describe("trenches", () => {
  it("protect a dug-in unit, less so against an assault", () => {
    const state = campaign("USA");
    const [unit, foe] = brigades(state, "USA");
    Object.assign(unit, { posture: "FRONTLINE", entrenchment: 0 });
    foe.posture = "FRONTLINE";
    const inTheOpen = getExposure(unit, foe);
    unit.entrenchment = MAX_ENTRENCHMENT;
    const dugIn = getExposure(unit, foe);
    foe.posture = "ATTACK";
    expect(dugIn).toBeLessThan(getExposure(unit, foe));
    expect(getExposure(unit, foe)).toBeLessThan(inTheOpen);
    expect(getStrikeExposure(unit)).toBeLessThan(0.5);
    expect(getFireShare(3)).toBeLessThan(getFireShare(1));
  });

  it("are left behind in an attack and dug again once it is over", () => {
    const state = campaign("USA");
    const unit = brigades(state, "USA")[0];
    Object.assign(unit, { posture: "ATTACK", entrenchment: 0.4, engagedWithId: "foe" });
    digIn(unit, 1);
    expect(unit.entrenchment).toBeLessThan(0.4);
    Object.assign(unit, { entrenchment: 0, engagedWithId: undefined });
    digIn(unit, 1);
    expect(unit.posture).toBe("HOLD");
    expect(unit.entrenchment).toBeGreaterThan(0);
  });
});

describe("exhausted units", () => {
  function wornOutTank(): { state: GameState; unit: UnitState; gapKm: () => number } {
    const state = campaign("RUS");
    const unit = Object.values(state.units).find((u) => u.name.startsWith("44th Army Corps"))!;
    unit.org = 5;
    const gapKm = (): number =>
      Math.min(...brigades(state, "UKR").map((foe) => haversineKm(foe.pos, unit.pos)));
    return { state, unit, gapKm };
  }

  it("go where the player sends them, not where a retreat rule wants them", () => {
    const { state, unit } = wornOutTank();
    applyGameCommand(state, "RUS", {
      type: "MOVE_UNITS",
      unitIds: [unit.id],
      waypoints: [{ lon: 37.6, lat: 52.2 }],
      posture: "MOVE",
    });
    const goal = { ...unit.waypoints[unit.waypoints.length - 1] };
    for (let i = 0; i < 24; i++) {
      stepSimulation(state, [], true);
      expect(unit.posture).not.toBe("RETREAT");
      if (unit.waypoints.length > 0) {
        expect(haversineKm(unit.waypoints[unit.waypoints.length - 1], goal)).toBeLessThan(60);
      }
    }
    expect(haversineKm(unit.pos, goal)).toBeLessThan(60);
  }, 30_000);

  it("without orders pull back once, a short way, away from the enemy, and then rest there", () => {
    const { state, unit, gapKm } = wornOutTank();
    const start = { ...unit.pos };
    const startGapKm = gapKm();
    stepSimulation(state, [], true);
    expect(unit.posture).toBe("RETREAT");
    for (let i = 0; i < 16; i++) {
      stepSimulation(state, [], true);
      expect(gapKm()).toBeGreaterThan(startGapKm - 10);
    }
    const rest = { ...unit.pos };
    expect(unit.posture).toBe("HOLD");
    expect(haversineKm(start, rest)).toBeLessThan(230);
    for (let i = 0; i < 24; i++) stepSimulation(state, [], true);
    expect(haversineKm(unit.pos, rest)).toBeLessThan(5);
    expect(unit.isExhausted).toBeUndefined();
  }, 30_000);

  it("can be redirected in the middle of pulling back", () => {
    const { state, unit } = wornOutTank();
    stepSimulation(state, [], true);
    expect(unit.posture).toBe("RETREAT");
    applyGameCommand(state, "RUS", {
      type: "MOVE_UNITS",
      unitIds: [unit.id],
      waypoints: [{ lon: 37.6, lat: 52.2 }],
      posture: "MOVE",
    });
    stepSimulation(state, [], true);
    expect(unit.posture).toBe("MOVE");
  });
});

describe("the war in Ukraine, played live", () => {
  it("resupplies units that ran low", () => {
    const state = campaign("RUS");
    const own = brigades(state, "RUS");
    for (const unit of own) unit.supplyStock = 0.1;
    playLiveDays(state, 2);
    const average = own.reduce((sum, unit) => sum + unit.supplyStock, 0) / own.length;
    expect(average).toBeGreaterThan(0.6);
  });

  it("does not run a Russian player over before they have given an order", { timeout: 60_000 }, () => {
    const state = campaign("RUS");
    const before = russianShareOfUkraine(state);
    playLiveDays(state, 14);
    expect(russianShareOfUkraine(state)).toBeGreaterThan(before * 0.8);
    expect(brigades(state, "RUS").length).toBeGreaterThanOrEqual(10);
  });
});

describe("the war in Ukraine", () => {
  it("starts with Donetsk and Sevastopol in Russian hands and holds its line when nobody intervenes", () => {
    const state = campaign("USA");
    expect(state.cities.UKR_3.controllerId).toBe("RUS");
    expect(state.cities.UKR_4.controllerId).toBe("RUS");
    const share = russianShareOfUkraine(state);
    const before = [brigades(state, "RUS").length, brigades(state, "UKR").length];
    while (state.day < 12) stepSimulation(state, [], true);
    expect(Math.abs(russianShareOfUkraine(state) - share)).toBeLessThan(0.05);
    expect(state.cities.UKR_3.controllerId).toBe("RUS");
    expect(brigades(state, "RUS").length).toBeGreaterThanOrEqual(before[0] - 1);
    expect(brigades(state, "UKR").length).toBeGreaterThanOrEqual(before[1] - 1);
  }, 60_000);

  it("can be broken open by massing brigades on one sector", () => {
    const state = campaign("UKR");
    const target = Object.values(state.units).find((u) => u.name.startsWith("Dnepr Army Grouping"))!;
    const team = brigades(state, "UKR")
      .sort((a, b) => haversineKm(a.pos, target.pos) - haversineKm(b.pos, target.pos))
      .slice(0, 4)
      .map((u) => u.id);
    let isBroken = false;
    while (state.day < 14 && !isBroken) {
      if (state.tick % TICKS_PER_DAY === 0) {
        applyGameCommand(state, "UKR", {
          type: "MOVE_UNITS",
          unitIds: team.filter((id) => state.units[id]),
          waypoints: [{ ...target.pos }],
          posture: "ATTACK",
        });
      }
      stepSimulation(state, [], true);
      const unit = state.units[target.id];
      isBroken = !unit || unit.posture === "RETREAT";
    }
    expect(isBroken).toBe(true);
  }, 60_000);

  it("spreads units over supply cities instead of overloading the nearest one", () => {
    const state = campaign("USA");
    while (state.day < 3) stepSimulation(state, [], true);
    for (const unit of brigades(state, "RUS")) {
      if (haversineKm(unit.pos, state.cities.UKR_3.pos) < 200) expect(unit.supplyStock).toBeGreaterThan(0.6);
    }
  }, 60_000);

  it("rebuilds brigades it has lost", () => {
    const state = campaign("USA");
    for (const unit of brigades(state, "RUS").slice(0, 5)) delete state.units[unit.id];
    while (state.day < 4) stepSimulation(state, [], true);
    expect(state.nations.RUS.productionQueue.some((q) => q.unitType === "MECH_ARMOR" || q.unitType === "SPEC_OPS")).toBe(
      true,
    );
  }, 60_000);
});
