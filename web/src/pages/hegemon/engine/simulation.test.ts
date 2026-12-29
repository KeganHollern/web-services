import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";

import { Canvas2DMapRenderer } from "../renderer/canvas2d-renderer";
import { ActionAlertsBar } from "../ui/action-alerts-bar";
import { CommandSidebar } from "../ui/command-sidebar";
import { EventDialog } from "../ui/event-dialog";
import { LobbyOverlay } from "../ui/lobby-overlay";
import { SaveLoadDialog } from "../ui/save-load-dialog";
import { SelectedUnitsPanel } from "../ui/selected-units-panel";
import { TopTelemetryBar } from "../ui/top-telemetry-bar";
import { UnitActionBar } from "../ui/unit-action-bar";
import { WorldWireTicker } from "../ui/world-wire-ticker";
import {
  areAtFullWar,
  areInHostilities,
  canActorLaunchNuclear,
  canEngageAtPoint,
  checkNationDefconEligibility,
  checkStrategicCyberOpEligibility,
  countWarshipsInChokepointAoE,
  evaluateDiploProposalAcceptance,
  findNearestBorderDistributionSpline,
  getNationDefcon,
} from "./conflict";
import {
  areAtWar,
  canNationUseNuclearWeapons,
  checkCallAllyToWar,
  computeWorldDefcon,
  hasActiveTruce,
  PEACE_TRUCE_DAYS,
} from "./diplomacy";
import { findCountryAtGeo, getCoreLandHeldRatio, stepFrontlinesAndSupply } from "./frontline";
import { haversineKm, slerpGeo } from "./geo";
import {
  advanceContinuousFrame,
  applyGameCommand,
  computeSidebarMacroPreview,
  createInitialGameState,
  LocalLoopbackTransport,
  startCampaignForPlayer,
  stepSimulation,
  TICKS_PER_DAY,
} from "./simulation";
import { canLandUnitEnterPoint, isPointOnLand } from "./nav";
import {
  createMemoryPayloadStore,
  deleteSaveSlot,
  listSaveSlots,
  loadGameFromSlot,
  saveGameToSlot,
  setSavePayloadStore,
} from "./saves";
import type { HudOverlayState } from "./types";
import { estimateInterceptProbability, isUnitDetectedBy, spawnUnit } from "./warfare";

function createMockCanvasAndPath2D() {
  if (typeof globalThis.Path2D === "undefined") {
    class MockPath2D {
      moveTo() {}
      lineTo() {}
      closePath() {}
      arc() {}
      rect() {}
      quadraticCurveTo() {}
      bezierCurveTo() {}
    }
    (globalThis as unknown as { Path2D: unknown }).Path2D = MockPath2D;
  }

  const noop = () => {};
  const grad = { addColorStop: noop };
  const ctx = new Proxy(
    {
      canvas: { width: 1280, height: 720 },
      createLinearGradient: () => grad,
      createRadialGradient: () => grad,
      createConicGradient: () => grad,
      createPattern: () => ({}),
      measureText: (t: string) => ({ width: t.length * 7 }),
      getLineDash: () => [],
    },
    {
      get(target, prop) {
        if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
        return noop;
      },
      set(target, prop, value) {
        (target as Record<string | symbol, unknown>)[prop] = value;
        return true;
      },
    },
  );

  const canvas = {
    width: 1280,
    height: 720,
    style: { width: "1280px", height: "720px" },
    getContext: () => ctx,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  } as unknown as HTMLCanvasElement;

  return canvas;
}

