import { beforeEach, describe, expect, it } from "vitest";

import { areHostileOrAtWar, isPartisanFoe } from "./conflict";
import { ensureEdge } from "./diplomacy";
import { stepEventsAndPoliticsDaily } from "./events";
import { getCountryAtPoint, getEffectiveLandOwnerAtPoint } from "./nav";
import { applyGameCommand, createInitialGameState, startCampaignForPlayer, stepSimulation } from "./simulation";
import type { DiploStance, GameState, GeoPoint, NationId, UnitState } from "./types";

const NEAR_VORONEZH = { lon: 39.2, lat: 51.4 };
const NIZHNY = { lon: 44, lat: 56.3 };

function setStance(state: GameState, a: NationId, b: NationId, stance: DiploStance): void {
  ensureEdge(state, a, b).stance = stance;
  ensureEdge(state, b, a).stance = stance;
}

function annexRussia(state: GameState): void {
  setStance(state, "UKR", "RUS", "DECLARED_WAR");
  state.pendingPeaceDeals = [{ id: "peace", victorId: "UKR", loserId: "RUS", warScore: 100, createdDay: state.day }];
  applyGameCommand(state, "UKR", { type: "RESOLVE_PEACE_DEAL", peaceDealId: "peace", settlement: "ANNEX" });
}

describe("partisans after a peace", () => {
  let state: GameState;
  let tank: UnitState;
  let partisans: UnitState;

  const placeUnits = (tankPos: GeoPoint, partisansPos: GeoPoint) => {
    tank.pos = { ...tankPos };
    partisans.pos = { ...partisansPos };
    state.units = { [tank.id]: tank, [partisans.id]: partisans };
  };

  beforeEach(() => {
    state = startCampaignForPlayer(createInitialGameState("UKR"), "UKR");
    state.activeEvents = [];
    tank = Object.values(state.units).find((u) => u.nationId === "UKR" && u.type === "MECH_ARMOR")!;
    tank.waypoints = [];
    partisans = { ...structuredClone(tank), id: "partisans", nationId: "RUS", type: "SPEC_OPS", isInsurgent: true };
    placeUnits({ lon: 36.6, lat: 50.6 }, NEAR_VORONEZH);
  });

  const fight = (ticks: number) => {
    for (let i = 0; i < ticks; i++) stepSimulation(state, [], false);
  };

  it("stay on annexed land and can be hunted down", () => {
    for (const city of Object.values(state.cities)) if (city.countryId === "RUS") city.controllerId = "UKR";
    annexRussia(state);
    expect([state.nations.RUS.alive, areHostileOrAtWar(state, "UKR", "RUS")]).toEqual([false, false]);
    expect(partisans.pos).toEqual(NEAR_VORONEZH);
    expect(isPartisanFoe(state, "UKR", partisans)).toBe(true);

    applyGameCommand(state, "UKR", {
      type: "MOVE_UNITS",
      unitIds: [tank.id],
      waypoints: [partisans.pos],
      posture: "ATTACK",
      targetUnitId: partisans.id,
    });
    fight(48);
    expect(state.units.partisans).toBeUndefined();
    expect(state.units[tank.id]).toBeDefined();
  });

  it("stay where they are when only part of the country is annexed", () => {
    const held = Object.values(state.cities).find((c) => c.countryId === "RUS" && c.name.startsWith("Rostov"))!;
    held.controllerId = "UKR";
    const nearRostov = { lon: held.pos.lon + 0.2, lat: held.pos.lat };
    placeUnits(held.pos, nearRostov);
    setStance(state, "UKR", "RUS", "DECLARED_WAR");
    fight(4);
    const { hp } = partisans;
    annexRussia(state);
    expect(state.nations.RUS.alive).toBe(true);
    expect(getEffectiveLandOwnerAtPoint(state, nearRostov)).toBe("UKR");
    expect(getCountryAtPoint(partisans.pos)).toBe("RUS");
    expect(getEffectiveLandOwnerAtPoint(state, partisans.pos)).toBe("UKR");
    fight(4);
    expect(tank.engagedWithId).toBe("partisans");
    expect(partisans.hp).toBeLessThan(hp);
  });

  it("are ordinary soldiers in their own country, and no concern of a country at peace with it", () => {
    setStance(state, "UKR", "RUS", "NEUTRAL");
    setStance(state, "UKR", "POL", "ALLY");
    setStance(state, "POL", "RUS", "DECLARED_WAR");
    placeUnits(tank.pos, NIZHNY);
    expect(isPartisanFoe(state, "UKR", partisans)).toBe(false);
  });

  it("are fought by the holder's allies, but not by neutrals or their own friends", () => {
    setStance(state, "UKR", "RUS", "NEUTRAL");
    setStance(state, "POL", "UKR", "ALLY");
    setStance(state, "BLR", "RUS", "ALLY");
    placeUnits(tank.pos, { lon: 35, lat: 49 });
    const foes = ["UKR", "POL", "CHN", "BLR", "RUS"].filter((id) => isPartisanFoe(state, id, partisans));
    expect(foes).toEqual(["UKR", "POL"]);
  });

  it("rise in the occupied city even during a truce", () => {
    for (const city of Object.values(state.cities)) if (city.countryId === "RUS") city.controllerId = "UKR";
    annexRussia(state);
    state.units = {};
    state.delayedEvents = [
      {
        triggerDay: state.day,
        eventId: "EVT_PARTISAN_OCCUPATION_UPRISING",
        targetNationId: "UKR",
        context: { occupiedId: "RUS" },
      },
    ];
    state.nations.UKR.occupations.RUS.resistance = 90;
    stepEventsAndPoliticsDaily(state);
    const { uid } = state.activeEvents.find((ev) => ev.eventId === "EVT_PARTISAN_OCCUPATION_UPRISING")!;
    applyGameCommand(state, "UKR", {
      type: "RESOLVE_EVENT",
      eventUid: uid,
      optionId: "OPT_HOLD_DEPOTS_PARTISANS_ERUPT",
    });
    const [rebels] = Object.values(state.units).filter((u) => u.isInsurgent);
    expect(isPartisanFoe(state, "UKR", rebels)).toBe(true);
  });
});
