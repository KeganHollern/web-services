import { describe, expect, it } from "vitest";

import { areHostileOrAtWar } from "./conflict";
import { stepEventsAndPoliticsDaily } from "./events";
import { createSeedState } from "./prng";
import { applyGameCommand, createInitialGameState, startCampaignForPlayer } from "./simulation";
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