describe("Hegemon Nov 2024 Grand Strategy Engine & UI", () => {
  it("initializes 176 sovereign nations, 352 strategic cities, 7 chokepoints, and Nov 2024 wars", () => {
    const state = createInitialGameState("USA");
    expect(Object.keys(state.nations).length).toBe(176);
    expect(Object.keys(state.cities).length).toBe(352);
    expect(Object.keys(state.chokepoints).length).toBe(7);
    expect(Object.keys(state.units).length).toBeGreaterThan(250);

    // Nov 6, 2024 active Russia-Ukraine Border Conflict (PROXY_HOSTILITY) with pre-seeded smooth frontline contours
    expect(areInHostilities(state, "RUS", "UKR")).toBe(true);
    expect(areAtFullWar(state, "RUS", "UKR")).toBe(false);
    expect(areAtWar(state, "RUS", "UKR")).toBe(false);
    const ukrGrid = state.occupationGrids.UKR;
    expect(ukrGrid).toBeDefined();
    expect(ukrGrid.cachedContours.length).toBeGreaterThan(0);
    expect(getCoreLandHeldRatio(state, "UKR")).toBeLessThan(0.95);
    expect(getCoreLandHeldRatio(state, "UKR")).toBeGreaterThan(0.6);
  });

  it("is 100% deterministic across multi-day lockstep ticks", () => {
    const a = startCampaignForPlayer(createInitialGameState("USA", 20241106), "USA");
    const b = startCampaignForPlayer(createInitialGameState("USA", 20241106), "USA");

    const busA = new LocalLoopbackTransport(() => a.tick);
    const busB = new LocalLoopbackTransport(() => b.tick);

    busA.submit("USA", { type: "SET_POLICY", taxRate: 0.28, milSpendShare: 0.05 });
    busB.submit("USA", { type: "SET_POLICY", taxRate: 0.28, milSpendShare: 0.05 });

    for (let i = 0; i < TICKS_PER_DAY * 3; i++) {
      stepSimulation(a, busA.drainForTick(a.tick + 1), true);
      stepSimulation(b, busB.drainForTick(b.tick + 1), true);
    }

    expect(a.stateHash).toBe(b.stateHash);
    expect(a.nations.USA.treasuryB).toBe(b.nations.USA.treasuryB);
    expect(a.globalEscalation).toBe(b.globalEscalation);
  });

  it("triggers & resolves opening Nov 2024 Trump Election popup and cascades to other capitals", () => {
    const usState = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    expect(usState.activeEvents.length).toBeGreaterThanOrEqual(1);
    const opening = usState.activeEvents[0];
    expect(opening.targetNationId).toBe("USA");

    applyGameCommand(usState, "USA", {
      type: "RESOLVE_EVENT",
      eventUid: opening.uid,
      optionId: opening.options[0].id,
    });
    expect(usState.activeEvents.some((e) => e.uid === opening.uid)).toBe(false);
    expect(usState.delayedEvents.length).toBeGreaterThan(0);

    const deuState = startCampaignForPlayer(createInitialGameState("DEU"), "DEU");
    expect(deuState.activeEvents.length).toBeGreaterThanOrEqual(1);
    expect(deuState.activeEvents[0].targetNationId).toBe("DEU");
    expect(deuState.worldFlags.usa_2024_mandate).toBeDefined();
  });

  it("responds to economic policy levers, R&D tech queues, cyber abilities, and unit production", () => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    const previewLowTax = computeSidebarMacroPreview(state, state.nations.USA, {
      taxRate: 0.14,
      interestRate: 0.02,
      milSpendShare: 0.06,
      socialSpendShare: 0.18,
      rdShareOfMil: 0.3,
    });
    const previewHighTax = computeSidebarMacroPreview(state, state.nations.USA, {
      taxRate: 0.44,
      interestRate: 0.11,
      milSpendShare: 0.06,
      socialSpendShare: 0.18,
      rdShareOfMil: 0.3,
    });
    expect(previewLowTax.equilibriumGdpGrowthAnnual).toBeGreaterThan(
      previewHighTax.equilibriumGdpGrowthAnnual,
    );

    applyGameCommand(state, "USA", { type: "START_TECH", techId: "DRONES_T1" });
    applyGameCommand(state, "USA", { type: "QUEUE_PRODUCTION", unitType: "DRONE_SWARM", quantity: 1 });
    applyGameCommand(state, "USA", {
      type: "CAST_CYBER",
      ability: "SAT_RECON",
      target: { lon: 121, lat: 24 },
    });

    expect(state.nations.USA.activeResearch?.techId).toBe("DRONES_T1");
    expect(state.nations.USA.productionQueue.length).toBe(1);
    expect(state.cyberEffects.length).toBeGreaterThanOrEqual(1);
  });

  it("paints smooth free-map frontlines, launches missile salvos, and manages occupation laws", () => {
    const state = startCampaignForPlayer(createInitialGameState("POL"), "POL");
    applyGameCommand(state, "POL", {
      type: "DIPLO_ACTION",
      targetNationId: "BLR",
      action: "ENTER_PROXY_HOSTILITY",
    });
    state.nations.POL.relations.BLR.conflictStartedDay = state.day - 15;
    state.nations.BLR.relations.POL.conflictStartedDay = state.day - 15;
    applyGameCommand(state, "POL", {
      type: "DIPLO_ACTION",
      targetNationId: "BLR",
      action: "DECLARE_WAR",
    });
    expect(areAtWar(state, "POL", "BLR")).toBe(true);

    const spearhead = spawnUnit(state, "POL", "MECH_ARMOR", { lon: 24.4, lat: 52.3 }, "1st Polish Spearhead");
    const sub = spawnUnit(state, "POL", "MISSILE_SUB", { lon: 19.2, lat: 55.2 }, "ORP Orzel");
    state.defcon = 3;
    state.globalEscalation = 55;

    applyGameCommand(state, "POL", {
      type: "MOVE_UNITS",
      unitIds: [spearhead.id],
      waypoints: [{ lon: 27.5, lat: 53.9 }],
      posture: "ATTACK",
    });

    applyGameCommand(state, "POL", {
      type: "LAUNCH_STRIKE",
      launcherIds: [sub.id],
      target: { lon: 27.56, lat: 53.9 },
      salvoSize: 2,
      warhead: "CONVENTIONAL",
      synchronizeToT: true,
    });
    expect(Object.keys(state.strikes).length).toBeGreaterThan(0);
    // Submarine firing triggers Launch Datum Flash!
    expect(sub.revealUntilTick).toBeGreaterThan(state.tick);

    for (let i = 0; i < 6; i++) {
      stepSimulation(state, [], false);
    }

    expect(state.occupationGrids.BLR).toBeDefined();
    expect(getCoreLandHeldRatio(state, "BLR")).toBeLessThan(1.0);
    expect(state.occupationGrids.BLR.cachedContours.length).toBeGreaterThan(0);

    // Occupation law switch on RUS->UKR
    applyGameCommand(state, "RUS", {
      type: "SET_OCCUPATION_LAW",
      occupiedNationId: "UKR",
      law: "HARSH_EXTRACTION",
    });
    expect(state.nations.RUS.occupations.UKR.law).toBe("HARSH_EXTRACTION");

    // Spherical geo core & country picking
    expect(findCountryAtGeo({ lon: -98, lat: 39 })).toBe("USA");
    const mid = slerpGeo({ lon: -77, lat: 39 }, { lon: 37.6, lat: 55.7 }, 0.5, 900);
    expect(mid.altKm).toBeCloseTo(900, 1);
    expect(haversineKm({ lon: 120, lat: 24 }, { lon: 121.5, lat: 24 })).toBeGreaterThan(100);
  });

  it("renders every map mode in Canvas2DMapRenderer and renders all HUD panels cleanly", () => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    const canvas = createMockCanvasAndPath2D();
    const renderer = new Canvas2DMapRenderer();
    renderer.mount(canvas);
    renderer.resize(1280, 720, 1);

    const firstUnitId = Object.keys(state.units).find((id) => state.units[id].nationId === "USA")!;
    const firstCityId = Object.keys(state.cities)[0];

    for (const mapMode of ["POLITICAL", "DIPLOMATIC", "SUPPLY", "STRATCOM", "RESISTANCE", "RESOURCES"] as const) {
      const hud: HudOverlayState = {
        mapMode,
        inspectedNationId: "CHN",
        selectedUnitIds: [firstUnitId],
        selectedCityId: firstCityId,
        selectedChokepointId: "HORMUZ",
        hoveredGeo: { lon: 37.6, lat: 55.7 },
        marqueeRect: { x0: 20, y0: 20, x1: 120, y1: 100 },
        frontlineDrawPoints: [
          { lon: 35, lat: 48 },
          { lon: 36.5, lat: 49 },
        ],
        strikeTargeting: { active: true, warhead: "CONVENTIONAL", salvoSize: 4 },
        cyberTargeting: null,
        paradropUnitId: null,
      };
      renderer.render(state, hud, 1000);
    }

    const pt = renderer.geoToScreen({ lon: 18, lat: 34 });
    expect(pt).not.toBeNull();
    const back = renderer.screenToGeo(pt!.x, pt!.y);
    expect(back).not.toBeNull();
    expect(Math.abs(back!.lat - 34)).toBeLessThan(1.5);
    renderer.dispose();

    // Verify all React HUD components render cleanly with modern-web-guidance semantics
    const lobbyHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(LobbyOverlay, {
          state,
          selectedNationId: "USA",
          onSelectNation: () => {},
          onAssumeCommand: () => {},
        }),
      ),
    );
    expect(lobbyHtml).toContain("United States");

    const topBarHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(TopTelemetryBar, {
          state,
          mapMode: "POLITICAL",
          paused: true,
          speed: 1,
          autoPauseEvents: true,
          onSetMapMode: () => {},
          onTogglePause: () => {},
          onSetSpeed: () => {},
          onToggleAutoPause: () => {},
          onOpenSaveModal: () => {},
          onOpenLoadModal: () => {},
        }),
      ),
    );
    expect(topBarHtml).toContain('role="toolbar"');
    expect(topBarHtml).toContain("Manpower");

    for (const tab of ["ECON", "FORCES", "TECH", "STATE", "DIPLO"] as const) {
      const sidebarHtml = renderToStaticMarkup(
        createElement(CommandSidebar, {
          state,
          inspectedNationId: "CHN",
          activeCyberTargeting: null,
          activeTab: tab,
          onCommand: () => {},
          onInspectNation: () => {},
          onStartCyberTargeting: () => {},
          onPreviewMacro: (n, d) => computeSidebarMacroPreview(state, n, d),
        }),
      );
      expect(sidebarHtml).toContain('role="tablist"');
      expect(sidebarHtml).not.toContain("Occupied Lands");
      if (tab === "ECON") {
        expect(sidebarHtml).toContain('type="range"');
        expect(sidebarHtml).not.toContain(">HOLD<");
        expect(sidebarHtml).not.toContain(">FILL<");
        expect(sidebarHtml).not.toContain(">RELEASE<");
      }
    }

    // Verify smooth sub-frame continuous gliding & simplified diplomacy transitions
    const usTank = Object.values(state.units).find(
      (u) => u.nationId === "USA" && u.type === "MECH_ARMOR",
    )!;
    const usShip = Object.values(state.units).find(
      (u) => u.nationId === "USA" && u.type === "CARRIER_GROUP",
    )!;
    expect(isPointOnLand(usTank.pos)).toBe(true);
    expect(isPointOnLand(usShip.pos)).toBe(false);

    // Peacetime cross-border move is strictly blocked
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [usTank.id],
      waypoints: [{ lon: -99.1, lat: 19.4 }], // Mexico City while at peace!
      posture: "MOVE",
    });
    expect(usTank.waypoints.length).toBe(0);

    // Domestic overland move glides smoothly across 60fps sub-frames
    const origPos = { ...usTank.pos };
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [usTank.id],
      waypoints: [{ lon: -88.0, lat: 38.0 }],
      posture: "MOVE",
    });
    expect(usTank.waypoints.length).toBeGreaterThan(0);
    advanceContinuousFrame(state, 0.1, false);
    expect(haversineKm(origPos, usTank.pos)).toBeGreaterThan(0.1);
    expect(isPointOnLand(usTank.pos)).toBe(true);

    // Out-of-combat smooth healing check
    usTank.hp = 50;
    usTank.engagedWithId = undefined;
    usTank.encircled = false;
    usTank.supplyStock = 1.0;
    advanceContinuousFrame(state, 3.0, false);
    expect(usTank.hp).toBeGreaterThan(50);

    // Multi-division abreast formation spread (never stacking on identical destination)
    const usLandDivs = Object.values(state.units)
      .filter((u) => u.nationId === "USA" && (u.type === "MECH_ARMOR" || u.type === "SPEC_OPS"))
      .slice(0, 3);
    expect(usLandDivs.length).toBe(3);
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: usLandDivs.map((u) => u.id),
      waypoints: [{ lon: -96.0, lat: 37.5 }],
      posture: "MOVE",
    });
    const dest0 = usLandDivs[0].waypoints[usLandDivs[0].waypoints.length - 1];
    const dest2 = usLandDivs[2].waypoints[usLandDivs[2].waypoints.length - 1];
    if (dest0 && dest2) {
      expect(haversineKm(dest0, dest2)).toBeGreaterThan(50);
    }

    // Realistic alliance gate: BRICS-leaning BRA (-12) blocked by Rival Bloc vs USA (+76);
    // Neutral MEX (0) blocked at low initial trust, then unlocks after Aid + Trade Pact!
    applyGameCommand(state, "USA", { type: "DIPLO_ACTION", targetNationId: "BRA", action: "PROPOSE_ALLY" });
    expect(state.nations.USA.relations.BRA?.stance ?? "NEUTRAL").not.toBe("ALLY");

    applyGameCommand(state, "USA", { type: "DIPLO_ACTION", targetNationId: "MEX", action: "PROPOSE_ALLY" });
    expect(state.nations.USA.relations.MEX?.stance ?? "NEUTRAL").not.toBe("ALLY");
    applyGameCommand(state, "USA", { type: "DIPLO_ACTION", targetNationId: "MEX", action: "SEND_ARMS_T2" });
    applyGameCommand(state, "USA", { type: "DIPLO_ACTION", targetNationId: "MEX", action: "SEND_ARMS_T2" });
    applyGameCommand(state, "USA", { type: "DIPLO_ACTION", targetNationId: "MEX", action: "SIGN_RESOURCE_PACT" });
    applyGameCommand(state, "USA", { type: "DIPLO_ACTION", targetNationId: "MEX", action: "PROPOSE_ALLY" });
    expect(state.nations.USA.relations.MEX.stance).toBe("ALLY");
    applyGameCommand(state, "USA", { type: "DIPLO_ACTION", targetNationId: "MEX", action: "NORMALIZE" });
    expect(state.nations.USA.relations.MEX.stance).toBe("NEUTRAL");
    applyGameCommand(state, "USA", { type: "DIPLO_ACTION", targetNationId: "MEX", action: "SANCTION_SWIFT" });
    expect(state.nations.USA.relations.MEX.stance).toBe("SANCTIONED_EMBARGOED");
    applyGameCommand(state, "USA", { type: "DIPLO_ACTION", targetNationId: "MEX", action: "NORMALIZE" });
    expect(state.nations.USA.relations.MEX.stance).toBe("NEUTRAL");

    // Occupied-only ANNEX peace transfers ONLY occupied regions, locks a 4-year truce,
    // adjusts peacetime border permissions, and never glitches back into war
    const kurskPos = { lon: 36.18, lat: 51.73 };
    const moscowPos = { lon: 37.62, lat: 55.75 };
    for (const unit of Object.values(state.units)) {
      if (unit.name.includes("(Kursk)")) delete state.units[unit.id]; // Its garrison is away
    }
    spawnUnit(state, "UKR", "MECH_ARMOR", kurskPos, "UKR Kursk Vanguard");
    stepFrontlinesAndSupply(state, 6);

    state.pendingPeaceDeals.push({
      id: "peace_RUS_999",
      victorId: "UKR",
      loserId: "RUS",
      warScore: 78,
      createdDay: state.day,
    });
    applyGameCommand(state, "UKR", {
      type: "RESOLVE_PEACE_DEAL",
      peaceDealId: "peace_RUS_999",
      settlement: "ANNEX",
    });
    expect(areAtWar(state, "UKR", "RUS")).toBe(false);
    expect(hasActiveTruce(state, "UKR", "RUS")).toBe(true);
    expect(state.nations.UKR.relations.RUS.truceUntilTick).toBeGreaterThanOrEqual(
      state.tick + (PEACE_TRUCE_DAYS - 1) * TICKS_PER_DAY,
    );
    // Russia survives with Moscow & unoccupied territories intact!
    expect(state.nations.RUS.alive).toBe(true);
    const moscowCity = Object.values(state.cities).find(
      (c) => c.countryId === "RUS" && c.isCapital,
    )!;
    expect(moscowCity.controllerId).toBe("RUS");
    expect(state.nations.UKR.occupations.RUS).toBeDefined();
    expect(state.occupationGrids.RUS).toBeDefined();
    expect(state.occupationGrids.RUS.cachedContours.every((c) => c.intensity === 0)).toBe(true);

    // Adjusted border: UKR can enter annexed Kursk, cannot enter un-annexed Moscow; RUS cannot enter annexed Kursk!
    expect(canLandUnitEnterPoint(state, "UKR", kurskPos)).toBe(true);
    expect(canLandUnitEnterPoint(state, "UKR", moscowPos)).toBe(false);
    expect(canLandUnitEnterPoint(state, "RUS", kurskPos)).toBe(false);
    expect(canLandUnitEnterPoint(state, "RUS", moscowPos)).toBe(true);

    // Direct war declarations, ultimatums, and 95%+ occupation resistance cannot re-trigger war during truce!
    applyGameCommand(state, "UKR", { type: "DIPLO_ACTION", targetNationId: "RUS", action: "DECLARE_WAR" });
    applyGameCommand(state, "RUS", { type: "DIPLO_ACTION", targetNationId: "UKR", action: "DECLARE_WAR" });
    applyGameCommand(state, "RUS", { type: "DIPLO_ACTION", targetNationId: "UKR", action: "ISSUE_ULTIMATUM" });
    expect(areAtWar(state, "UKR", "RUS")).toBe(false);

    state.nations.UKR.occupations.RUS.resistance = 96;
    state.nations.UKR.occupations.RUS.highResistanceDays = 6;
    for (let i = 0; i < TICKS_PER_DAY * 2; i++) {
      stepSimulation(state, [], true);
    }
    expect(areAtWar(state, "UKR", "RUS")).toBe(false);
    expect(canLandUnitEnterPoint(state, "UKR", kurskPos)).toBe(true);

    applyGameCommand(state, "UKR", { type: "DIPLO_ACTION", targetNationId: "RUS", action: "PROPOSE_ALLY" });
    expect(state.nations.UKR.relations.RUS.stance).not.toBe("ALLY");

    // Specific-unit Volunteer transfer to Ukraine (picking exact SAM battery by ID!) without joining war
    const ukrBefore = Object.values(state.units).filter((u) => u.nationId === "UKR").length;
    const chosenUsSam = Object.values(state.units).find(
      (u) => u.nationId === "USA" && u.type === "SAM_ABM",
    )!;
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "UKR",
      action: "SEND_VOLUNTEERS",
      volunteerUnitId: chosenUsSam.id,
    });
    const ukrAfter = Object.values(state.units).filter((u) => u.nationId === "UKR").length;
    expect(ukrAfter).toBe(ukrBefore + 1);
    expect(state.units[chosenUsSam.id].nationId).toBe("UKR");
    expect(areAtWar(state, "USA", "RUS")).toBe(false);

    // City specializations & State Decrees
    const usCity = Object.values(state.cities).find((c) => c.controllerId === "USA")!;
    const engBefore = usCity.baseResources.ENG;
    applyGameCommand(state, "USA", { type: "BUILD_CITY_INFRA", cityId: usCity.id, kind: "ENERGY_HUB" });
    applyGameCommand(state, "USA", { type: "BUILD_CITY_INFRA", cityId: usCity.id, kind: "FORTIFY" });
    expect(usCity.baseResources.ENG).toBeGreaterThan(engBefore);
    expect(usCity.fortLevel).toBe(1);

    const fundsBefore = state.nations.USA.treasuryB;
    applyGameCommand(state, "USA", { type: "EXECUTIVE_DECREE", decree: "WAR_BONDS" });
    expect(state.nations.USA.treasuryB).toBeGreaterThan(fundsBefore);

    // Isolated Mobile Radar offline while moving + SAM pairing boost (using ARG vs CHL)
    applyGameCommand(state, "ARG", { type: "DIPLO_ACTION", targetNationId: "CHL", action: "ENTER_PROXY_HOSTILITY" });
    state.nations.ARG.relations.CHL.conflictStartedDay = state.day - 15;
    state.nations.CHL.relations.ARG.conflictStartedDay = state.day - 15;
    applyGameCommand(state, "ARG", { type: "DIPLO_ACTION", targetNationId: "CHL", action: "DECLARE_WAR" });
    const radar = spawnUnit(state, "ARG", "OTH_RADAR", { lon: -64.2, lat: -33.0 }, "ARG Mobile Radar");
    const sam = spawnUnit(state, "ARG", "SAM_ABM", { lon: -64.0, lat: -33.2 }, "ARG SAM");
    const deepFoe = spawnUnit(state, "CHL", "MISSILE_COMPLEX", { lon: -70.6, lat: -33.4 }, "CHL TEL");
    radar.waypoints = [];
    sam.waypoints = [];
    expect(isUnitDetectedBy(state, deepFoe, "ARG")).toBe(true);
    const pkWithRadar = estimateInterceptProbability(state, "CHL", { lon: -60.5, lat: -33.2 }, "BALLISTIC");

    // Put Radar in transit -> goes offline (loses deep visibility & long-range SAM boost)!
    radar.waypoints = [{ lon: -62.0, lat: -34.0 }];
    expect(isUnitDetectedBy(state, deepFoe, "ARG")).toBe(false);
    const pkRadarMoving = estimateInterceptProbability(state, "CHL", { lon: -60.5, lat: -33.2 }, "BALLISTIC");
    expect(pkWithRadar).toBeGreaterThan(pkRadarMoving);

    // HOI4 ActionAlertsBar renders cleanly
    const alertsHtml = renderToStaticMarkup(
      createElement(ActionAlertsBar, {
        state,
        onOpenTab: () => {},
        onFocusGeo: () => {},
        onSelectUnits: () => {},
      }),
    );
    expect(alertsHtml).toContain("No Research");

    const actionHtml = renderToStaticMarkup(
      createElement(UnitActionBar, {
        state,
        hud: {
          mapMode: "POLITICAL",
          inspectedNationId: "USA",
          selectedUnitIds: [firstUnitId],
          selectedCityId: null,
          selectedChokepointId: null,
          hoveredGeo: null,
          marqueeRect: null,
          frontlineDrawPoints: null,
          strikeTargeting: null,
          cyberTargeting: null,
          paradropUnitId: null,
        },
        onHudChange: () => {},
        onCommand: () => {},
      }),
    );
    expect(actionHtml.length).toBeGreaterThan(20);

    const dialogHtml = renderToStaticMarkup(
      createElement(EventDialog, { state, onCommand: () => {} }),
    );
    expect(dialogHtml).toContain("<dialog");

    const wireHtml = renderToStaticMarkup(
      createElement(WorldWireTicker, { items: state.newsWire, onLocate: () => {} }),
    );
    expect(wireHtml.length).toBeGreaterThan(20);
  });

  it("advances unit build progress smoothly across buildDays in parallel lines and paces operational troop speed", () => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    const usa = state.nations.USA;
    usa.productionQueue = [];
    usa.milSpendShare = 0.08;

    const initialTanks = Object.values(state.units).filter(
      (u) => u.nationId === "USA" && u.type === "MECH_ARMOR",
    ).length;

    applyGameCommand(state, "USA", {
      type: "QUEUE_PRODUCTION",
      unitType: "MECH_ARMOR",
      quantity: 4,
    });
    expect(usa.productionQueue.length).toBe(4);

    // Step 9 game-days (3x buildDays = 42d): ONLY the first 3 lines build in parallel; item #4 waits at 0%!
    for (let t = 0; t < TICKS_PER_DAY * 9; t++) {
      stepSimulation(state, [], false);
    }
    expect(usa.productionQueue.length).toBe(4);
    for (let idx = 0; idx < 3; idx++) {
      const pct = usa.productionQueue[idx].progressIC / usa.productionQueue[idx].totalIC;
      expect(pct).toBeGreaterThan(0.14);
      expect(pct).toBeLessThan(0.45);
    }
    expect(usa.productionQueue[3].progressIC).toBe(0);

    // Verify <progress> bar renders in Military tab while units are building
    const forcesHtml = renderToStaticMarkup(
      createElement(CommandSidebar, {
        state,
        inspectedNationId: "CHN",
        activeCyberTargeting: null,
        activeTab: "FORCES",
        onCommand: () => {},
        onInspectNation: () => {},
        onStartCyberTargeting: () => {},
      }),
    );
    expect(forcesHtml).toContain("<progress");
    expect(forcesHtml).toContain("Building (3 active · 1 next)");

    // Cancel #4 and step remaining ~36 days -> all 3 parallel tanks finish cleanly and deploy!
    applyGameCommand(state, "USA", {
      type: "CANCEL_PRODUCTION",
      queueItemId: usa.productionQueue[3].id,
    });
    for (let t = 0; t < TICKS_PER_DAY * 37; t++) {
      stepSimulation(state, [], false);
    }
    expect(usa.productionQueue.length).toBe(0);
    const finalTanks = Object.values(state.units).filter(
      (u) => u.nationId === "USA" && u.type === "MECH_ARMOR",
    ).length;
    expect(finalTanks).toBe(initialTanks + 3);

    // Non-superpower & active-war nations (Ukraine, Poland, Taiwan, Iran) NEVER stall at 0% / "Queued"
    // despite high standing army upkeep!
    for (const testNationId of ["UKR", "POL", "TWN", "IRN"] as const) {
      const nState = startCampaignForPlayer(createInitialGameState(testNationId), testNationId);
      const nat = nState.nations[testNationId];
      nat.productionQueue = [];
      applyGameCommand(nState, testNationId, {
        type: "QUEUE_PRODUCTION",
        unitType: "MECH_ARMOR",
        quantity: 2,
      });
      expect(nat.productionQueue.length).toBe(2);

      // Even after 1 single 3h tick, BOTH queued tanks have positive build progress!
      stepSimulation(nState, [], false);
      expect(nat.productionQueue[0].progressIC).toBeGreaterThan(0);
      expect(nat.productionQueue[1].progressIC).toBeGreaterThan(0);

      const nSidebarHtml = renderToStaticMarkup(
        createElement(CommandSidebar, {
          state: nState,
          inspectedNationId: "USA",
          activeCyberTargeting: null,
          activeTab: "FORCES",
          paused: false,
          onCommand: () => {},
          onInspectNation: () => {},
          onStartCyberTargeting: () => {},
        }),
      );
      expect(nSidebarHtml).toContain("Building (2 active)");
      expect(nSidebarHtml).not.toContain(">Queued<");
    }

    // Capitulation balance: losing Siberian border cities (Omsk/Novosibirsk/Yekaterinburg) while Moscow stands
    // NEVER triggers a premature "Kazakhstan – Russia Settlement" capitulation against Russia!
    const rusState = startCampaignForPlayer(createInitialGameState("RUS"), "RUS");
    applyGameCommand(rusState, "RUS", {
      type: "DIPLO_ACTION",
      targetNationId: "KAZ",
      action: "ENTER_PROXY_HOSTILITY",
    });
    rusState.nations.RUS.relations.KAZ.conflictStartedDay = rusState.day - 15;
    rusState.nations.KAZ.relations.RUS.conflictStartedDay = rusState.day - 15;
    applyGameCommand(rusState, "RUS", {
      type: "DIPLO_ACTION",
      targetNationId: "KAZ",
      action: "DECLARE_WAR",
    });
    for (const c of Object.values(rusState.cities)) {
      if (
        c.countryId === "RUS" &&
        (c.name === "Omsk" || c.name === "Novosibirsk" || c.name === "Yekaterinburg")
      ) {
        c.controllerId = "KAZ";
      }
    }
    rusState.nations.RUS.warSupport = 0.25;
    for (let t = 0; t < 8; t++) {
      stepSimulation(rusState, [], false);
    }
    expect(rusState.pendingPeaceDeals.some((d) => d.loserId === "RUS")).toBe(false);
    expect(areAtWar(rusState, "RUS", "KAZ")).toBe(true);

    // And when an enemy offers surrender, clicking "CONTINUE_WAR" keeps the offensive going!
    rusState.pendingPeaceDeals.push({
      id: "peace_KAZ_test",
      victorId: "RUS",
      loserId: "KAZ",
      warScore: 85,
      createdDay: rusState.day,
    });
    applyGameCommand(rusState, "RUS", {
      type: "RESOLVE_PEACE_DEAL",
      peaceDealId: "peace_KAZ_test",
      settlement: "CONTINUE_WAR",
    });
    expect(rusState.pendingPeaceDeals.length).toBe(0);
    expect(areAtWar(rusState, "RUS", "KAZ")).toBe(true);

    // Call Allies to War: once RUS escalates UKR border conflict to full war, RUS can call allied BLR!
    applyGameCommand(rusState, "RUS", {
      type: "DIPLO_ACTION",
      targetNationId: "UKR",
      action: "DECLARE_WAR",
    });
    expect(areAtWar(rusState, "RUS", "UKR")).toBe(true);
    expect(areAtWar(rusState, "BLR", "UKR")).toBe(false);
    // By now Russia has attacked twice and faces most of NATO, so Belarus only comes if it has no choice
    expect(areAtWar(rusState, "USA", "RUS")).toBe(true);
    expect(checkCallAllyToWar(rusState, "RUS", "BLR", "UKR").ok).toBe(false);
    rusState.nations.BLR.puppetOf = "RUS";
    expect(checkCallAllyToWar(rusState, "RUS", "BLR", "UKR").ok).toBe(true);
    applyGameCommand(rusState, "RUS", {
      type: "DIPLO_ACTION",
      targetNationId: "BLR",
      action: "CALL_TO_ARMS",
      warEnemyId: "UKR",
    });
    expect(areAtWar(rusState, "BLR", "UKR")).toBe(true);

    // An ally bound by an active peace truce with an enemy cannot be called to break that truce
    rusState.nations.PRK.relations.KAZ = {
      ...rusState.nations.RUS.relations.BLR,
      stance: "NEUTRAL",
      relation: -10,
      truceUntilTick: rusState.tick + 500,
    };
    expect(checkCallAllyToWar(rusState, "RUS", "PRK", "KAZ")).toEqual({
      ok: false,
      reason: "Active truce",
    });
    applyGameCommand(rusState, "RUS", {
      type: "DIPLO_ACTION",
      targetNationId: "PRK",
      action: "CALL_TO_ARMS",
      warEnemyId: "KAZ",
    });
    expect(areAtWar(rusState, "PRK", "KAZ")).toBe(false);

    // Verify operational troop speed (~150-225 km per 24-hour game day on friendly road, never 1,200 km/day!)
    const testTank = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -99.0, lat: 38.5 }, "Speed Calibration Armor");
    const marchStart = { ...testTank.pos };
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [testTank.id],
      waypoints: [{ lon: -84.0, lat: 38.5 }],
      posture: "MOVE",
    });
    advanceContinuousFrame(state, 24, false);
    const marchedOneDayKm = haversineKm(marchStart, testTank.pos);
    expect(marchedOneDayKm).toBeGreaterThan(110);
    expect(marchedOneDayKm).toBeLessThan(240);
  });

  it("supports generational tech upgrades & Tier 1->2 UI transition, custom spawn points, warhead builds, manpower posture, and resource depletion", () => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    const usa = state.nations.USA;

    // 1) All 176 countries have a default spawnPoint near their capital; SET_SPAWN_POINT moves unit spawns!
    for (const nat of Object.values(state.nations)) {
      expect(nat.spawnPoint).toBeDefined();
    }
    const texasSpawn = { lon: -97.74, lat: 30.27 };
    applyGameCommand(state, "USA", { type: "SET_SPAWN_POINT", pos: texasSpawn });
    expect(haversineKm(usa.spawnPoint!, texasSpawn)).toBeLessThan(35);

    // Rejects setting spawn point inside foreign territory
    applyGameCommand(state, "USA", { type: "SET_SPAWN_POINT", pos: { lon: 37.62, lat: 55.75 } });
    expect(haversineKm(usa.spawnPoint!, texasSpawn)).toBeLessThan(35);

    usa.productionQueue = [];
    applyGameCommand(state, "USA", {
      type: "QUEUE_PRODUCTION",
      unitType: "SPEC_OPS",
      quantity: 1,
    });
    const beforeInfIds = new Set(
      Object.values(state.units)
        .filter((u) => u.nationId === "USA" && u.type === "SPEC_OPS")
        .map((u) => u.id),
    );
    for (let t = 0; t < TICKS_PER_DAY * 32; t++) {
      stepSimulation(state, [], false);
    }
    const spawnedInf = Object.values(state.units).find(
      (u) => u.nationId === "USA" && u.type === "SPEC_OPS" && !beforeInfIds.has(u.id),
    )!;
    expect(spawnedInf).toBeDefined();
    expect(haversineKm(spawnedInf.pos, texasSpawn)).toBeLessThan(90);

    // 2) Research UI progression (completed tech disappears & next tier appears) + Live Generational Tank & Sub Upgrades!
    const existingTank = Object.values(state.units).find(
      (u) => u.nationId === "USA" && u.type === "MECH_ARMOR",
    )!;
    const existingSub = Object.values(state.units).find(
      (u) => u.nationId === "USA" && u.type === "MISSILE_SUB",
    )!;
    const baseTankMaxHp = existingTank.maxHp;
    const baseSubMaxHp = existingSub.maxHp;
    const baseSubMag = existingSub.magazineMax;

    const techHtmlBefore = renderToStaticMarkup(
      createElement(CommandSidebar, {
        state,
        inspectedNationId: "CHN",
        activeCyberTargeting: null,
        activeTab: "TECH",
        onCommand: () => {},
        onInspectNation: () => {},
        onStartCyberTargeting: () => {},
      }),
    );
    expect(techHtmlBefore).toContain("Active Protection Armor");
    expect(techHtmlBefore).not.toContain("Amphibious Assault Fleet");

    applyGameCommand(state, "USA", { type: "START_TECH", techId: "LOGISTICS_T2" });
    expect(usa.activeResearch?.totalRD).toBeGreaterThanOrEqual(800);
    // Does NOT complete in 3 days anymore!
    for (let t = 0; t < TICKS_PER_DAY * 3; t++) {
      stepSimulation(state, [], false);
    }
    expect(usa.activeResearch?.techId).toBe("LOGISTICS_T2");

    // Finish LOGISTICS_T2 -> upgrades all existing Tanks (+20 maxHp, Mk.3) and reveals Tier 3 in UI!
    usa.activeResearch!.progressRD = usa.activeResearch!.totalRD;
    stepSimulation(state, [], false);
    expect(usa.activeResearch).toBeUndefined();
    expect(usa.researchedTechs).toContain("LOGISTICS_T2");
    expect(existingTank.maxHp).toBe(baseTankMaxHp + 20);
    expect(existingTank.upgradeTier).toBe(3);

    const techHtmlAfter = renderToStaticMarkup(
      createElement(CommandSidebar, {
        state,
        inspectedNationId: "CHN",
        activeCyberTargeting: null,
        activeTab: "TECH",
        onCommand: () => {},
        onInspectNation: () => {},
        onStartCyberTargeting: () => {},
      }),
    );
    expect(techHtmlAfter).not.toContain("Active Protection Armor");
    expect(techHtmlAfter).toContain("Amphibious Assault Fleet");

    // Research AI_CHIPS_T2 -> upgrades all existing Submarines (+25 HP, +2 missile tubes, Mk.2) and advances UI to Tier 3!
    applyGameCommand(state, "USA", { type: "START_TECH", techId: "AI_CHIPS_T2" });
    usa.activeResearch!.progressRD = usa.activeResearch!.totalRD;
    stepSimulation(state, [], false);
    expect(existingSub.maxHp).toBe(baseSubMaxHp + 25);
    expect(existingSub.magazineMax).toBe(baseSubMag + 2);
    expect(existingSub.upgradeTier).toBe(2);

    // 3) Explicit Expensive Nuclear Warhead Construction
    expect(usa.nuclearWarheads).toBeLessThanOrEqual(14);
    const warheadsBefore = usa.nuclearWarheads;
    const cashBefore = usa.treasuryB;
    applyGameCommand(state, "USA", { type: "BUILD_NUCLEAR_WARHEAD", quantity: 1 });
    expect(usa.warheadQueue?.length).toBe(1);
    expect(usa.treasuryB).toBeLessThan(cashBefore);
    usa.warheadQueue![0].progressIC = usa.warheadQueue![0].totalIC;
    stepSimulation(state, [], false);
    expect(usa.nuclearWarheads).toBe(warheadsBefore + 1);

    // 4) Posture-driven Manpower Pool & Zero-Manpower Repair Stop
    const peaceCap = usa.manpowerCapK!;
    const peacePool = usa.manpowerPoolK;
    applyGameCommand(state, "USA", { type: "SET_POLICY", mobilizationTier: 3 });
    expect(usa.manpowerCapK!).toBeGreaterThan(peaceCap * 4);
    expect(usa.manpowerPoolK).toBeGreaterThan(peacePool);

    // Damaged unit halts HP repair completely when manpowerPoolK is empty, then resumes when manpower arrives!
    existingTank.hp = 60;
    existingTank.engagedWithId = undefined;
    existingTank.encircled = false;
    existingTank.supplyStock = 1;
    usa.manpowerPoolK = 0;
    advanceContinuousFrame(state, 3, false);
    expect(existingTank.hp).toBe(60);

    usa.manpowerPoolK = 50;
    advanceContinuousFrame(state, 3, false);
    expect(existingTank.hp).toBeGreaterThan(60);
    expect(usa.manpowerPoolK).toBeLessThan(50);

    // 5) Automatic Resource Depletion Consequences: 0 Oil slows Tanks/Ships by ~65%
    const fueledTank = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -99, lat: 37 }, "Fueled Tank");
    usa.resourceShortage.ENG = 0;
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [fueledTank.id],
      waypoints: [{ lon: -90, lat: 37 }],
      posture: "MOVE",
    });
    const p0 = { ...fueledTank.pos };
    advanceContinuousFrame(state, 6, false);
    const fueledDist = haversineKm(p0, fueledTank.pos);

    const dryTank = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -99, lat: 35.5 }, "Out-of-Oil Tank");
    usa.resourceShortage.ENG = 1.0;
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [dryTank.id],
      waypoints: [{ lon: -90, lat: 35.5 }],
      posture: "MOVE",
    });
    const p1 = { ...dryTank.pos };
    advanceContinuousFrame(state, 6, false);
    const dryDist = haversineKm(p1, dryTank.pos);
    expect(dryDist).toBeLessThan(fueledDist * 0.45);

    // 6) Off-screen unit path continues rendering when camera is zoomed in on destination far away from unit.pos!
    fueledTank.pos = { lon: -122.4, lat: 37.77, altKm: 0 };
    fueledTank.waypoints = [{ lon: -77.0, lat: 38.9 }];
    state.units = { [fueledTank.id]: fueledTank };
    const canvas = createMockCanvasAndPath2D();
    let dashedPathStrokes = 0;
    let activeDash = false;
    const rawCtx = canvas.getContext("2d") as unknown as Record<string, unknown>;
    rawCtx.setLineDash = (d: number[]) => {
      activeDash = Array.isArray(d) && d.length > 0;
    };
    rawCtx.stroke = () => {
      if (activeDash) dashedPathStrokes += 1;
    };
    const renderer = new Canvas2DMapRenderer();
    renderer.mount(canvas);
    renderer.resize(1280, 720, 1);
    renderer.panTo({ lon: -77.0, lat: 38.9 }, 8.5); // Zoom onto DC so unit in California (-122.4, 37.77) is far off-screen!
    expect(renderer.geoToScreen(fueledTank.pos)?.visible).toBe(false);
    dashedPathStrokes = 0;
    renderer.render(
      state,
      {
        mapMode: "POLITICAL",
        inspectedNationId: "USA",
        selectedUnitIds: [fueledTank.id],
        selectedCityId: null,
        selectedChokepointId: null,
        hoveredGeo: null,
        marqueeRect: null,
        frontlineDrawPoints: null,
        strikeTargeting: null,
        cyberTargeting: null,
        paradropUnitId: null,
      },
      2000,
    );
    expect(dashedPathStrokes).toBeGreaterThan(0);
    renderer.dispose();
  });

  it("enforces at-sea ship reloads, strict cash city upgrades, occupied World-War nuclear DEFCON, space/cyber ops, and named save slots", async () => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    const usa = state.nations.USA;

    // 1) Ships & Subs reload automatically in mid-ocean thousands of km from any port city!
    const midOceanShip = spawnUnit(
      state,
      "USA",
      "CARRIER_GROUP",
      { lon: -40.0, lat: 30.0 },
      "Mid-Atlantic CSG",
    );
    midOceanShip.magazine = 1;
    expect(usa.researchedTechs.includes("LOGISTICS_T3")).toBe(false);
    for (let t = 0; t < 16; t++) {
      stepSimulation(state, [], false);
    }
    expect(midOceanShip.magazine).toBeGreaterThan(1);

    // 2) City upgrades are strictly disabled & rejected when player lacks cash on hand ($0 Funds)!
    const dcCity = Object.values(state.cities).find(
      (c) => c.controllerId === "USA" && c.isCapital,
    )!;
    const baseInfra = dcCity.infraLevel;
    usa.treasuryB = 5; // Below $20B cost, even though Credit Rating is AA!
    applyGameCommand(state, "USA", {
      type: "BUILD_CITY_INFRA",
      cityId: dcCity.id,
      kind: "INFRA",
    });
    expect(dcCity.infraLevel).toBe(baseInfra);
    expect(usa.treasuryB).toBe(5);

    usa.treasuryB = 50;
    applyGameCommand(state, "USA", {
      type: "BUILD_CITY_INFRA",
      cityId: dcCity.id,
      kind: "INFRA",
    });
    expect(dcCity.infraLevel).toBeGreaterThan(baseInfra);
    expect(usa.treasuryB).toBe(30);

    // 3) Nuclear-Only Clickable DEFCON System:
    //    - Non-nuclear nations cannot switch DEFCON levels at all
    //    - DEFCON 3 requires active conflict (or world DEFCON <= 3)
    //    - DEFCON 2 requires losing a war (or world DEFCON <= 2) and unlocks DEFCON 2 for peer nuclear states
    //    - DEFCON 1 requires severely losing the war (or world DEFCON 1) and unlocks nuclear release globally
    expect(state.nations.POL.nuclearWarheads).toBe(0);
    applyGameCommand(state, "POL", { type: "SET_DEFCON", level: 3 });
    expect(getNationDefcon(state.nations.POL)).toBe(5);
    expect(computeWorldDefcon(state)).toBe(4);

    // At peace, nuclear USA starts at DEFCON 4 and cannot click DEFCON 3/2/1 or authorize nukes
    expect(getNationDefcon(usa)).toBe(4);
    expect(checkNationDefconEligibility(state, "USA", 3).ok).toBe(false);
    applyGameCommand(state, "USA", { type: "SET_DEFCON", level: 3 });
    expect(getNationDefcon(usa)).toBe(4);
    expect(canActorLaunchNuclear(state, "USA").ok).toBe(false);
    applyGameCommand(state, "USA", { type: "AUTHORIZE_NUCLEAR", authorized: true });
    expect(usa.nuclearAuthorized).toBe(false);

    // Enter war with China -> USA unlocks DEFCON 3 (which unlocks DEFCON 3 for peer nuclear powers like FRA),
    // while DEFCON 2 & 1 remain locked while USA homeland is intact!
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "CHN",
      action: "ENTER_PROXY_HOSTILITY",
    });
    state.nations.USA.relations.CHN.conflictStartedDay = state.day - 15;
    state.nations.CHN.relations.USA.conflictStartedDay = state.day - 15;
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "CHN",
      action: "DECLARE_WAR",
    });
    expect(checkNationDefconEligibility(state, "USA", 3).ok).toBe(true);
    expect(checkNationDefconEligibility(state, "USA", 2).ok).toBe(false);
    applyGameCommand(state, "USA", { type: "SET_DEFCON", level: 3 });
    expect(getNationDefcon(usa)).toBe(3);
    expect(computeWorldDefcon(state)).toBe(3);
    expect(checkNationDefconEligibility(state, "FRA", 3).ok).toBe(true);

    // Lose 1 US homeland city -> USA is losing the war, unlocking DEFCON 2 (and notifying other nuclear states),
    // while DEFCON 1 & nuclear authorization remain gated until severely losing!
    const usCitiesNonCap = Object.values(state.cities).filter(
      (c) => c.countryId === "USA" && !c.isCapital,
    );
    usCitiesNonCap[0].controllerId = "CHN";
    expect(checkNationDefconEligibility(state, "USA", 2).ok).toBe(true);
    expect(checkNationDefconEligibility(state, "USA", 1).ok).toBe(false);
    applyGameCommand(state, "USA", { type: "SET_DEFCON", level: 2 });
    expect(getNationDefcon(usa)).toBe(2);
    expect(computeWorldDefcon(state)).toBe(2);
    expect(checkNationDefconEligibility(state, "FRA", 2).ok).toBe(true);
    applyGameCommand(state, "USA", { type: "AUTHORIZE_NUCLEAR", authorized: true });
    expect(usa.nuclearAuthorized).toBe(false);

    // Lose a 2nd US homeland city (severely losing the war) -> DEFCON 1 unlocks, unlocking nuclear release & peers!
    usCitiesNonCap[1].controllerId = "CHN";
    expect(checkNationDefconEligibility(state, "USA", 1).ok).toBe(true);
    applyGameCommand(state, "USA", { type: "SET_DEFCON", level: 1 });
    expect(getNationDefcon(usa)).toBe(1);
    expect(computeWorldDefcon(state)).toBe(1);
    expect(checkNationDefconEligibility(state, "FRA", 1).ok).toBe(true);
    expect(canNationUseNuclearWeapons(state, "USA").ok).toBe(true);
    applyGameCommand(state, "USA", { type: "AUTHORIZE_NUCLEAR", authorized: true });
    expect(usa.nuclearAuthorized).toBe(true);

    // 4) Orbital Space Constellation & Strategic Cyber Ops (Heist, Stuxnet, ASAT)
    usa.treasuryB = 120;
    usa.cyberBandwidth = 100;
    usa.cyberCooldowns = {};
    const isrBefore = usa.satellites?.ISR ?? 0;
    applyGameCommand(state, "USA", { type: "LAUNCH_SATELLITE", kind: "ISR" });
    expect(usa.satellites?.ISR).toBe(isrBefore + 1);

    usa.cyberBandwidth = 100;
    const cashPreHeist = usa.treasuryB;
    applyGameCommand(state, "USA", {
      type: "EXEC_CYBER_OP",
      op: "SIPHON_FUNDS",
      targetNationId: "CHN",
    });
    expect(usa.treasuryB).toBeGreaterThan(cashPreHeist);
    expect(state.nations.CHN.flags.cyber_tax_drag?.value).toBe(true);

    usa.researchedTechs.push("CYBER_T2", "CYBER_T3");
    usa.cyberBandwidth = 100;
    applyGameCommand(state, "USA", {
      type: "EXEC_CYBER_OP",
      op: "STUXNET_SABOTAGE",
      targetNationId: "CHN",
    });
    expect(state.nations.CHN.flags.cyber_sabotaged?.value).toBe(true);

    usa.cyberBandwidth = 100;
    const chnSatsBefore =
      (state.nations.CHN.satellites?.ISR ?? 0) + (state.nations.CHN.satellites?.GPS ?? 0);
    expect(chnSatsBefore).toBeGreaterThan(0);
    applyGameCommand(state, "USA", {
      type: "EXEC_CYBER_OP",
      op: "ASAT_STRIKE",
      targetNationId: "CHN",
    });
    const chnSatsAfter =
      (state.nations.CHN.satellites?.ISR ?? 0) + (state.nations.CHN.satellites?.GPS ?? 0);
    expect(chnSatsAfter).toBe(chnSatsBefore - 1);

    // 5) Named Multi-Slot Save & Load + SaveLoadDialog SSR render
    const memStore = new Map<string, string>();
    const prevLsDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: {
        getItem: (k: string) => memStore.get(k) ?? null,
        setItem: (k: string, v: string) => {
          memStore.set(k, v);
        },
        removeItem: (k: string) => {
          memStore.delete(k);
        },
        clear: () => memStore.clear(),
        key: (i: number) => Array.from(memStore.keys())[i] ?? null,
        get length() {
          return memStore.size;
        },
      } as Storage,
    });
    setSavePayloadStore(createMemoryPayloadStore());
    try {
      expect(await saveGameToSlot(state, "slot_2", "Pacific Storm 2025")).toEqual({ ok: true });
      expect(await saveGameToSlot(state, "slot_4", "Iron Curtain Defense")).toEqual({ ok: true });
      const slots = listSaveSlots();
      expect(slots[1]?.name).toBe("Pacific Storm 2025");
      expect(slots[3]?.name).toBe("Iron Curtain Defense");

      const loadedSlot2 = await loadGameFromSlot("slot_2");
      expect(loadedSlot2.ok && loadedSlot2.state.playerNationId).toBe("USA");

      const saveModalHtml = renderToStaticMarkup(
        createElement(SaveLoadDialog, {
          mode: "SAVE",
          state,
          onClose: () => {},
          onSaved: () => {},
          onLoaded: () => {},
        }),
      );
      expect(saveModalHtml).toContain("Pacific Storm 2025");
      expect(saveModalHtml).toContain("Iron Curtain Defense");

      expect(await deleteSaveSlot("slot_2")).toEqual({ ok: true });
      expect(listSaveSlots()[1]).toBeNull();
    } finally {
      if (prevLsDesc) {
        Object.defineProperty(globalThis, "localStorage", prevLsDesc);
      } else {
        delete (globalThis as unknown as { localStorage?: Storage }).localStorage;
      }
    }
  });

  it("enforces AoE border conflicts, ship-driven chokepoint disruption, volunteer AI defense, alliance split cooldowns, cyber gating, type selection, and border spread", () => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");

    // 1) SEND_ARMS_T2 & SEND_ARMS_T3 grant financial/materiel aid with bilateral cooldowns and NEVER spawn free units!
    const ukrUnitsBeforeAid = Object.values(state.units).filter((u) => u.nationId === "UKR").length;
    const ukrFundsBeforeAid = state.nations.UKR.treasuryB;
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "UKR",
      action: "SEND_ARMS_T2",
    });
    expect(state.nations.UKR.treasuryB).toBeGreaterThan(ukrFundsBeforeAid);
    expect(state.nations.USA.relations.UKR.cooldownUntilTick).toBeGreaterThan(state.tick);
    expect(Object.values(state.units).filter((u) => u.nationId === "UKR").length).toBe(ukrUnitsBeforeAid);

    // 2) Leaving an alliance sets a 180-day split cooldown & prevents AI coalitions from force-re-allying the player!
    expect(state.nations.USA.relations.GBR.stance).toBe("ALLY");
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "GBR",
      action: "NORMALIZE",
    });
    expect(state.nations.USA.relations.GBR.stance).toBe("NEUTRAL");
    expect(evaluateDiploProposalAcceptance(state, "GBR", "USA", "ALLY").reason).toBe("Recent Split");
    for (let t = 0; t < TICKS_PER_DAY * 3; t++) {
      stepSimulation(state, [], true);
    }
    expect(state.nations.USA.relations.GBR.stance).not.toBe("ALLY");

    // 3) AI Volunteer Tanks sent to China deploy near threatened fronts and actively march to intercept invaders!
    const vState = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    applyGameCommand(vState, "IND", {
      type: "DIPLO_ACTION",
      targetNationId: "CHN",
      action: "ENTER_PROXY_HOSTILITY",
    });
    vState.nations.IND.relations.CHN.conflictStartedDay = vState.day - 15;
    vState.nations.CHN.relations.IND.conflictStartedDay = vState.day - 15;
    applyGameCommand(vState, "IND", {
      type: "DIPLO_ACTION",
      targetNationId: "CHN",
      action: "DECLARE_WAR",
    });
    // Place an invading enemy armor division inside western/southern China
    spawnUnit(vState, "IND", "MECH_ARMOR", { lon: 102.7, lat: 25.0 }, "Invading Vanguard");
    const donorTank = Object.values(vState.units).find(
      (u) => u.nationId === "USA" && u.type === "MECH_ARMOR",
    )!;
    applyGameCommand(vState, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "CHN",
      action: "SEND_VOLUNTEERS",
      volunteerUnitId: donorTank.id,
    });
    expect(vState.units[donorTank.id].nationId).toBe("CHN");
    for (let t = 0; t < TICKS_PER_DAY; t++) {
      stepSimulation(vState, [], true);
    }
    expect(vState.units[donorTank.id].waypoints.length).toBeGreaterThan(0);

    // 4) Border Conflict AoE scoping, Accept/Reject Ceasefire Terms, & AI Losing Ceasefire Offer (Anti-Spam)
    const bcState = createInitialGameState("UKR");
    expect(areInHostilities(bcState, "RUS", "UKR")).toBe(true);
    // Inside Donbas frontline AoE -> units engage; deep in Siberia (> 2,500 km away) -> no combat!
    expect(canEngageAtPoint(bcState, "RUS", "UKR", { lon: 37.8, lat: 48.0 })).toBe(true);
    expect(canEngageAtPoint(bcState, "RUS", "UKR", { lon: 82.9, lat: 55.0 })).toBe(false);

    // 4a) Day-0 ceasefire is NOT a 1-click free win: unexhausted Russia rejects Ukraine keeping Kursk!
    spawnUnit(bcState, "UKR", "MECH_ARMOR", { lon: 36.18, lat: 51.73 }, "Kursk Incursion Bde");
    applyGameCommand(bcState, "UKR", {
      type: "DIPLO_ACTION",
      targetNationId: "RUS",
      action: "DEESCALATE_HOSTILITIES",
      ceasefireTerms: "RETAIN_GAINS",
    });
    expect(areInHostilities(bcState, "RUS", "UKR")).toBe(true);
    expect(
      bcState.activeEvents.some((ev) => ev.eventId === "CEASEFIRE_REJECTED_RESPONSE"),
    ).toBe(true);

    // 4b) "Give me land" rejected -> "Ok let's restore original borders" accepted!
    const finState = createInitialGameState("FIN");
    applyGameCommand(finState, "FIN", {
      type: "DIPLO_ACTION",
      targetNationId: "RUS",
      action: "ENTER_PROXY_HOSTILITY",
    });
    spawnUnit(finState, "FIN", "MECH_ARMOR", { lon: 30.8, lat: 61.7 }, "Karelia Border Bde");
    stepFrontlinesAndSupply(finState, 12, false);
    applyGameCommand(finState, "FIN", {
      type: "DIPLO_ACTION",
      targetNationId: "RUS",
      action: "DEESCALATE_HOSTILITIES",
      ceasefireTerms: "RETAIN_GAINS",
    });
    // Russia rejects ceding Karelian territory ("Stronger Reserves")
    expect(areInHostilities(finState, "FIN", "RUS")).toBe(true);
    const rejEvt = finState.activeEvents.find((ev) => ev.eventId === "CEASEFIRE_REJECTED_RESPONSE")!;
    expect(rejEvt).toBeDefined();
    // Player pivots to "Offer Original Borders Instead" -> Russia accepts & restores original borders!
    applyGameCommand(finState, "FIN", {
      type: "RESOLVE_EVENT",
      eventUid: rejEvt.uid,
      optionId: "OFFER_RESTORE_BORDERS",
    });
    expect(areInHostilities(finState, "FIN", "RUS")).toBe(false);
    expect(hasActiveTruce(finState, "FIN", "RUS")).toBe(true);
    expect(finState.occupationGrids.RUS).toBeUndefined();

    // 4c) When Russia starts losing against Ukraine, AI Russia proactively offers Restore Original Borders
    //     with a strict 75-day anti-spam cooldown!
    bcState.activeEvents = [];
    bcState.nations.RUS.warExhaustion = 44;
    for (let t = 0; t < TICKS_PER_DAY; t++) {
      stepSimulation(bcState, [], false);
    }
    const rusOffer = bcState.activeEvents.find(
      (ev) => ev.eventId === "DIPLO_PROPOSAL_CEASEFIRE" && ev.counterpartyId === "RUS",
    )!;
    expect(rusOffer).toBeDefined();
    expect(rusOffer.context?.terms).toBe("RESTORE_BORDERS");

    // Declining does NOT spam another offer across subsequent days (75-day cooldown!)
    applyGameCommand(bcState, "UKR", {
      type: "RESOLVE_EVENT",
      eventUid: rusOffer.uid,
      optionId: "DECLINE_CEASEFIRE",
    });
    for (let t = 0; t < TICKS_PER_DAY * 3; t++) {
      stepSimulation(bcState, [], false);
    }
    expect(
      bcState.activeEvents.some((ev) => ev.eventId === "DIPLO_PROPOSAL_CEASEFIRE"),
    ).toBe(false);

    // Once cooldown expires and Russia remains losing, accepting restores 100% of Ukraine's original borders!
    delete bcState.nations.RUS.flags.ceasefire_offered_UKR;
    bcState.worldFlags.last_ai_ceasefire_offer_day = -999;
    for (let t = 0; t < TICKS_PER_DAY; t++) {
      stepSimulation(bcState, [], false);
    }
    const rusOffer2 = bcState.activeEvents.find(
      (ev) => ev.eventId === "DIPLO_PROPOSAL_CEASEFIRE" && ev.counterpartyId === "RUS",
    )!;
    expect(rusOffer2).toBeDefined();
    applyGameCommand(bcState, "UKR", {
      type: "RESOLVE_EVENT",
      eventUid: rusOffer2.uid,
      optionId: "ACCEPT_CEASEFIRE",
    });
    expect(areInHostilities(bcState, "RUS", "UKR")).toBe(false);
    expect(hasActiveTruce(bcState, "RUS", "UKR")).toBe(true);
    expect(getCoreLandHeldRatio(bcState, "UKR")).toBe(1);

    // 5) Ship-Driven Chokepoint Disruption & Interested-Power Reaction Popup + Chokepoint Naval AoE Combat
    // 5a) As player Egypt: toggling Disruption ON with 0 warships in Suez AoE yields 0% disruption!
    const egyState = startCampaignForPlayer(createInitialGameState("EGY"), "EGY");
    for (const u of Object.values(egyState.units)) {
      if (
        (u.type === "CARRIER_GROUP" || u.type === "MISSILE_SUB") &&
        haversineKm(u.pos, egyState.chokepoints.SUEZ.pos) < 800
      ) {
        delete egyState.units[u.id];
      }
    }
    egyState.chokepoints.SUEZ.disruption = 0;
    applyGameCommand(egyState, "EGY", {
      type: "TOGGLE_CHOKEPOINT_DISRUPTION",
      chokepointId: "SUEZ",
    });
    expect(egyState.chokepoints.SUEZ.disruptors).toContain("EGY");
    expect(countWarshipsInChokepointAoE(egyState, egyState.chokepoints.SUEZ, "EGY")).toBe(0);
    for (let t = 0; t < TICKS_PER_DAY; t++) {
      stepSimulation(egyState, [], false);
    }
    expect(egyState.chokepoints.SUEZ.disruption).toBe(0);

    // 5b) Once Egyptian warships are on station inside Suez AoE, disruption climbs & interested player USA gets popup!
    const cpState = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    cpState.activeEvents = [];
    for (const u of Object.values(cpState.units)) {
      if (
        (u.type === "CARRIER_GROUP" || u.type === "MISSILE_SUB") &&
        haversineKm(u.pos, cpState.chokepoints.SUEZ.pos) < 800
      ) {
        delete cpState.units[u.id];
      }
    }
    cpState.chokepoints.SUEZ.disruption = 0;
    spawnUnit(cpState, "EGY", "CARRIER_GROUP", { ...cpState.chokepoints.SUEZ.pos }, "EGY Red Sea Flotilla 1");
    spawnUnit(cpState, "EGY", "CARRIER_GROUP", { lon: 32.5, lat: 29.9 }, "EGY Red Sea Flotilla 2");
    expect(countWarshipsInChokepointAoE(cpState, cpState.chokepoints.SUEZ, "EGY")).toBe(2);
    applyGameCommand(cpState, "EGY", {
      type: "TOGGLE_CHOKEPOINT_DISRUPTION",
      chokepointId: "SUEZ",
    });
    expect(cpState.chokepoints.SUEZ.disruptors).toContain("EGY");
    for (let t = 0; t < TICKS_PER_DAY * 3; t++) {
      stepSimulation(cpState, [], false);
    }
    expect(cpState.chokepoints.SUEZ.disruption).toBeGreaterThan(0.25);
    expect(cpState.activeEvents.some((ev) => ev.eventId.includes("CHOKEPOINT"))).toBe(true);

    // Authorizing Naval Hostilities lets ships fight inside the Suez AoE without global Total War in the Atlantic!
    applyGameCommand(cpState, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "EGY",
      action: "ENTER_PROXY_HOSTILITY",
    });
    expect(areAtFullWar(cpState, "USA", "EGY")).toBe(false);
    expect(canEngageAtPoint(cpState, "USA", "EGY", cpState.chokepoints.SUEZ.pos)).toBe(true);
    expect(canEngageAtPoint(cpState, "USA", "EGY", { lon: -45.0, lat: 32.0 })).toBe(false);

    // 6) Bank Heist (SIPHON_FUNDS) Unified Eligibility: blocks STRATEGIC_PARTNER & sub-30 float bandwidth
    const cyState = createInitialGameState("USA");
    cyState.nations.USA.cyberBandwidth = 80;
    expect(checkStrategicCyberOpEligibility(cyState, "USA", "UKR", "SIPHON_FUNDS")).toMatchObject({
      ok: false,
      reason: "Partner",
    });
    cyState.nations.USA.cyberBandwidth = 29.6; // Math.round would show 30, Math.floor catches 29!
    expect(checkStrategicCyberOpEligibility(cyState, "USA", "CHN", "SIPHON_FUNDS")).toMatchObject({
      ok: false,
      reason: "Need 30⚡",
    });
    cyState.nations.USA.cyberBandwidth = 35;
    expect(checkStrategicCyberOpEligibility(cyState, "USA", "CHN", "SIPHON_FUNDS").ok).toBe(true);
    applyGameCommand(cyState, "USA", {
      type: "EXEC_CYBER_OP",
      op: "SIPHON_FUNDS",
      targetNationId: "CHN",
    });
    expect(checkStrategicCyberOpEligibility(cyState, "USA", "CHN", "SIPHON_FUNDS").ok).toBe(false);

    // 7) SelectedUnitsPanel type filter + garrisoned city shortcut + Right-Click Border Distribution Spline
    const uiState = createInitialGameState("USA");
    const dc = Object.values(uiState.cities).find((c) => c.countryId === "USA" && c.isCapital)!;
    const gTank = spawnUnit(uiState, "USA", "MECH_ARMOR", { ...dc.pos }, "DC Guard Armor");
    const gInf = spawnUnit(uiState, "USA", "SPEC_OPS", { ...dc.pos }, "DC Guard Inf");
    const selPanelHtml = renderToStaticMarkup(
      createElement(SelectedUnitsPanel, {
        state: uiState,
        hud: {
          mapMode: "POLITICAL",
          inspectedNationId: "USA",
          selectedUnitIds: [gTank.id, gInf.id],
          selectedCityId: null,
          selectedChokepointId: null,
          hoveredGeo: null,
          marqueeRect: null,
          frontlineDrawPoints: null,
          strikeTargeting: null,
          cyberTargeting: null,
          paradropUnitId: null,
        },
        onHudChange: () => {},
      }),
    );
    expect(selPanelHtml).toContain("2 Selected");
    expect(selPanelHtml).toContain("Keep only Tanks");
    expect(selPanelHtml).toContain("1× Infantry");
    expect(selPanelHtml).toContain(`Select ${dc.name}`);

    const borderTanks = [
      spawnUnit(uiState, "USA", "MECH_ARMOR", { lon: -99.2, lat: 30.2 }, "1st Border Tank"),
      spawnUnit(uiState, "USA", "MECH_ARMOR", { lon: -99.2, lat: 30.2 }, "2nd Border Tank"),
      spawnUnit(uiState, "USA", "MECH_ARMOR", { lon: -99.2, lat: 30.2 }, "3rd Border Tank"),
      spawnUnit(uiState, "USA", "MECH_ARMOR", { lon: -99.2, lat: 30.2 }, "4th Border Tank"),
    ];
    const borderHit = findNearestBorderDistributionSpline(
      uiState,
      "USA",
      { lon: -99.5, lat: 27.55 },
      borderTanks.length,
    );
    expect(borderHit).not.toBeNull();
    expect(borderHit!.neighborId).toBe("MEX");
    applyGameCommand(uiState, "USA", {
      type: "MOVE_UNITS",
      unitIds: borderTanks.map((u) => u.id),
      waypoints: [borderHit!.spline[Math.floor(borderHit!.spline.length / 2)]],
      posture: "MOVE",
      frontlineSpline: borderHit!.spline,
    });
    const end0 = borderTanks[0].waypoints[borderTanks[0].waypoints.length - 1];
    const end3 = borderTanks[3].waypoints[borderTanks[3].waypoints.length - 1];
    expect(end0).toBeDefined();
    expect(end3).toBeDefined();
    expect(haversineKm(end0, end3)).toBeGreaterThan(150);

    // 8) Fractional drifted bilateral relation (e.g. 18.322614502609664) always formats as rounded integer
    uiState.nations.TUR.relations.USA = {
      ...uiState.nations.USA.relations.MEX,
      stance: "NEUTRAL",
      relation: 18.322614502609664,
    };
    uiState.nations.USA.relations.TUR = {
      ...uiState.nations.USA.relations.MEX,
      stance: "NEUTRAL",
      relation: 18.322614502609664,
    };
    const diploTurHtml = renderToStaticMarkup(
      createElement(CommandSidebar, {
        state: uiState,
        inspectedNationId: "TUR",
        activeCyberTargeting: null,
        activeTab: "DIPLO",
        onCommand: () => {},
        onInspectNation: () => {},
        onStartCyberTargeting: () => {},
      }),
    );
    expect(diploTurHtml).toContain("Opinion: +18");
    expect(diploTurHtml).toContain("Need +25 (+18)");
    expect(diploTurHtml).not.toContain("18.322");

    // 9) Pre-game Lobby highlights ONLY selected country + its active conflict opponents (never red Russia for USA/CHN),
    //    and active Campaign Hostilities render Combat AoE, Max Ground Line, and Airplane IN/OUTSIDE AOE indicators!
    const lobbyCanvas = createMockCanvasAndPath2D();
    const drawnTexts: string[] = [];
    const fillStylesUsed: string[] = [];
    const rawLobbyCtx = lobbyCanvas.getContext("2d") as unknown as Record<string, unknown>;
    rawLobbyCtx.fillText = (text: string) => {
      drawnTexts.push(String(text));
    };
    rawLobbyCtx.fill = () => {
      fillStylesUsed.push(String(rawLobbyCtx.fillStyle ?? ""));
    };
    const mapRenderer = new Canvas2DMapRenderer();
    mapRenderer.mount(lobbyCanvas);
    mapRenderer.resize(1280, 720, 1);

    const lobbyState = createInitialGameState("USA");
    fillStylesUsed.length = 0;
    mapRenderer.render(
      lobbyState,
      {
        isLobby: true,
        mapMode: "POLITICAL",
        inspectedNationId: "CHN",
        selectedUnitIds: [],
        selectedCityId: null,
        selectedChokepointId: null,
        hoveredGeo: null,
        marqueeRect: null,
        frontlineDrawPoints: null,
        strikeTargeting: null,
        cyberTargeting: null,
        paradropUnitId: null,
      },
      1000,
    );
    // Selecting China in Lobby highlights China blue and NEVER paints any country with red conflict fill!
    expect(fillStylesUsed.some((f) => f.includes("255, 68, 46") || f.includes("255, 76, 46"))).toBe(false);

    fillStylesUsed.length = 0;
    mapRenderer.render(
      lobbyState,
      {
        isLobby: true,
        mapMode: "POLITICAL",
        inspectedNationId: "UKR",
        selectedUnitIds: [],
        selectedCityId: null,
        selectedChokepointId: null,
        hoveredGeo: null,
        marqueeRect: null,
        frontlineDrawPoints: null,
        strikeTargeting: null,
        cyberTargeting: null,
        paradropUnitId: null,
      },
      1000,
    );
    // Selecting Ukraine in Lobby DOES paint its active conflict opponent Russia in red!
    expect(fillStylesUsed.some((f) => f.includes("255, 76, 46") || f.includes("255, 68, 46"))).toBe(true);

    // Campaign Hostilities as Ukraine: renders Combat AoE, Max Ground Line, and Western F-16 OUTSIDE AOE badge!
    const ukrLiveState = startCampaignForPlayer(createInitialGameState("UKR"), "UKR");
    const ukrWesternJet = Object.values(ukrLiveState.units).find(
      (u) => u.nationId === "UKR" && u.type === "STRIKE_WING",
    )!;
    mapRenderer.panTo({ lon: 34.5, lat: 49.5 }, 3.2);
    drawnTexts.length = 0;
    mapRenderer.render(
      ukrLiveState,
      {
        isLobby: false,
        mapMode: "POLITICAL",
        inspectedNationId: "RUS",
        selectedUnitIds: [ukrWesternJet.id],
        selectedCityId: null,
        selectedChokepointId: null,
        hoveredGeo: null,
        marqueeRect: null,
        frontlineDrawPoints: null,
        strikeTargeting: null,
        cyberTargeting: null,
        paradropUnitId: null,
      },
      2000,
    );
    expect(drawnTexts.some((t) => t.includes("COMBAT AOE"))).toBe(true);
    expect(drawnTexts.some((t) => t.includes("MAX GROUND LINE"))).toBe(true);
    expect(drawnTexts.some((t) => t.includes("OUTSIDE AOE"))).toBe(true);
    mapRenderer.dispose();
  });
});
