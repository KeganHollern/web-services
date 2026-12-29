import { describe, expect, it } from "vitest";

import { areAtFullWar } from "./conflict";
import { checkCallAllyToWar, declareWarWithCallToArms, ensureEdge } from "./diplomacy";
import { applyGameCommand, createInitialGameState, startCampaignForPlayer } from "./simulation";
import type { GameState, NationId } from "./types";

const FRIENDS_OF_KYIV: readonly NationId[] = ["POL", "LTU", "LVA", "EST", "FIN", "GBR", "DEU", "FRA", "TUR", "USA", "ITA"];

function campaign(playerId: NationId): GameState {
  const state = startCampaignForPlayer(createInitialGameState(playerId), playerId);
  state.activeEvents = [];
  state.day = 30;
  return state;
}

function signAlliances(state: GameState, callerId: NationId, allies: readonly NationId[], signedDay?: number): void {
  for (const allyId of allies) {
    for (const [from, to] of [
      [callerId, allyId],
      [allyId, callerId],
    ]) {
      const edge = ensureEdge(state, from, to);
      edge.stance = "ALLY";
      edge.relation = 75;
      edge.alliedSinceDay = signedDay;
    }
  }
}

function startWar(state: GameState, attackerId: NationId, targetId: NationId): void {
  declareWarWithCallToArms(state, state.nations[attackerId], state.nations[targetId]);
}

/** Calls every ally again and again until none of them is willing, and returns who came. */
function callEveryone(state: GameState, callerId: NationId, allies: readonly NationId[], enemyId: NationId): NationId[] {
  for (let round = 0; round < allies.length; round++) {
    for (const allyId of allies) {
      state.nations[callerId].politicalPower = 500;
      applyGameCommand(state, callerId, {
        type: "DIPLO_ACTION",
        targetNationId: allyId,
        action: "CALL_TO_ARMS",
        warEnemyId: enemyId,
      });
    }
  }
  return allies.filter((id) => areAtFullWar(state, id, enemyId));
}

describe("calling allies to war", () => {
  it("brings nobody when Ukraine signs alliances and attacks Russia the same day", () => {
    const state = campaign("UKR");
    signAlliances(state, "UKR", FRIENDS_OF_KYIV, state.day);
    startWar(state, "UKR", "RUS");
    expect(callEveryone(state, "UKR", FRIENDS_OF_KYIV, "RUS")).toEqual([]);
    expect(checkCallAllyToWar(state, "UKR", "POL", "RUS").reason).toBe("New alliance");
  });

  it("brings more allies to a war the enemy started, and more again as the alliances settle", () => {
    const countJoining = (starter: NationId, signedDay: number | undefined): number => {
      const state = campaign("UKR");
      startWar(state, starter, starter === "UKR" ? "RUS" : "UKR");
      signAlliances(state, "UKR", FRIENDS_OF_KYIV, signedDay);
      return callEveryone(state, "UKR", FRIENDS_OF_KYIV, "RUS").length;
    };
    const attacking = countJoining("UKR", undefined);
    expect(attacking).toBeGreaterThan(0);
    expect(attacking).toBeLessThan(FRIENDS_OF_KYIV.length / 2);
    const justSigned = countJoining("RUS", 30);
    expect(justSigned).toBeLessThan(FRIENDS_OF_KYIV.length);
    expect(countJoining("RUS", undefined)).toBeGreaterThan(Math.max(attacking, justSigned));
  });

  it("depends on who is fighting: small allies stay out of a nuclear war until a strong one is in it", () => {
    const state = campaign("UKR");
    startWar(state, "RUS", "UKR");
    signAlliances(state, "UKR", FRIENDS_OF_KYIV, state.day - 60);
    expect(checkCallAllyToWar(state, "UKR", "LTU", "RUS").ok).toBe(false);
    expect(callEveryone(state, "UKR", ["USA"], "RUS")).toEqual(["USA"]);
    expect(checkCallAllyToWar(state, "UKR", "LTU", "RUS").ok).toBe(true);
  });

  it("is refused by allies who are worn out or like the enemy, and never by a puppet", () => {
    const state = campaign("RUS");
    startWar(state, "RUS", "UKR");
    const isWilling = () => checkCallAllyToWar(state, "RUS", "BLR", "UKR").ok;
    expect(isWilling()).toBe(true);

    state.nations.BLR.warExhaustion = 60;
    expect(checkCallAllyToWar(state, "RUS", "BLR", "UKR")).toEqual({ ok: false, reason: expect.any(String) });
    state.nations.BLR.warExhaustion = 0;
    ensureEdge(state, "BLR", "UKR").relation = 90;
    expect(isWilling()).toBe(false);

    state.nations.BLR.puppetOf = "RUS";
    expect(isWilling()).toBe(true);
  });

  it("does not make an ally who joins the attacked side an attacker", () => {
    const state = campaign("UKR");
    startWar(state, "RUS", "UKR");
    signAlliances(state, "UKR", ["USA", "POL"]);
    callEveryone(state, "UKR", ["USA", "POL"], "RUS");
    expect(state.nations.USA.relations.RUS.warStartedBy).toBe("RUS");
    expect(state.nations.UKR.relations.RUS.warStartedBy).toBe("RUS");
  });

  it("still works in a save from before wars recorded who started them", () => {
    const state = campaign("RUS");
    startWar(state, "RUS", "UKR");
    for (const [a, b] of [["RUS", "UKR"], ["UKR", "RUS"]]) delete state.nations[a].relations[b].warStartedBy;
    expect(callEveryone(state, "RUS", ["BLR"], "UKR")).toEqual(["BLR"]);
  });
});
