import { describe, expect, it } from "vitest";

import { RESOURCE_DEPOSITS } from "../data/resource-deposits";
import { evaluateTradeDeals } from "./ai-trade";
import { areAtFullWar, areInHostilities } from "./conflict";
import { stepDailyDiplomacyAndOccupation } from "./diplomacy";
import { computeNationManpowerCapK, stepDailyEconomy } from "./economy";
import { ensureOccupationGrid, paintRegionForFaction } from "./frontline";
import { addNationModifier } from "./modifiers";
import { getCountryAtPoint } from "./nav";
import {
  ensureOccupationRecord,
  getInitialResistance,
  getSiteResistance,
  getSiteYield,
  stepResistance,
  syncHeldSites,
} from "./occupation";
import { applyGameCommand, createInitialGameState, startCampaignForPlayer } from "./simulation";
import {
  breakTradeDeal,
  getTradeOffer,
  imposeTribute,
  pruneTradeDeals,
  quoteTradeDeal,
  signTradeDeal,
} from "./trade";
import type { GameState, NationId, ResourceKey } from "./types";

function campaign(nationId: NationId): GameState {
  return startCampaignForPlayer(createInitialGameState(nationId), nationId);
}

/** Gives a country a known daily balance, so offers do not depend on the 2024 numbers. */
function setNet(state: GameState, id: NationId, net: Record<ResourceKey, number>): void {
  state.nations[id].resourceNet = { ...net };
}

function befriend(state: GameState, a: NationId, b: NationId): void {
  state.nations[a].relations[b].relation = 80;
  state.nations[b].relations[a].relation = 80;
  state.nations[a].relations[b].stance = "STRATEGIC_PARTNER";
  state.nations[b].relations[a].stance = "STRATEGIC_PARTNER";
}

/** Germany has chips to spare, Poland has minerals. */
function germanyAndPoland(player: NationId = "DEU"): GameState {
  const state = campaign(player);
  setNet(state, "DEU", { ENG: -10, MIN: -10, CHIP: 20 });
  setNet(state, "POL", { ENG: -1, MIN: 16, CHIP: -1 });
  ensureEdges(state, "DEU", "POL");
  befriend(state, "DEU", "POL");
  return state;
}

function ensureEdges(state: GameState, a: NationId, b: NationId): void {
  expect(state.nations[a].relations[b]).toBeDefined();
  expect(state.nations[b].relations[a]).toBeDefined();
}

function occupyWholeCountry(state: GameState, occupier: NationId, owner: NationId): void {
  for (const city of Object.values(state.cities)) {
    if (city.countryId === owner) city.controllerId = occupier;
  }
  const grid = ensureOccupationGrid(state, owner)!;
  paintRegionForFaction(grid, occupier, () => true);
  syncHeldSites(state);
  ensureOccupationRecord(state, occupier, owner);
}

