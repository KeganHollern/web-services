import { describe, expect, it } from "vitest";

import { areAtFullWar } from "./conflict";
import { declareWarWithCallToArms, listNationsJoiningTarget } from "./diplomacy";
import { applyGameCommand, createInitialGameState, startCampaignForPlayer } from "./simulation";
import type { ActivePopupEvent, GameCommand, GameState, NationId } from "./types";
import { findWarWarning } from "./war-warning";

function campaign(nationId: NationId): GameState {
  const state = startCampaignForPlayer(createInitialGameState(nationId), nationId);
  state.activeEvents = [];
  return state;
}

function escalate(targetNationId: NationId): GameCommand {
  return { type: "DIPLO_ACTION", targetNationId, action: "DECLARE_WAR" };
}

/** Lets the player and `targetId` skirmish for `days`. */
function skirmish(state: GameState, targetId: NationId, days: number): void {
  applyGameCommand(state, state.playerNationId, {
    type: "DIPLO_ACTION",
    targetNationId: targetId,
    action: "ENTER_PROXY_HOSTILITY",
  });
  state.day += days;
}

function listEnemies(state: GameState, id: NationId): NationId[] {
  return Object.keys(state.nations).filter((other) => areAtFullWar(state, id, other));
}

describe("the warning before a war", () => {
  it("names exactly the countries that then join, whatever shape NATO is in", () => {
    const attackers = ["RUS", "CHN", "USA", "IRN", "BLR", "FJI"];
    const targets = ["POL", "USA", "JPN", "UKR", "RUS", "HUN", "TWN"];
    for (const natoCohesion of [15, 45, 80]) {
      const start = createInitialGameState("USA");
      start.natoCohesion = natoCohesion;
      for (const attackerId of attackers) {
        for (const targetId of targets) {
          if (attackerId === targetId || areAtFullWar(start, attackerId, targetId)) continue;
          const state = structuredClone(start);
          const expected = listNationsJoiningTarget(state, attackerId, targetId);
          expect(state).toEqual(start);

          const before = listEnemies(state, attackerId);
          declareWarWithCallToArms(state, state.nations[attackerId], state.nations[targetId]);
          const joined = listEnemies(state, attackerId).filter((id) => !before.includes(id) && id !== targetId);
          expect(joined.sort(), `${attackerId} against ${targetId}`).toEqual(expected.sort());
        }
      }
    }
  });

  it("comes once the war can start, with the largest economies first", () => {
    const state = campaign("RUS");
    state.natoCohesion = 80;
    skirmish(state, "POL", 5);
    expect(findWarWarning(state, escalate("POL"))).toBeNull();

    state.day += 10;
    const warning = findWarWarning(state, escalate("POL"));
    expect(warning?.targetId).toBe("POL");
    expect(warning?.joiningIds[0]).toBe("USA");
    expect(warning?.joiningIds).toContain("DEU");
    expect(warning?.joiningIds).not.toContain("POL");
  });

  it("stays away when nobody would join, and for orders that start no war", () => {
    const state = campaign("USA");
    skirmish(state, "MEX", 15);
    expect(listNationsJoiningTarget(state, "USA", "MEX")).toEqual([]);
    expect(findWarWarning(state, escalate("MEX"))).toBeNull();
    expect(findWarWarning(state, { type: "DIPLO_ACTION", targetNationId: "MEX", action: "NORMALIZE" })).toBeNull();
  });

  it("also comes before invading a country that defied an ultimatum", () => {
    const state = campaign("RUS");
    state.natoCohesion = 80;
    const popup: ActivePopupEvent = {
      uid: "defied",
      eventId: "DIPLO_ULTIMATUM_DEFIED",
      targetNationId: "RUS",
      counterpartyId: "POL",
      title: "",
      description: "",
      category: "MILITARY",
      urgency: "CRISIS_COUNTDOWN",
      createdDay: state.day,
      expiresDay: state.day + 4,
      defaultOptionId: "BACK_DOWN",
      options: [],
      context: { targetId: "POL" },
    };
    state.activeEvents.push(popup);
    const answer = (optionId: string): GameCommand => ({ type: "RESOLVE_EVENT", eventUid: "defied", optionId });
    expect(findWarWarning(state, answer("LAUNCH_INVASION"))?.joiningIds).toContain("USA");
    expect(findWarWarning(state, answer("BACK_DOWN"))).toBeNull();
  });

  it("also comes before joining the war over Taiwan", () => {
    const state = campaign("USA");
    skirmish(state, "CHN", 15);
    state.nations.CHN.relations.PRK = { ...state.nations.CHN.relations.POL!, stance: "ALLY" };
    state.nations.PRK.credibility = 1;
    state.worldFlags.taiwan_crisis_mode = "INVASION";
    state.activeEvents.push({
      uid: "strait",
      eventId: "EVT_SILICON_SHIELD_RESPONSE",
      targetNationId: "USA",
      title: "",
      description: "",
      category: "MILITARY",
      urgency: "CRISIS_COUNTDOWN",
      createdDay: state.day,
      expiresDay: state.day + 4,
      options: [],
    } as unknown as ActivePopupEvent);
    const command: GameCommand = {
      type: "RESOLVE_EVENT",
      eventUid: "strait",
      optionId: "OPT_SEVENTH_FLEET_ARMED_CONVOY",
    };
    expect(findWarWarning(state, command)?.joiningIds).toContain("PRK");
    state.worldFlags.taiwan_crisis_mode = "QUARANTINE";
    expect(findWarWarning(state, command)).toBeNull();
  });
});
