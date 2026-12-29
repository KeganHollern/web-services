import { describe, expect, it } from "vitest";

import { areAtFullWar, areHostileOrAtWar } from "./conflict";
import { ensureEdge } from "./diplomacy";
import { stepEventsAndPoliticsDaily } from "./events";
import { ensureOccupationGrid, paintRegionForFaction } from "./frontline";
import { createSeedState } from "./prng";
import { applyGameCommand, createInitialGameState, startCampaignForPlayer, stepSimulation } from "./simulation";
import type { GameState, NationId } from "./types";

/** A campaign in which Kyiv has just had to choose between peace and fighting on. */
function kyivDecides(playerId: NationId, seed: number): GameState {
  const state = startCampaignForPlayer(createInitialGameState(playerId), playerId);
  state.activeEvents = [];
  state.rngState = createSeedState(seed);
  state.day = 20;
  state.worldFlags.usa_ukraine_plan = "DMZ_ULTIMATUM";
  state.delayedEvents = [
    { triggerDay: 20, eventId: "EVT_KYIV_EXISTENTIAL_DILEMMA", targetNationId: "UKR" },
  ];
  stepEventsAndPoliticsDaily(state);
  return state;
}

function findOffer(state: GameState) {
  return state.activeEvents.find((ev) => ev.eventId === "DIPLO_PROPOSAL_CEASEFIRE");
}

function kyivOffersPeace(): GameState {
  for (let seed = 1; seed <= 40; seed++) {
    const state = kyivDecides("RUS", seed);
    if (findOffer(state)) return state;
  }
  throw new Error("Kyiv never chose peace");
}

describe("peace with the player", () => {
  it("is never signed for a Russian player, whatever Kyiv decides", () => {
    for (let seed = 1; seed <= 20; seed++) {
      expect(areHostileOrAtWar(kyivDecides("RUS", seed), "RUS", "UKR")).toBe(true);
    }
  });

  it("comes as an offer that ends the war only when accepted", () => {
    for (const [optionId, stillFighting] of [
      ["ACCEPT_CEASEFIRE", false],
      ["DECLINE_CEASEFIRE", true],
    ] as const) {
      const state = kyivOffersPeace();
      applyGameCommand(state, "RUS", { type: "RESOLVE_EVENT", eventUid: findOffer(state)!.uid, optionId });
      expect(findOffer(state)).toBeUndefined();
      expect(areHostileOrAtWar(state, "RUS", "UKR")).toBe(stillFighting);
    }
  });

  it("is not what happens when a player leaves the question unanswered", () => {
    const offered = kyivOffersPeace();
    offered.day = findOffer(offered)!.expiresDay;
    stepEventsAndPoliticsDaily(offered);
    expect(findOffer(offered)).toBeUndefined();
    expect(areHostileOrAtWar(offered, "RUS", "UKR")).toBe(true);

    const asked = kyivDecides("UKR", 1);
    const question = asked.activeEvents.find((ev) => ev.eventId === "EVT_KYIV_EXISTENTIAL_DILEMMA")!;
    asked.day = question.expiresDay;
    stepEventsAndPoliticsDaily(asked);
    expect(asked.activeEvents).not.toContain(question);
    expect(areHostileOrAtWar(asked, "UKR", "RUS")).toBe(true);
  });
});

/** Ukraine and Poland have beaten Russia together. Poland holds most of it, Ukraine the southwest. */
function alliesBeatRussia(playerId: NationId = "UKR"): GameState {
  const state = startCampaignForPlayer(createInitialGameState(playerId), playerId);
  state.activeEvents = [];
  for (const [a, b, stance] of [
    ["UKR", "POL", "ALLY"],
    ["UKR", "RUS", "DECLARED_WAR"],
    ["POL", "RUS", "DECLARED_WAR"],
  ] as const) {
    ensureEdge(state, a, b).stance = stance;
    ensureEdge(state, b, a).stance = stance;
  }
  for (const unit of Object.values(state.units)) if (unit.nationId === "RUS") delete state.units[unit.id];
  const grid = ensureOccupationGrid(state, "RUS")!;
  paintRegionForFaction(grid, "POL", () => true);
  paintRegionForFaction(grid, "UKR", (lon, lat) => lon < 42 && lat < 52);
  for (const city of Object.values(state.cities)) if (city.countryId === "RUS") city.controllerId = "POL";
  return state;
}

