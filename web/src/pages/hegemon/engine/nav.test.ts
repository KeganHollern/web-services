import { describe, expect, it } from "vitest";

import {
  areDynamicNeighbors,
  areHostileOrAtWar,
  canEngageAtPoint,
  findNearestBorderDistributionSpline,
  getMutualBorderChains,
  getNationDynamicNeighbors,
  getStaticBorderConflictChains,
  isInBorderConflictAoE,
  minDistanceToChainsKm,
} from "./conflict";
import { Canvas2DMapRenderer } from "../renderer/canvas2d-renderer";
import { stepFrontlinesAndSupply } from "./frontline";
import { haversineKm } from "./geo";
import {
  canLandUnitEnterCountry,
  canLandUnitEnterPoint,
  computeAmphibiousPath,
  computeLandPath,
  computeOceanPath,
  getCountryAtPoint,
  getEffectiveLandOwnerAtPoint,
  isPointOnLand,
} from "./nav";
import {
  advanceContinuousFrame,
  applyGameCommand,
  createInitialGameState,
  stepSimulation,
} from "./simulation";
import { spawnUnit } from "./warfare";

describe("Land & Ocean Pathfinding and Sovereign Border Locks", () => {
  it("routes land units around seas (Florida -> Texas around Gulf of Mexico, never over ocean)", () => {
    const state = createInitialGameState("USA");
    const path = computeLandPath(state, "USA", { lon: -81.5, lat: 28.0 }, { lon: -97.5, lat: 28.5 });
    expect(path.length).toBeGreaterThan(1); // Must curve north around the Gulf!
    for (const wp of path) {
      expect(getCountryAtPoint(wp)).toBe("USA");
    }
  });

  it("blocks military units from leaving sovereign borders unless in border hostilities or escalated war", () => {
    const state = createInitialGameState("USA");
    expect(canLandUnitEnterCountry(state, "USA", "MEX")).toBe(false);

    // At peace: moving from Texas into Mexico is blocked, and out-of-the-blue DECLARE_WAR is rejected
    const peacePath = computeLandPath(state, "USA", { lon: -98.5, lat: 29.4 }, { lon: -99.1, lat: 19.4 });
    expect(peacePath).toEqual([]);
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "MEX",
      action: "DECLARE_WAR",
    });
    expect(canLandUnitEnterCountry(state, "USA", "MEX")).toBe(false);

    // Step 1: Enter Border Hostilities -> units may skirmish ONLY inside the fixed <= 115 km border strip,
    //         and NEVER roll the frontline deeper across the country without declaring Total War!
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "MEX",
      action: "ENTER_PROXY_HOSTILITY",
    });
    const borderZoneTarget = { lon: -99.6, lat: 27.2 }; // ~45 km south of Rio Grande (< 115 km)
    const monterreyMidDepth = { lon: -100.31, lat: 25.68 }; // ~195 km south of US border (> 115 km!)
    const mexicoCityDeep = { lon: -99.1, lat: 19.4 }; // ~900 km deep interior
    expect(canLandUnitEnterPoint(state, "USA", borderZoneTarget)).toBe(true);
    expect(canLandUnitEnterPoint(state, "USA", monterreyMidDepth)).toBe(false);
    expect(canLandUnitEnterPoint(state, "USA", mexicoCityDeep)).toBe(false);
    expect(computeLandPath(state, "USA", { lon: -98.5, lat: 29.4 }, borderZoneTarget).length).toBeGreaterThan(0);
    expect(computeLandPath(state, "USA", { lon: -98.5, lat: 29.4 }, monterreyMidDepth)).toEqual([]);
    expect(computeAmphibiousPath(state, "USA", { lon: -98.5, lat: 29.4 }, monterreyMidDepth)).toEqual([]);

    // CRITICAL REGRESSION CHECK: Drive a tank into `borderZoneTarget` AND paint the occupation frontline there;
    // painting the border strip MUST NOT unlock driving another step deeper into Monterrey!
    const vanguardTank = spawnUnit(state, "USA", "MECH_ARMOR", borderZoneTarget, "Rio Grande Skirmish Armor");
    for (let k = 0; k < 5; k++) {
      stepFrontlinesAndSupply(state, 12, false);
    }
    expect(state.occupationGrids.MEX?.cachedContours.length ?? 0).toBeGreaterThan(0);
    expect(canLandUnitEnterPoint(state, "USA", monterreyMidDepth)).toBe(false);
    expect(computeLandPath(state, "USA", vanguardTank.pos, monterreyMidDepth)).toEqual([]);
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [vanguardTank.id],
      waypoints: [monterreyMidDepth],
      posture: "ATTACK",
    });
    expect(vanguardTank.waypoints).toEqual([]);

    // Also verify Nov 2024 RUS <-> UKR Border Conflict blocks driving deep to Kyiv/Lviv or Moscow without Total War,
    // and maritime hostilities (USA -> CUB) block overseas amphibious land invasions without Total War!
    expect(canLandUnitEnterPoint(state, "RUS", { lon: 30.52, lat: 50.45 })).toBe(false); // Kyiv
    expect(canLandUnitEnterPoint(state, "RUS", { lon: 24.03, lat: 49.84 })).toBe(false); // Lviv
    expect(canLandUnitEnterPoint(state, "UKR", { lon: 37.62, lat: 55.75 })).toBe(false); // Moscow
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "CUB",
      action: "ENTER_PROXY_HOSTILITY",
    });
    expect(canLandUnitEnterPoint(state, "USA", { lon: -82.36, lat: 23.11 })).toBe(false);
    expect(computeAmphibiousPath(state, "USA", { lon: -81.0, lat: 26.2 }, { lon: -82.36, lat: 23.11 })).toEqual([]);

    // Step 2: After hostilities duration elapses, escalate to Total War -> full deep overland invasion unlocks!
    state.nations.USA.relations.MEX.conflictStartedDay = state.day - 15;
    state.nations.MEX.relations.USA.conflictStartedDay = state.day - 15;
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "MEX",
      action: "DECLARE_WAR",
    });
    expect(canLandUnitEnterCountry(state, "USA", "MEX")).toBe(true);
    expect(canLandUnitEnterPoint(state, "USA", monterreyMidDepth)).toBe(true);
    const warPath = computeLandPath(state, "USA", { lon: -98.5, lat: 29.4 }, mexicoCityDeep);
    expect(warPath.length).toBeGreaterThan(0);
    for (const wp of warPath) {
      const owner = getCountryAtPoint(wp);
      expect(owner === "USA" || owner === "MEX").toBe(true);
    }
  });

  it("routes boats strictly over ocean water around continents and through straits", () => {
    // Atlantic off Virginia -> Eastern Mediterranean through Gibraltar (never across Spain/France!)
    const medPath = computeOceanPath({ lon: -72, lat: 36 }, { lon: 18, lat: 35.5 });
    expect(medPath.length).toBeGreaterThan(1);
    for (const wp of medPath) {
      // Every waypoint is either open water or a narrow strait channel, never deep inland
      const inlandSpain = wp.lon > -5 && wp.lon < 3 && wp.lat > 37.5 && wp.lat < 43;
      expect(inlandSpain).toBe(false);
    }

    // Atlantic -> Pacific via Panama Canal / ocean (never cutting across continental North America!)
    const pacPath = computeOceanPath({ lon: -74, lat: 35 }, { lon: -120, lat: 33 });
    expect(pacPath.length).toBeGreaterThan(1);
    for (const wp of pacPath) {
      const inlandUSA = isPointOnLand(wp) && wp.lat > 12;
      expect(inlandUSA).toBe(false);
    }
  });

  it("paths & steers around parked friendly units and never clips/stops along tight borders", () => {
    const state = createInitialGameState("USA");

    // 1) Place a stationary friendly Radar directly between start (-98, 38) and goal (-94, 38)
    const parkedRadar = spawnUnit(state, "USA", "OTH_RADAR", { lon: -96.0, lat: 38.0 }, "Parked Radar");
    parkedRadar.waypoints = [];
    const radarOrigPos = { ...parkedRadar.pos };

    const marcher = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -98.2, lat: 38.0 }, "Bypassing Tank");
    const detourPath = computeLandPath(
      state,
      "USA",
      marcher.pos,
      { lon: -93.8, lat: 38.0 },
      new Set([marcher.id]),
    );
    // Instead of a 1-segment straight line through (-96, 38), A* plots an intermediate detour waypoint around it!
    expect(detourPath.length).toBeGreaterThan(1);
    expect(detourPath.some((wp) => Math.abs(wp.lat - 38.0) > 0.25)).toBe(true);

    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [marcher.id],
      waypoints: [{ lon: -93.8, lat: 38.0 }],
      posture: "MOVE",
    });
    for (let step = 0; step < 95; step++) {
      advanceContinuousFrame(state, 1.0, false);
    }
    // Marcher reaches goal while parked Radar remains anchored in place!
    expect(haversineKm(marcher.pos, { lon: -93.8, lat: 38.0 })).toBeLessThan(35);
    expect(haversineKm(parkedRadar.pos, radarOrigPos)).toBeLessThan(2);

    // 2) Long march right along a closed non-allied 49°N border (where a great-circle chord bows north!)
    //    Unit must NOT clip on the border and wipe its waypoints — it glides cleanly to the destination!
    state.nations.USA.relations.CAN.stance = "NEUTRAL";
    state.nations.CAN.relations.USA.stance = "NEUTRAL";
    const borderTank = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -114.0, lat: 48.75 }, "Border Guard");
    const borderGoal = { lon: -98.0, lat: 48.75 };
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [borderTank.id],
      waypoints: [borderGoal],
      posture: "MOVE",
    });
    expect(borderTank.waypoints.length).toBeGreaterThan(0);

    // Even if nudged to within 2 km of the 49°N border mid-march, border-slide recovery keeps it moving!
    for (let step = 0; step < 185; step++) {
      if (step === 15) {
        borderTank.pos = { lon: borderTank.pos.lon, lat: 48.97, altKm: 0 };
      }
      advanceContinuousFrame(state, 1.0, false);
    }
    expect(haversineKm(borderTank.pos, borderGoal)).toBeLessThan(40);
    expect(getCountryAtPoint(borderTank.pos)).toBe("USA");
  });

  it("conducts overseas naval invasions when no overland route exists and applies landing combat penalties", () => {
    const state = createInitialGameState("USA");
    const floridaStart = { lon: -81.0, lat: 26.2 };
    const havanaTarget = { lon: -82.36, lat: 23.11 };

    // At peace: both overland and amphibious routes into Cuba are blocked
    expect(computeLandPath(state, "USA", floridaStart, havanaTarget)).toEqual([]);
    expect(computeAmphibiousPath(state, "USA", floridaStart, havanaTarget)).toEqual([]);

    // Escalate hostilities -> Total War on Cuba: no overland bridge exists, so MOVE_UNITS plots an amphibious sea-lift invasion!
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "CUB",
      action: "ENTER_PROXY_HOSTILITY",
    });
    state.nations.USA.relations.CUB.conflictStartedDay = state.day - 15;
    state.nations.CUB.relations.USA.conflictStartedDay = state.day - 15;
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "CUB",
      action: "DECLARE_WAR",
    });
    expect(computeLandPath(state, "USA", floridaStart, havanaTarget)).toEqual([]);
    const amphib = computeAmphibiousPath(state, "USA", floridaStart, havanaTarget);
    expect(amphib.length).toBeGreaterThanOrEqual(3);
    expect(amphib.some((wp) => !isPointOnLand(wp))).toBe(true);

    const marines = spawnUnit(state, "USA", "MECH_ARMOR", floridaStart, "2nd Marine Amphibious Div");
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [marines.id],
      waypoints: [havanaTarget],
      posture: "ATTACK",
    });
    expect(marines.waypoints.length).toBeGreaterThanOrEqual(3);

    // Advance across Florida coast -> embarks at sea -> lands on Cuban beachhead with landing penalty!
    let sawAtSea = false;
    let sawLandingPenalty = false;
    for (let step = 0; step < 90; step++) {
      advanceContinuousFrame(state, 1.0, false);
      if (marines.atSea) sawAtSea = true;
      if (!marines.atSea && (marines.amphibiousLandingTicks ?? 0) > 0) {
        sawLandingPenalty = true;
      }
    }
    expect(sawAtSea).toBe(true);
    expect(sawLandingPenalty).toBe(true);
    expect(getCountryAtPoint(marines.pos)).toBe("CUB");

    // Verify opposed beachhead landing deals significantly less damage to defenders than normal overland combat
    const stateAmphib = createInitialGameState("USA", 777);
    const stateLand = createInitialGameState("USA", 777);
    for (const s of [stateAmphib, stateLand]) {
      s.units = {};
      applyGameCommand(s, "USA", {
        type: "DIPLO_ACTION",
        targetNationId: "CUB",
        action: "ENTER_PROXY_HOSTILITY",
      });
      s.nations.USA.relations.CUB.conflictStartedDay = s.day - 15;
      s.nations.CUB.relations.USA.conflictStartedDay = s.day - 15;
      applyGameCommand(s, "USA", {
        type: "DIPLO_ACTION",
        targetNationId: "CUB",
        action: "DECLARE_WAR",
      });
    }
    const atkAmphib = spawnUnit(stateAmphib, "USA", "MECH_ARMOR", havanaTarget, "Beach Invader");
    atkAmphib.amphibiousLandingTicks = 12;
    atkAmphib.org = 72;
    atkAmphib.posture = "ATTACK";
    const defAmphib = spawnUnit(stateAmphib, "CUB", "MECH_ARMOR", { lon: -82.1, lat: 23.05 }, "Coastal Guard");

    const atkLand = spawnUnit(stateLand, "USA", "MECH_ARMOR", havanaTarget, "Inland Attacker");
    atkLand.amphibiousLandingTicks = 0;
    atkLand.org = 100;
    atkLand.posture = "ATTACK";
    const defLand = spawnUnit(stateLand, "CUB", "MECH_ARMOR", { lon: -82.1, lat: 23.05 }, "Inland Guard");

    for (let t = 0; t < 8; t++) {
      stepSimulation(stateAmphib, [], false);
      stepSimulation(stateLand, [], false);
    }

    // Over 1 day of opposed beachhead combat, defender hit by weakened landing force retains much more HP,
    // and the landing invader takes significantly heavier casualties than an overland attacker!
    expect(defAmphib.hp).toBeGreaterThan(defLand.hp + 2.5);
    expect(atkAmphib.hp).toBeLessThan(atkLand.hp - 2.0);
  });

  it("allows placing troops in allied territories while blocking attacks/invasions from non-combatant allies until called to war", () => {
    const state = createInitialGameState("USA");
    state.units = {};

    // 1) Stationing in Allied territories works both overland (USA -> CAN) and overseas (USA -> POL)
    expect(canLandUnitEnterCountry(state, "USA", "CAN")).toBe(true);
    expect(canLandUnitEnterCountry(state, "USA", "POL")).toBe(true);
    expect(canLandUnitEnterCountry(state, "USA", "MEX")).toBe(false);

    const pathToCanada = computeLandPath(
      state,
      "USA",
      { lon: -112.0, lat: 47.5 },
      { lon: -113.5, lat: 51.0 },
    );
    expect(pathToCanada.length).toBeGreaterThan(0);

    const seaLiftToPoland = computeAmphibiousPath(
      state,
      "USA",
      { lon: -77.0, lat: 38.9 },
      { lon: 21.0, lat: 52.23 },
    );
    expect(seaLiftToPoland.length).toBeGreaterThanOrEqual(3);

    // 2) Put USA at Total War with BLR, while allied POL remains a NON-COMBATANT (at peace with BLR)
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "BLR",
      action: "ENTER_PROXY_HOSTILITY",
    });
    state.nations.USA.relations.BLR.conflictStartedDay = state.day - 15;
    state.nations.BLR.relations.USA.conflictStartedDay = state.day - 15;
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "BLR",
      action: "DECLARE_WAR",
    });
    expect(areHostileOrAtWar(state, "USA", "BLR")).toBe(true);
    expect(areHostileOrAtWar(state, "POL", "BLR")).toBe(false);

    const polPos = { lon: 22.85, lat: 52.1 }; // Eastern Poland
    const blrBorderPos = { lon: 23.85, lat: 52.1 }; // Brest, Belarus (~68 km across Polish border)
    const minskPos = { lon: 27.56, lat: 53.9 };

    const usTankInPol = spawnUnit(state, "USA", "MECH_ARMOR", polPos, "US V Corps Forward Armor");
    const usSrbmInPol = spawnUnit(state, "USA", "MISSILE_COMPLEX", { lon: 21.5, lat: 52.2 }, "US PrSM Battery");
    const usParaInPol = spawnUnit(state, "USA", "SPEC_OPS", { lon: 22.0, lat: 52.15 }, "US 173rd Airborne");
    const blrTank = spawnUnit(state, "BLR", "MECH_ARMOR", blrBorderPos, "BLR Border Guard");

    // Non-combatant Poland blocks overland attack, amphibious launch, paradrop, melee ZoC, and missile strikes!
    expect(computeLandPath(state, "USA", usTankInPol.pos, minskPos)).toEqual([]);
    expect(computeLandPath(state, "USA", usTankInPol.pos, blrBorderPos)).toEqual([]);
    expect(computeAmphibiousPath(state, "USA", usTankInPol.pos, minskPos)).toEqual([]);
    expect(canEngageAtPoint(state, "USA", "BLR", usTankInPol.pos, blrTank.pos)).toBe(false);
    expect(canEngageAtPoint(state, "BLR", "USA", blrTank.pos, usTankInPol.pos)).toBe(false);

    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [usTankInPol.id],
      waypoints: [minskPos],
      posture: "ATTACK",
    });
    expect(usTankInPol.waypoints).toEqual([]);

    applyGameCommand(state, "USA", {
      type: "PARADROP_UNIT",
      unitId: usParaInPol.id,
      target: minskPos,
    });
    expect(getCountryAtPoint(usParaInPol.pos)).toBe("POL");

    applyGameCommand(state, "USA", {
      type: "LAUNCH_STRIKE",
      launcherIds: [usSrbmInPol.id],
      target: minskPos,
      salvoSize: 2,
      warhead: "CONVENTIONAL",
    });
    expect(Object.keys(state.strikes).length).toBe(0);

    // Step simulation ticks: neither side shoots across non-combatant Poland's border!
    for (let t = 0; t < 4; t++) {
      stepSimulation(state, [], false);
    }
    expect(usTankInPol.hp).toBe(usTankInPol.maxHp);
    expect(blrTank.hp).toBe(blrTank.maxHp);
    expect(Object.keys(state.strikes).length).toBe(0);

    // 3) Call Poland into the war (CALL_TO_ARMS): now USA and POL are co-belligerents and fight together!
    state.nations.USA.relations.BLR.warStartedBy = "BLR"; // Poland would not follow the USA into an attack
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "POL",
      action: "CALL_TO_ARMS",
      warEnemyId: "BLR",
    });
    expect(areHostileOrAtWar(state, "POL", "BLR")).toBe(true);
    expect(canEngageAtPoint(state, "USA", "BLR", usTankInPol.pos, blrTank.pos)).toBe(true);
    expect(computeLandPath(state, "USA", usTankInPol.pos, minskPos).length).toBeGreaterThan(0);

    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [usTankInPol.id],
      waypoints: [minskPos],
      posture: "ATTACK",
    });
    expect(usTankInPol.waypoints.length).toBeGreaterThan(0);

    applyGameCommand(state, "USA", {
      type: "LAUNCH_STRIKE",
      launcherIds: [usSrbmInPol.id],
      target: minskPos,
      salvoSize: 2,
      warhead: "CONVENTIONAL",
    });
    expect(Object.keys(state.strikes).length).toBeGreaterThan(0);

    // 4) Leaving an alliance repatriates troops stationed in that former ally back home
    const usTankInCan = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -113.5, lat: 51.0 }, "US Calgary Detachment");
    expect(getCountryAtPoint(usTankInCan.pos)).toBe("CAN");
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "CAN",
      action: "NORMALIZE",
    });
    expect(getCountryAtPoint(usTankInCan.pos)).toBe("USA");
  });

  it("shifts borders on ceasefire after hostilities and positions right-click border units along the new frontline instead of the old border", () => {
    const state = createInitialGameState("USA");
    state.units = {};

    // Start Border Hostilities with Mexico and push 3 US armor divisions ~75 km south of the Rio Grande
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "MEX",
      action: "ENTER_PROXY_HOSTILITY",
    });

    const t1 = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -100.3, lat: 27.6 }, "1st Rio Vanguard");
    const t2 = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -99.65, lat: 27.05 }, "2nd Rio Vanguard");
    const t3 = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -98.95, lat: 26.55 }, "3rd Rio Vanguard");
    const t4 = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -98.5, lat: 29.4 }, "4th Reserve Armor");

    for (let k = 0; k < 5; k++) {
      stepFrontlinesAndSupply(state, 12, false);
    }

    // Cease hostilities -> borders shift & freeze onto the new occupied frontline!
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "MEX",
      action: "DEESCALATE_HOSTILITIES",
    });
    expect(areHostileOrAtWar(state, "USA", "MEX")).toBe(false);

    const mexGrid = state.occupationGrids.MEX;
    expect(mexGrid).toBeDefined();
    const usContour = mexGrid.cachedContours.find((c) => c.occupierId === "USA");
    expect(usContour).toBeDefined();
    expect(usContour!.intensity).toBe(0);
    expect(usContour!.frontlines.length).toBeGreaterThan(0);

    // Vanguard units stay inside newly shifted USA-occupied territory (not ejected back across old border!)
    expect(getEffectiveLandOwnerAtPoint(state, { lon: -99.65, lat: 27.05 })).toBe("USA");
    expect(canLandUnitEnterPoint(state, "USA", { lon: -99.65, lat: 27.05 })).toBe(true);
    expect(canLandUnitEnterPoint(state, "USA", { lon: -99.65, lat: 25.2 })).toBe(false);

    // Old pre-war Rio Grande border seam (-99.5, 27.55) now has USA on BOTH sides -> ignored as an erased seam!
    const oldBorderCheck = findNearestBorderDistributionSpline(
      state,
      "USA",
      { lon: -99.5, lat: 27.55 },
      4,
      32,
    );
    expect(oldBorderCheck).toBeNull();

    // Clicking the NEW shifted frontline snaps directly onto the new border between USA-occupied land and MEX!
    const fl = usContour!.frontlines[0];
    const flMid = fl[Math.floor(fl.length / 2)];
    const newBorderHit = findNearestBorderDistributionSpline(state, "USA", flMid, 4, 68);
    expect(newBorderHit).not.toBeNull();
    expect(newBorderHit!.neighborId).toBe("MEX");

    // Verify unified spline hugs the new shifted frontline inside USA-controlled territory (NOT the old border!)
    // AND stretches across the full live border with MEX!
    expect(minDistanceToChainsKm(flMid, [newBorderHit!.spline])).toBeLessThan(35);
    expect(minDistanceToChainsKm({ lon: -99.5, lat: 27.55 }, [newBorderHit!.spline])).toBeGreaterThan(35);
    expect(
      haversineKm(
        newBorderHit!.spline[0],
        newBorderHit!.spline[newBorderHit!.spline.length - 1],
      ),
    ).toBeGreaterThan(1000);
    for (const spPt of newBorderHit!.spline) {
      expect(canLandUnitEnterPoint(state, "USA", spPt)).toBe(true);
    }

    const midSplinePt = newBorderHit!.spline[Math.floor(newBorderHit!.spline.length / 2)];
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [t1.id, t2.id, t3.id, t4.id],
      waypoints: [midSplinePt],
      frontlineSpline: newBorderHit!.spline,
      posture: "MOVE",
    });
    expect(t4.waypoints.length).toBeGreaterThan(0);
    const t4Dest = t4.waypoints[t4.waypoints.length - 1];
    expect(getEffectiveLandOwnerAtPoint(state, t4Dest)).toBe("USA");
  });

  it("stretches right-click border placement across the full unified length of homeland + annexed countries along a neighbor's border", () => {
    const state = createInitialGameState("POL");
    state.units = {};

    // Annex Lithuania (LTU) and Latvia (LVA) into Poland (POL)
    for (const annexedId of ["LTU", "LVA"] as const) {
      state.nations[annexedId].alive = false;
      delete state.occupationGrids[annexedId];
      state.nations.POL.occupations[annexedId] = {
        originalOwnerId: annexedId,
        occupierId: "POL",
        law: "LOCAL_AUTONOMY",
        resistance: 12,
        garrisonFulfillment: 1,
        highResistanceDays: 0,
        inExile: false,
      };
      for (const city of Object.values(state.cities)) {
        if (city.countryId === annexedId) {
          city.controllerId = "POL";
        }
      }
    }

    // 1) Internal absorbed POL <-> LTU original border is no longer a live outer border!
    const internalPolLtu = getMutualBorderChains("POL", "LTU")[0];
    expect(internalPolLtu).toBeDefined();
    const internalMid = internalPolLtu[Math.floor(internalPolLtu.length / 2)];
    expect(findNearestBorderDistributionSpline(state, "POL", internalMid, 4, 24)).toBeNull();

    // 2) Right-clicking the Belarus (BLR) border inside annexed Lithuania snaps to the FULL unified
    //    (POL + annexed LTU + annexed LVA) <-> BLR border — NOT trapped inside LTU's borders!
    const ltuBlrChain = getMutualBorderChains("LTU", "BLR")[0];
    expect(ltuBlrChain).toBeDefined();
    const clickInAnnexedLtu = ltuBlrChain[Math.floor(ltuBlrChain.length / 2)];
    const unifiedHit = findNearestBorderDistributionSpline(state, "POL", clickInAnnexedLtu, 4, 62);
    expect(unifiedHit).not.toBeNull();
    expect(unifiedHit!.neighborId).toBe("BLR");

    const baseCountriesTouched = new Set(
      unifiedHit!.spline.map((pt) => getCountryAtPoint(pt)).filter(Boolean),
    );
    expect(baseCountriesTouched.has("POL")).toBe(true);
    expect(baseCountriesTouched.has("LTU")).toBe(true);
    expect(baseCountriesTouched.has("LVA")).toBe(true);

    // Ordering 4 Polish divisions onto that border spreads them across homeland POL through annexed LTU & LVA!
    const divs = [
      spawnUnit(state, "POL", "MECH_ARMOR", { lon: 21.0, lat: 52.2 }, "1st Polish Div"),
      spawnUnit(state, "POL", "MECH_ARMOR", { lon: 21.6, lat: 52.8 }, "2nd Polish Div"),
      spawnUnit(state, "POL", "MECH_ARMOR", { lon: 23.9, lat: 54.9 }, "3rd Polish Div"),
      spawnUnit(state, "POL", "MECH_ARMOR", { lon: 24.1, lat: 56.9 }, "4th Polish Div"),
    ];
    applyGameCommand(state, "POL", {
      type: "MOVE_UNITS",
      unitIds: divs.map((d) => d.id),
      waypoints: [clickInAnnexedLtu],
      frontlineSpline: unifiedHit!.spline,
      posture: "MOVE",
    });

    const destBaseCountries = new Set(
      divs.map((d) => getCountryAtPoint(d.waypoints[d.waypoints.length - 1])).filter(Boolean),
    );
    expect(destBaseCountries.has("POL")).toBe(true);
    expect(destBaseCountries.has("LVA") || destBaseCountries.has("LTU")).toBe(true);
    expect(
      haversineKm(
        divs[0].waypoints[divs[0].waypoints.length - 1],
        divs[3].waypoints[divs[3].waypoints.length - 1],
      ),
    ).toBeGreaterThan(420);
  });

  it("passes head-on columns cleanly, settles sequential units onto occupied spots without stalling, and holds multi-unit city siege rings", () => {
    const state = createInitialGameState("USA");
    state.units = {};

    // 1) Head-on friendly columns crossing directly through each other (plus grounded air wing on centerline)
    const east1 = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -99.4, lat: 38.0 }, "Eastbound 1");
    const east2 = spawnUnit(state, "USA", "SPEC_OPS", { lon: -99.9, lat: 38.0 }, "Eastbound 2");
    const west1 = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -96.6, lat: 38.0 }, "Westbound 1");
    const west2 = spawnUnit(state, "USA", "SPEC_OPS", { lon: -96.1, lat: 38.0 }, "Westbound 2");
    const airWing = spawnUnit(state, "USA", "STRIKE_WING", { lon: -98.0, lat: 38.0 }, "Grounded Wing");
    const airOrigPos = { ...airWing.pos };

    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [east1.id, east2.id],
      waypoints: [{ lon: -96.2, lat: 38.0 }],
      posture: "MOVE",
    });
    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [west1.id, west2.id],
      waypoints: [{ lon: -99.8, lat: 38.0 }],
      posture: "MOVE",
    });

    for (let step = 0; step < 320; step++) {
      advanceContinuousFrame(state, 0.05, false); // high-FPS sub-steps (tests zero high-refresh repulsion stall!)
    }
    for (let step = 0; step < 160; step++) {
      advanceContinuousFrame(state, 0.5, false);
    }

    // All 4 crossing units cleanly complete their march (never stuck on one another) and never push grounded air wings!
    for (const u of [east1, east2, west1, west2]) {
      expect(u.waypoints.length).toBe(0);
    }
    expect(haversineKm(east1.pos, { lon: -96.2, lat: 38.0 })).toBeLessThan(95);
    expect(haversineKm(west1.pos, { lon: -99.8, lat: 38.0 })).toBeLessThan(95);
    expect(haversineKm(airWing.pos, airOrigPos)).toBeLessThan(1);

    // 2) Sequential single-unit orders onto the exact same occupied rally point settle cleanly & keep anchor planted
    state.units = {};
    const rallyPt = { lon: -97.0, lat: 36.0 };
    const parkedAnchor = spawnUnit(state, "USA", "MECH_ARMOR", rallyPt, "Rally Anchor");
    const anchorStart = { ...parkedAnchor.pos };
    const seqTankA = spawnUnit(state, "USA", "MECH_ARMOR", { lon: -98.8, lat: 36.0 }, "Reinforcement A");
    const seqTankB = spawnUnit(state, "USA", "SPEC_OPS", { lon: -97.0, lat: 34.6 }, "Reinforcement B");
    const slowSam = spawnUnit(state, "USA", "SAM_ABM", { lon: -95.7, lat: 36.0 }, "Slow SAM");

    for (const u of [seqTankA, seqTankB, slowSam]) {
      applyGameCommand(state, "USA", {
        type: "MOVE_UNITS",
        unitIds: [u.id],
        waypoints: [rallyPt],
        posture: "MOVE",
      });
    }

    for (let step = 0; step < 140; step++) {
      advanceContinuousFrame(state, 0.5, false);
    }

    // Every arriving unit completes arrival (`waypoints.length === 0`), settles apart, and leaves anchor unpushed!
    expect(haversineKm(parkedAnchor.pos, anchorStart)).toBeLessThan(2);
    for (const u of [seqTankA, seqTankB, slowSam]) {
      expect(u.waypoints.length).toBe(0);
      expect(u.posture).toBe("HOLD");
      expect(haversineKm(u.pos, parkedAnchor.pos)).toBeGreaterThan(36);
      expect(haversineKm(u.pos, rallyPt)).toBeLessThan(120);
    }
    expect(haversineKm(seqTankA.pos, seqTankB.pos)).toBeGreaterThan(36);

    // 3) Multi-unit enemy city siege: divisions surround city inside <= 110 km siege ring without endlessly re-piling onto center
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "MEX",
      action: "ENTER_PROXY_HOSTILITY",
    });
    state.nations.USA.relations.MEX.conflictStartedDay = state.day - 15;
    state.nations.MEX.relations.USA.conflictStartedDay = state.day - 15;
    applyGameCommand(state, "USA", {
      type: "DIPLO_ACTION",
      targetNationId: "MEX",
      action: "DECLARE_WAR",
    });

    const mexCity = Object.values(state.cities).find((c) => c.countryId === "MEX")!;
    const s1 = spawnUnit(state, "USA", "MECH_ARMOR", { lon: mexCity.pos.lon, lat: mexCity.pos.lat + 1.1 }, "Siege 1");
    const s2 = spawnUnit(state, "USA", "MECH_ARMOR", { lon: mexCity.pos.lon - 0.65, lat: mexCity.pos.lat + 1.1 }, "Siege 2");
    const s3 = spawnUnit(state, "USA", "MECH_ARMOR", { lon: mexCity.pos.lon + 0.65, lat: mexCity.pos.lat + 1.1 }, "Siege 3");

    applyGameCommand(state, "USA", {
      type: "MOVE_UNITS",
      unitIds: [s1.id, s2.id, s3.id],
      waypoints: [mexCity.pos],
      posture: "ATTACK",
      targetCityId: mexCity.id,
    });

    for (let step = 0; step < 150; step++) {
      advanceContinuousFrame(state, 0.5, false);
    }

    for (const s of [s1, s2, s3]) {
      expect(s.waypoints.length).toBe(0);
      expect(haversineKm(s.pos, mexCity.pos)).toBeLessThanOrEqual(105);
    }
    expect(haversineKm(s1.pos, s2.pos)).toBeGreaterThan(36);
    expect(haversineKm(s2.pos, s3.pos)).toBeGreaterThan(36);
  });

  it("integrates annexed countries across hostilities AoEs, supply, dynamic neighbors, and dashed border rendering (Ukraine -> Belarus -> Poland)", () => {
    const state = createInitialGameState("UKR");
    // Notice UKR starts Nov 2024 with `state.occupationGrids.UKR` active in Donbas/Crimea!
    expect(state.occupationGrids.UKR).toBeDefined();

    // Ukraine defeats and annexes Belarus via PEACE DEAL (even if troops only stood on Minsk without walking every forest cell)
    const minsk = Object.values(state.cities).find((c) => c.countryId === "BLR")!;
    minsk.controllerId = "UKR";
    state.pendingPeaceDeals.push({
      id: "peace_BLR_annex",
      victorId: "UKR",
      loserId: "BLR",
      warScore: 100,
      createdDay: state.day,
    });
    applyGameCommand(state, "UKR", {
      type: "RESOLVE_PEACE_DEAL",
      peaceDealId: "peace_BLR_annex",
      settlement: "ANNEX",
    });

    // 0-city defeated country is 100% cleanly annexed (no partial wilderness sliver left behind!)
    expect(state.nations.BLR.alive).toBe(false);
    expect(state.occupationGrids.BLR).toBeUndefined();
    expect(Boolean(state.nations.UKR.occupations.BLR)).toBe(true);

    // 1) Dynamic neighbors of Ukraine now include Lithuania & Latvia via annexed Belarus!
    const ukrNeighbors = getNationDynamicNeighbors(state, "UKR");
    expect(ukrNeighbors).toContain("POL");
    expect(ukrNeighbors).toContain("LTU");
    expect(ukrNeighbors).toContain("LVA");
    expect(areDynamicNeighbors(state, "UKR", "LTU")).toBe(true);

    // 2) Ukrainian tanks stationed in Minsk / Brest inside annexed Belarus stay 100% supplied & NEVER encircled!
    const tankInBrest = spawnUnit(state, "UKR", "MECH_ARMOR", { lon: 23.95, lat: 52.15 }, "UKR Brest Armor");
    const tankInMinsk = spawnUnit(state, "UKR", "MECH_ARMOR", { lon: 27.56, lat: 53.9 }, "UKR Minsk Armor");
    stepFrontlinesAndSupply(state, 3, true);
    expect(minsk.encircled).toBe(false);
    expect(minsk.supplyConnected).toBeGreaterThan(0.9);
    expect(tankInBrest.encircled).toBe(false);
    expect(tankInMinsk.encircled).toBe(false);
    expect(tankInMinsk.supplyStock).toBeGreaterThan(0.9);

    // 3) Start Hostilities against Poland (first drop NATO/partner stance if any, ensure sufficient PP)
    state.nations.UKR.politicalPower = 100;
    applyGameCommand(state, "UKR", {
      type: "DIPLO_ACTION",
      targetNationId: "POL",
      action: "ENTER_PROXY_HOSTILITY",
    });

    // Static border conflict chains MUST include BOTH original UKR<->POL AND newly annexed BLR<->POL!
    const conflictChains = getStaticBorderConflictChains(state, "UKR", "POL");
    const blrPolBorder = getMutualBorderChains("BLR", "POL")[0];
    expect(blrPolBorder).toBeDefined();
    const blrPolMid = blrPolBorder[Math.floor(blrPolBorder.length / 2)];
    expect(minDistanceToChainsKm(blrPolMid, conflictChains)).toBeLessThan(5);

    // Combat AoE (215 km) & Max Ground Line (115 km) now cover northern Poland opposite annexed Belarus!
    const bialystokSector = { lon: 23.16, lat: 53.13 }; // ~45 km inside NE Poland opposite annexed Belarus!
    const poznanDeep = { lon: 16.92, lat: 52.4 }; // ~450 km deep in western Poland (outside 115 km skirmish strip)
    expect(isInBorderConflictAoE(state, "UKR", "POL", tankInBrest.pos)).toBe(true);
    expect(isInBorderConflictAoE(state, "UKR", "POL", bialystokSector)).toBe(true);
    expect(canEngageAtPoint(state, "UKR", "POL", tankInBrest.pos, bialystokSector)).toBe(true);
    expect(canLandUnitEnterPoint(state, "UKR", bialystokSector)).toBe(true);
    expect(canLandUnitEnterPoint(state, "UKR", poznanDeep)).toBe(false);
    expect(computeLandPath(state, "UKR", tankInBrest.pos, bialystokSector).length).toBeGreaterThan(0);

    // Polish troops can also counter-skirmish <= 115 km into annexed Belarus (but NOT deep to Vitebsk!)
    const grodnoInAnnexedBlr = { lon: 23.83, lat: 53.67 }; // ~20 km inside annexed BLR from Poland
    const vitebskDeepInBlr = { lon: 30.2, lat: 55.19 }; // ~450 km deep in eastern BLR
    expect(canLandUnitEnterPoint(state, "POL", grodnoInAnnexedBlr)).toBe(true);
    expect(canLandUnitEnterPoint(state, "POL", vitebskDeepInBlr)).toBe(false);

    // 4) Verify Canvas2DMapRenderer draws dashed internal UKR<->BLR border & unified hostility AoE cleanly
    if (typeof globalThis.Path2D === "undefined") {
      class MockPath2D {
        moveTo() {}
        lineTo() {}
        closePath() {}
        arc() {}
        rect() {}
      }
      (globalThis as unknown as { Path2D: unknown }).Path2D = MockPath2D;
    }
    const lineDashesSeen: number[][] = [];
    const noop = () => {};
    const ctx = new Proxy(
      {
        canvas: { width: 1280, height: 720 },
        createLinearGradient: () => ({ addColorStop: noop }),
        createRadialGradient: () => ({ addColorStop: noop }),
        createPattern: () => ({}),
        measureText: (t: string) => ({ width: t.length * 7 }),
        setLineDash: (d: number[]) => {
          if (d.length > 0) lineDashesSeen.push(d);
        },
      },
      {
        get(target, prop) {
          return prop in target ? (target as Record<string | symbol, unknown>)[prop] : noop;
        },
        set(target, prop, val) {
          (target as Record<string | symbol, unknown>)[prop] = val;
          return true;
        },
      },
    );
    const mockCanvas = {
      width: 1280,
      height: 720,
      style: {},
      getContext: () => ctx,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    } as unknown as HTMLCanvasElement;
    const renderer = new Canvas2DMapRenderer();
    renderer.mount(mockCanvas);
    renderer.panTo({ lon: 26.5, lat: 51.8 }, 3.6);
    renderer.render(
      state,
      {
        isLobby: false,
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
    expect(lineDashesSeen.length).toBeGreaterThan(0);
    renderer.dispose();
  });
});