describe("trade deals", () => {
  it("swaps the top surplus of each side and moves income, not stockpiles", () => {
    const state = germanyAndPoland();
    const stock = { ...state.nations.DEU.stockpile };
    applyGameCommand(state, "DEU", {
      type: "DIPLO_ACTION",
      targetNationId: "POL",
      action: "SIGN_RESOURCE_PACT",
    });
    const deal = state.nations.DEU.relations.POL.tradeDeal!;
    expect(deal.gives).toBe("CHIP");
    expect(deal.gets).toBe("MIN");
    expect(state.nations.DEU.resourceNet.MIN).toBeCloseTo(-10 + deal.getsAmount, 1);
    expect(state.nations.DEU.resourceNet.CHIP).toBeCloseTo(20 - deal.givesAmount, 1);
    expect(state.nations.POL.resourceNet.MIN).toBeCloseTo(16 - deal.getsAmount, 1);
    expect(state.nations.POL.resourceNet.MIN).toBeGreaterThan(0);
    expect(state.nations.POL.resourceNet.CHIP).toBeCloseTo(-1 + deal.givesAmount, 1);
    expect(state.nations.DEU.stockpile).toEqual(stock);
  });

  it("swaps for the resource that was asked for, not only the seller's largest surplus", () => {
    const state = germanyAndPoland();
    setNet(state, "DEU", { ENG: 30, MIN: -10, CHIP: 8 });
    setNet(state, "POL", { ENG: 40, MIN: 12, CHIP: 0.4 });
    // Both are awash in oil, which used to block every deal between them
    expect(quoteTradeDeal(state, "DEU", "POL", "MIN")).toMatchObject({
      ok: true,
      gives: { resource: "ENG" },
      gets: { resource: "MIN" },
    });
    expect(quoteTradeDeal(state, "DEU", "POL", "ENG")).toMatchObject({ gives: { resource: "CHIP" } });
    expect(quoteTradeDeal(state, "DEU", "POL", "CHIP")).toEqual({ ok: false, reason: "None To Spare" });

    applyGameCommand(state, "DEU", {
      type: "DIPLO_ACTION",
      targetNationId: "POL",
      action: "SIGN_RESOURCE_PACT",
      resource: "MIN",
    });
    expect(state.nations.DEU.relations.POL.tradeDeal).toMatchObject({ gives: "ENG", gets: "MIN" });
    expect(state.nations.POL.resourceNet.MIN).toBeGreaterThan(0);
  });

  it("shows the player the resource an AI asked for, and signs that", () => {
    const state = germanyAndPoland("POL");
    setNet(state, "DEU", { ENG: 30, MIN: -10, CHIP: 8 });
    setNet(state, "POL", { ENG: 40, MIN: 12, CHIP: -1 });
    applyGameCommand(state, "DEU", {
      type: "DIPLO_ACTION",
      targetNationId: "POL",
      action: "SIGN_RESOURCE_PACT",
      resource: "MIN",
    });
    expect(state.nations.POL.relations.DEU.tradeDeal).toBeUndefined();
    const popup = state.activeEvents.find((ev) => ev.eventId === "DIPLO_PROPOSAL_PACT")!;
    applyGameCommand(state, "POL", { type: "RESOLVE_EVENT", eventUid: popup.uid, optionId: "ACCEPT_PACT" });
    expect(state.nations.POL.relations.DEU.tradeDeal).toMatchObject({ gives: "MIN", gets: "ENG" });
  });

  it("refuses a deal when either side has nothing to spare", () => {
    const state = germanyAndPoland();
    setNet(state, "POL", { ENG: -1, MIN: 0.2, CHIP: -1 });
    expect(quoteTradeDeal(state, "DEU", "POL").ok).toBe(false);
    applyGameCommand(state, "DEU", {
      type: "DIPLO_ACTION",
      targetNationId: "POL",
      action: "SIGN_RESOURCE_PACT",
    });
    expect(state.nations.DEU.relations.POL.tradeDeal).toBeUndefined();
  });

  it("keeps signed amounts fixed while new deals follow the new top surplus", () => {
    const state = germanyAndPoland();
    const signed = { ...signTradeDeal(state, "DEU", "POL")! };
    addNationModifier(state, state.nations.DEU, "ENG_INCOME", 400);
    stepDailyEconomy(state);
    expect(state.nations.DEU.relations.POL.tradeDeal).toEqual(signed);
    expect(getTradeOffer(state.nations.DEU)?.resource).toBe("ENG");
    expect(state.nations.DEU.resourceFlow?.CHIP.dealsOut).toBeCloseTo(signed.givesAmount, 1);
    expect(state.nations.DEU.resourceFlow?.MIN.dealsIn).toBeCloseTo(signed.getsAmount, 1);
  });

  it("returns both incomes when the player ends the deal", () => {
    const state = germanyAndPoland();
    const before = [{ ...state.nations.DEU.resourceNet }, { ...state.nations.POL.resourceNet }];
    signTradeDeal(state, "DEU", "POL");
    state.nations.DEU.relations.POL.cooldownUntilTick = 0;
    applyGameCommand(state, "DEU", {
      type: "DIPLO_ACTION",
      targetNationId: "POL",
      action: "SIGN_RESOURCE_PACT",
    });
    expect(state.nations.DEU.relations.POL.tradeDeal).toBeUndefined();
    expect(state.nations.POL.relations.DEU.tradeDeal).toBeUndefined();
    for (const key of ["ENG", "MIN", "CHIP"] as const) {
      expect(state.nations.DEU.resourceNet[key]).toBeCloseTo(before[0][key], 1);
      expect(state.nations.POL.resourceNet[key]).toBeCloseTo(before[1][key], 1);
    }
  });

  it("lets an AI that is running out find a seller, then take back what it cannot spare", () => {
    const state = germanyAndPoland("USA");
    for (const nation of Object.values(state.nations)) {
      if (nation.id !== "DEU" && nation.id !== "POL") setNet(state, nation.id, { ENG: 0, MIN: 0, CHIP: 0 });
    }
    state.nations.DEU.stockpile = { ENG: 5000, MIN: 40, CHIP: 200 };
    const seek = evaluateTradeDeals(state, state.nations.DEU);
    expect(seek).toMatchObject({ targetNationId: "POL", action: "SIGN_RESOURCE_PACT" });
    applyGameCommand(state, "DEU", seek!);
    expect(state.nations.DEU.relations.POL.tradeDeal?.gets).toBe("MIN");

    setNet(state, "POL", { ENG: 0, MIN: -5, CHIP: 1 });
    state.nations.POL.stockpile.MIN = 10;
    applyGameCommand(state, "POL", evaluateTradeDeals(state, state.nations.POL)!);
    expect(state.nations.DEU.relations.POL.tradeDeal).toBeUndefined();
  });

  it("asks the player first and signs exactly the terms it showed", () => {
    const state = germanyAndPoland("POL");
    applyGameCommand(state, "DEU", {
      type: "DIPLO_ACTION",
      targetNationId: "POL",
      action: "SIGN_RESOURCE_PACT",
    });
    expect(state.nations.POL.relations.DEU.tradeDeal).toBeUndefined();
    const popup = state.activeEvents.find((ev) => ev.eventId === "DIPLO_PROPOSAL_PACT")!;
    setNet(state, "POL", { ENG: 50, MIN: 1, CHIP: -1 });
    applyGameCommand(state, "POL", {
      type: "RESOLVE_EVENT",
      eventUid: popup.uid,
      optionId: "ACCEPT_PACT",
    });
    expect(state.nations.POL.relations.DEU.tradeDeal).toMatchObject({
      gives: popup.context!.giveResource,
      givesAmount: popup.context!.giveAmount,
      gets: popup.context!.getResource,
      getsAmount: popup.context!.getAmount,
    });
  });

  it("waits a year before a country the player turned down may offer again", () => {
    const state = germanyAndPoland("POL");
    const offer = () => {
      state.nations.DEU.relations.POL.cooldownUntilTick = 0;
      state.nations.DEU.politicalPower = 200;
      applyGameCommand(state, "DEU", { type: "DIPLO_ACTION", targetNationId: "POL", action: "SIGN_RESOURCE_PACT" });
      return state.activeEvents.find((ev) => ev.eventId === "DIPLO_PROPOSAL_PACT");
    };
    for (const nation of Object.values(state.nations)) {
      if (nation.id !== "DEU" && nation.id !== "POL") setNet(state, nation.id, { ENG: 0, MIN: 0, CHIP: 0 });
    }
    state.nations.DEU.stockpile = { ENG: 5000, MIN: 40, CHIP: 200 };
    const popup = offer()!;
    state.day += 2;
    const declinedOn = state.day;
    applyGameCommand(state, "POL", { type: "RESOLVE_EVENT", eventUid: popup.uid, optionId: "DECLINE_PACT" });

    state.day = declinedOn + 364;
    expect(offer()).toBeUndefined();
    expect(evaluateTradeDeals(state, state.nations.DEU)).toBeNull();
    state.day = declinedOn + 365;
    expect(evaluateTradeDeals(state, state.nations.DEU)).toMatchObject({ targetNationId: "POL" });
    expect(offer()).toBeDefined();
  });

  it("lets the player propose a deal to a country they turned down", () => {
    const state = germanyAndPoland("POL");
    applyGameCommand(state, "DEU", { type: "DIPLO_ACTION", targetNationId: "POL", action: "SIGN_RESOURCE_PACT" });
    const popup = state.activeEvents.find((ev) => ev.eventId === "DIPLO_PROPOSAL_PACT")!;
    applyGameCommand(state, "POL", { type: "RESOLVE_EVENT", eventUid: popup.uid, optionId: "DECLINE_PACT" });
    applyGameCommand(state, "POL", { type: "DIPLO_ACTION", targetNationId: "DEU", action: "SIGN_RESOURCE_PACT" });
    expect(state.nations.POL.relations.DEU.tradeDeal).toBeDefined();
  });

  it("makes tribute one-way and ends any deal when war breaks out", () => {
    const state = germanyAndPoland();
    expect(imposeTribute(state, "DEU", "POL")?.resource).toBe("MIN");
    expect(state.nations.DEU.relations.POL.tradeDeal?.givesAmount).toBe(0);
    breakTradeDeal(state, "DEU", "POL");
    signTradeDeal(state, "DEU", "POL");
    state.nations.DEU.relations.POL.stance = "DECLARED_WAR";
    pruneTradeDeals(state);
    expect(state.nations.POL.relations.DEU.tradeDeal).toBeUndefined();
  });
});