function runUntilAsked(state: GameState) {
  for (let i = 0; i < 8; i++) {
    stepSimulation(state, [], false);
    const question = state.activeEvents.find((ev) => ev.eventId === "SURRENDER_TO_ALLY");
    if (question) return question;
  }
  return undefined;
}

describe("a surrender to the player's ally", () => {
  it("does not end the player's war before they agree", () => {
    const state = alliesBeatRussia();
    const question = runUntilAsked(state);
    expect(question).toMatchObject({ targetNationId: "UKR", counterpartyId: "RUS", defaultOptionId: "KEEP_FIGHTING" });
    expect(areAtFullWar(state, "UKR", "RUS")).toBe(true);
    for (let i = 0; i < 8; i++) stepSimulation(state, [], false);
    expect(state.activeEvents.filter((ev) => ev.eventId === "SURRENDER_TO_ALLY")).toHaveLength(1);
  });

  it("ends the war for both when accepted, and everyone keeps or gets back their own land", () => {
    const state = alliesBeatRussia();
    const kharkiv = Object.values(state.cities).find((city) => city.countryId === "UKR" && !city.isCapital)!;
    const moscow = Object.values(state.cities).find((city) => city.countryId === "RUS" && city.isCapital)!;
    kharkiv.controllerId = "RUS";
    const question = runUntilAsked(state)!;
    moscow.controllerId = "UKR";
    applyGameCommand(state, "UKR", {
      type: "RESOLVE_EVENT",
      eventUid: question.uid,
      optionId: "ACCEPT_SURRENDER",
    });
    expect(areHostileOrAtWar(state, "UKR", "RUS")).toBe(false);
    expect(areHostileOrAtWar(state, "POL", "RUS")).toBe(false);
    expect(state.nations.RUS.puppetOf).toBe("POL");
    expect(kharkiv.controllerId).toBe("UKR");
    expect(moscow.controllerId).toBe("UKR");
    expect(state.occupationGrids.RUS.weights.UKR.some((weight) => weight > 0.5)).toBe(true);
  });

  it("changes nothing when declined or left unanswered, and is not asked again at once", () => {
    for (const isAnswered of [true, false]) {
      const state = alliesBeatRussia();
      const question = runUntilAsked(state)!;
      if (isAnswered) {
        applyGameCommand(state, "UKR", {
          type: "RESOLVE_EVENT",
          eventUid: question.uid,
          optionId: "KEEP_FIGHTING",
        });
      } else {
        state.day = question.expiresDay;
        stepEventsAndPoliticsDaily(state);
      }
      expect(runUntilAsked(state)).toBeUndefined();
      expect(areAtFullWar(state, "UKR", "RUS")).toBe(true);
      expect(areAtFullWar(state, "POL", "RUS")).toBe(true);
      expect(state.nations.RUS.puppetOf).toBeUndefined();
    }
  });

  it("goes ahead by itself when the player is not in the war", () => {
    const state = alliesBeatRussia("BRA");
    expect(runUntilAsked(state)).toBeUndefined();
    expect(state.nations.RUS.puppetOf).toBe("POL");
    expect(areHostileOrAtWar(state, "UKR", "RUS")).toBe(false);
  });
});

describe("the player's own victory", () => {
  it("also ends the war for allies who fight a country that becomes the player's puppet", () => {
    const state = alliesBeatRussia();
    state.pendingPeaceDeals.push({ id: "won", victorId: "UKR", loserId: "RUS", warScore: 95, createdDay: state.day });
    applyGameCommand(state, "UKR", { type: "RESOLVE_PEACE_DEAL", peaceDealId: "won", settlement: "PUPPET" });
    expect(state.nations.RUS.puppetOf).toBe("UKR");
    expect(areHostileOrAtWar(state, "POL", "RUS")).toBe(false);
  });
});