describe("occupied land", () => {
  it("starts far lower for Russia in the Donbas than for the USA in China", () => {
    const state = campaign("USA");
    const donbas = getInitialResistance(state, "RUS", "UKR", { lon: 38, lat: 48.2 });
    const lviv = getInitialResistance(state, "RUS", "UKR", { lon: 24, lat: 49.8 });
    const china = getInitialResistance(state, "USA", "CHN", { lon: 116.4, lat: 39.9 });
    expect(donbas).toBeLessThanOrEqual(30);
    expect(lviv).toBeGreaterThan(donbas + 30);
    expect(china).toBeGreaterThanOrEqual(85);
  });

  it("loses twelve points a year and pays out what resistance leaves", () => {
    const state = campaign("USA");
    occupyWholeCountry(state, "DEU", "POL");
    const city = Object.values(state.cities).find((c) => c.countryId === "POL")!;
    const start = getSiteResistance(state, city);
    for (let day = 0; day < 365; day++) stepResistance(state);
    expect(start - getSiteResistance(state, city)).toBeCloseTo(12, 5);
    city.resistance = 50;
    expect(getSiteYield(state, city)).toBe(0.5);
  });

  it("gives the occupier half of a deposit at 50% resistance", () => {
    const state = campaign("USA");
    occupyWholeCountry(state, "DEU", "POL");
    for (const city of Object.values(state.cities)) if (city.countryId === "POL") city.resistance = 100;
    const mines = Object.values(state.deposits).filter((d) => d.countryId === "POL" && d.resource === "MIN");
    const homeMinerals = (resistance: number) => {
      for (const mine of mines) mine.resistance = resistance;
      const probe = structuredClone(state);
      stepDailyEconomy(probe);
      return probe.nations.DEU.resourceFlow!.MIN.home;
    };
    const none = homeMinerals(100);
    const half = homeMinerals(50);
    const full = homeMinerals(0);
    expect(full - none).toBeGreaterThan(5);
    expect((half - none) / (full - none)).toBeCloseTo(0.5, 1);
  });

  it("recruits 1-2% of occupied people until resistance is gone", () => {
    const state = campaign("USA");
    const deu = state.nations.DEU;
    const base = computeNationManpowerCapK(state, deu);
    occupyWholeCountry(state, "DEU", "POL");
    const gainAt = (resistance: number) => {
      for (const city of Object.values(state.cities)) if (city.countryId === "POL") city.resistance = resistance;
      return computeNationManpowerCapK(state, deu) - base;
    };
    const full = gainAt(0);
    expect(full).toBeGreaterThan(50);
    for (const resistance of [90, 50, 1]) {
      const share = gainAt(resistance) / full;
      expect(share).toBeGreaterThan(0.005);
      expect(share).toBeLessThan(0.025);
    }
  });

  it("hands over only the deposits inside the land that was taken", () => {
    const state = campaign("USA");
    const west = Object.values(state.deposits).filter((d) => d.countryId === "DZA" || d.countryId === "KAZ");
    expect(west.length).toBeGreaterThan(2);
    const kaz = Object.values(state.deposits).filter((d) => d.countryId === "KAZ");
    const splitLon = 60;
    expect(kaz.some((d) => d.pos.lon < splitLon - 1)).toBe(true);
    expect(kaz.some((d) => d.pos.lon > splitLon + 1)).toBe(true);
    const grid = ensureOccupationGrid(state, "KAZ")!;
    paintRegionForFaction(grid, "RUS", (lon) => lon < splitLon);
    syncHeldSites(state);
    for (const deposit of kaz) {
      if (Math.abs(deposit.pos.lon - splitLon) < 1) continue;
      expect(deposit.controllerId, deposit.name).toBe(deposit.pos.lon < splitLon ? "RUS" : "KAZ");
    }
  });

  it("keeps every natural deposit on its own soil and minerals out of cities", () => {
    const state = campaign("USA");
    for (const deposit of RESOURCE_DEPOSITS) {
      expect(getCountryAtPoint({ lon: deposit.lon, lat: deposit.lat }), deposit.name).toBe(deposit.countryId);
    }
    for (const city of Object.values(state.cities)) expect(city.baseResources.MIN).toBe(0);
  });
});

describe("wars ending", () => {
  it("annexing a country leaves land a third country holds there alone", () => {
    const state = campaign("DEU");
    ensureEdges(state, "DEU", "POL");
    const polish = Object.values(state.cities).filter((c) => c.countryId === "POL");
    expect(polish.length).toBeGreaterThan(1);
    const grid = ensureOccupationGrid(state, "POL")!;
    paintRegionForFaction(grid, "DEU", () => true);
    paintRegionForFaction(grid, "CZE", (_lon, lat) => lat < 50.5);
    for (const city of polish) city.controllerId = city.pos.lat < 50.5 ? "CZE" : "DEU";
    const czechHeld = polish.filter((c) => c.controllerId === "CZE");
    expect(czechHeld.length).toBeGreaterThan(0);
    state.nations.DEU.relations.POL.stance = "DECLARED_WAR";
    state.nations.POL.relations.DEU.stance = "DECLARED_WAR";
    state.nations.POL.relations.USA.stance = "DECLARED_WAR";
    state.nations.USA.relations.POL.stance = "DECLARED_WAR";
    state.pendingPeaceDeals.push({
      id: "test-peace",
      victorId: "DEU",
      loserId: "POL",
      createdDay: state.day,
    } as GameState["pendingPeaceDeals"][number]);
    applyGameCommand(state, "DEU", {
      type: "RESOLVE_PEACE_DEAL",
      peaceDealId: "test-peace",
      settlement: "ANNEX",
    });
    expect(state.nations.POL.alive).toBe(false);
    for (const city of czechHeld) expect(city.controllerId).toBe("CZE");
    expect(state.occupationGrids.POL?.factions).toContain("CZE");
    expect(areAtFullWar(state, "USA", "POL")).toBe(false);
    expect(areInHostilities(state, "DEU", "POL")).toBe(false);
  });

  it("applies lasting event rewards on every later day until they expire", () => {
    const state = campaign("USA");
    const plain = structuredClone(state);
    addNationModifier(state, state.nations.USA, "MIN_INCOME", 14);
    addNationModifier(state, state.nations.USA, "GROWTH", 0.01, 5);
    for (let i = 0; i < 3; i++) {
      state.day += 1;
      plain.day += 1;
      stepDailyEconomy(state);
      stepDailyEconomy(plain);
      stepDailyDiplomacyAndOccupation(state);
      stepDailyDiplomacyAndOccupation(plain);
    }
    const home = (s: GameState) => s.nations.USA.resourceFlow!.MIN.home;
    expect(home(state) - home(plain)).toBeCloseTo(14, 0);
    state.day += 5;
    stepDailyEconomy(state);
    expect(state.nations.USA.modifiers?.some((m) => m.stat === "GROWTH")).toBe(false);
    expect(state.nations.USA.modifiers?.some((m) => m.stat === "MIN_INCOME")).toBe(true);
  });
});
