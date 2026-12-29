import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Canvas2DMapRenderer } from "../renderer/canvas2d-renderer";
import { EventDialog } from "../ui/event-dialog";
import { haversineKm, slerpGeo } from "./geo";
import {
  computeAmphibiousPath,
  computeLandPath,
  computeOceanPath,
  getCountryAtPoint,
  isNavigableWaterPoint,
} from "./nav";
import {
  createMemoryPayloadStore,
  deleteSaveSlot,
  listSaveSlots,
  loadGameFromSlot,
  migrateOldSaves,
  saveGameToSlot,
  setSavePayloadStore,
  type SavePayloadStore,
} from "./saves";
import { createInitialGameState, startCampaignForPlayer, stepSimulation } from "./simulation";
import type {
  GameState,
  GeoPoint,
  HudOverlayState,
  NationId,
  StrikeState,
  UnitState,
  UnitType,
} from "./types";
import { advanceContinuousMotion } from "./warfare";

const OLD_SLOTS_KEY = "lystic_hegemon_save_slots_v1";
const OLD_SINGLE_KEY = "lystic_hegemon_save_v1";

function setWar(state: GameState, a: NationId, b: NationId): void {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ]) {
    state.nations[from].relations[to] = {
      stance: "DECLARED_WAR",
      relation: -80,
      threat: 50,
      tariffExtra: 0,
      guarantee: false,
      advisorTier: 0,
      fundingOpposition: false,
      fundingSeparatists: false,
      truceUntilTick: 0,
      cooldownUntilTick: 0,
      conflictStartedDay: 0,
    };
  }
}

describe("save slots", () => {
  let local: Map<string, string>;
  let store: SavePayloadStore;
  const state = createInitialGameState("USA");

  beforeEach(() => {
    local = new Map();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => local.get(k) ?? null,
      setItem: (k: string, v: string) => void local.set(k, v),
      removeItem: (k: string) => void local.delete(k),
    });
    store = createMemoryPayloadStore();
    setSavePayloadStore(store);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const names = () => listSaveSlots().map((slot) => slot?.name ?? null);

  it("only fills the slot that was saved to, and a deleted slot 1 stays deleted", async () => {
    await saveGameToSlot(state, "slot_1", "One");
    await saveGameToSlot(state, "slot_2", "Two");
    expect(names()).toEqual(["One", "Two", null, null, null]);

    expect(await deleteSaveSlot("slot_1")).toEqual({ ok: true });
    expect(names()).toEqual([null, "Two", null, null, null]);
    expect(await store.get("slot_1")).toBeNull();
    expect((await loadGameFromSlot("slot_1")).ok).toBe(false);
  });

  it("holds five large campaigns while localStorage only gets a small index", async () => {
    for (const id of ["slot_1", "slot_2", "slot_3", "slot_4", "slot_5"] as const) {
      expect(await saveGameToSlot(state, id, id)).toEqual({ ok: true });
    }
    expect([...local.values()].join("").length).toBeLessThan(5000);
    const loaded = await loadGameFromSlot("slot_5");
    expect(loaded.ok && loaded.state.stateHash).toBe(state.stateHash);
  });

  it("saves the moment the button was pressed, even if the game runs on while writing", async () => {
    const running = structuredClone(state);
    const saving = saveGameToSlot(running, "slot_3");
    running.day = 999;
    await saving;
    const loaded = await loadGameFromSlot("slot_3");
    expect(loaded.ok && loaded.state.day).toBe(state.day);
  });

  it("reports a full disk and keeps the previous save", async () => {
    await saveGameToSlot(state, "slot_1", "Good");
    const quotaError = () => new DOMException("The quota has been exceeded.", "QuotaExceededError");

    const put = vi.spyOn(store, "put").mockRejectedValueOnce(quotaError());
    const full = await saveGameToSlot(state, "slot_2", "Too big");
    expect(full.ok === false && full.error).toContain("storage is full");
    expect(names()).toEqual(["Good", null, null, null, null]);
    put.mockRestore();

    // The payload fits but the index does not: the slot must go back to what the index still says
    const later = structuredClone(state);
    later.day = 77;
    vi.stubGlobal("localStorage", {
      ...localStorage,
      setItem: () => {
        throw quotaError();
      },
    });
    expect((await saveGameToSlot(later, "slot_1", "Later")).ok).toBe(false);
    expect(names()[0]).toBe("Good");
    const loaded = await loadGameFromSlot("slot_1");
    expect(loaded.ok && loaded.state.day).toBe(state.day);
  });

  it("reports failed loads and deletes", async () => {
    await saveGameToSlot(state, "slot_1", "Good");
    await store.put("slot_1", "{ broken");
    const damaged = await loadGameFromSlot("slot_1");
    expect(damaged.ok === false && damaged.error).toContain("damaged");

    vi.spyOn(store, "delete").mockRejectedValueOnce(new Error("blocked"));
    expect((await deleteSaveSlot("slot_1")).ok).toBe(false);
    expect(names()[0]).toBe("Good");
  });

  it("moves old slots over once, without reviving the leftover single-campaign copy", async () => {
    const meta = { nationId: "USA", nationName: "United States", nationColor: "#fff", simDateStr: "2024-11-06" };
    const old = { slot_3: { ...meta, slotId: "slot_3", name: "Old", day: 0, defcon: 3, savedAtUtcMs: 5, state } };
    local.set(OLD_SLOTS_KEY, JSON.stringify(old));
    local.set(OLD_SINGLE_KEY, JSON.stringify(state));

    expect(await migrateOldSaves()).toEqual({ ok: true });
    expect(names()).toEqual([null, null, "Old", null, null]);
    expect(local.has(OLD_SLOTS_KEY) || local.has(OLD_SINGLE_KEY)).toBe(false);
    expect((await loadGameFromSlot("slot_3")).ok).toBe(true);
  });

  it("moves a save from before slots existed into slot 1", async () => {
    local.set(OLD_SINGLE_KEY, JSON.stringify(state));
    expect(await migrateOldSaves()).toEqual({ ok: true });
    expect(names()[0]).toBe("United States Campaign");
    expect(local.has(OLD_SINGLE_KEY)).toBe(false);
  });

  it("keeps old saves in place when they cannot be moved, and finishes on the next visit", async () => {
    local.set(OLD_SINGLE_KEY, JSON.stringify(state));
    vi.spyOn(store, "put").mockRejectedValueOnce(new Error("blocked"));
    expect((await migrateOldSaves()).ok).toBe(false);
    expect(local.has(OLD_SINGLE_KEY)).toBe(true);

    setSavePayloadStore(store); // A fresh page load
    expect(await migrateOldSaves()).toEqual({ ok: true });
    expect(names()[0]).toBe("United States Campaign");
  });
});

describe("straits", () => {
  const state = createInitialGameState("USA");
  const proto = Object.values(state.units)[0];
  const at = ([lon, lat]: readonly [number, number]): GeoPoint => ({ lon, lat });

  /** Sends one lone unit down `path` and returns how far from its end it stopped. */
  function travel(nationId: NationId, type: UnitType, from: GeoPoint, path: GeoPoint[], atSea = false): number {
    const unit: UnitState = {
      ...structuredClone(proto),
      nationId,
      type,
      pos: { ...from, altKm: 0 },
      waypoints: path.map((p) => ({ ...p })),
      posture: "MOVE",
      atSea,
      engagedWithId: undefined,
      targetUnitId: undefined,
      targetCityId: undefined,
    };
    const world: GameState = { ...state, units: { [unit.id]: unit } };
    const lengthKm = path.reduce((sum, p, i) => sum + haversineKm(i === 0 ? from : path[i - 1], p), 0);
    for (let h = 0; h < 200 + lengthKm / 8 && unit.waypoints.length > 0; h += 0.5) {
      advanceContinuousMotion(world, 0.5);
    }
    return haversineKm(unit.pos, path[path.length - 1]);
  }

  /** Kilometers of the planned route that the movement code would refuse to cross. */
  function blockedKm(from: GeoPoint, path: GeoPoint[], isOpen: (p: GeoPoint) => boolean): number {
    let blocked = 0;
    path.forEach((to, i) => {
      const start = i === 0 ? from : path[i - 1];
      const km = haversineKm(start, to);
      for (let d = 1; d < km; d++) if (!isOpen(slerpGeo(start, to, d / km))) blocked += 1;
    });
    return blocked;
  }

  // One entry for each box in MARITIME_CHANNELS
  const channels: ReadonlyArray<readonly [string, readonly [number, number], readonly [number, number]]> = [
    ["Gibraltar", [0, 36.6], [-9, 36]],
    ["Suez", [32.25, 32.25], [36.75, 24.75]],
    ["Dardanelles, Marmara and Bosporus", [25, 39.2], [31, 42.6]],
    ["Bab el-Mandeb", [41, 15.2], [46, 12.2]],
    ["Hormuz", [54, 26], [59, 25]],
    ["Upper Malacca", [95, 6], [100.4, 3.6]],
    ["Lower Malacca and Singapore", [99.5, 4.2], [106, 1.6]],
    ["Panama", [-79.9, 11], [-80, 6.5]],
    ["Danish Straits", [8, 57.8], [15, 55]],
    ["Channel and Dover", [-5, 49], [3.2, 53]],
    ["Taiwan", [118, 22], [122, 27]],
    ["Korea and Tsushima", [127, 33], [132, 37]],
    ["Kerch", [35, 44], [37, 46.3]],
  ];

  it.each(channels)("lets ships through both ways: %s", (_name, a, b) => {
    for (const [from, to] of [
      [at(a), at(b)],
      [at(b), at(a)],
    ]) {
      const path = computeOceanPath(from, to, state, "USA");
      expect(path.length).toBeGreaterThan(0);
      expect(haversineKm(path[path.length - 1], to)).toBeLessThan(40);
      expect(blockedKm(from, path, isNavigableWaterPoint)).toBeLessThanOrEqual(1);
      expect(travel("USA", "CARRIER_GROUP", from, path)).toBeLessThan(1);
    }
  });

  it("does not trap ships on the tip of Jutland", () => {
    const from = at([11, 54.5]);
    expect(travel("USA", "CARRIER_GROUP", from, computeOceanPath(from, at([7.4, 54.4]), state, "USA"))).toBeLessThan(1);
  });

  it("lets Turkish ground units cross the Bosporus overland both ways", () => {
    for (const [from, to] of [
      [at([32.8, 39.9]), at([26.6, 41.7])],
      [at([26.6, 41.7]), at([32.8, 39.9])],
      [at([27.5, 39.6]), at([26.9, 40.9])],
    ]) {
      const path = computeLandPath(state, "TUR", from, to);
      expect(path.length).toBeGreaterThan(0);
      expect(blockedKm(from, path, (p) => getCountryAtPoint(p) !== null)).toBe(0);
      expect(travel("TUR", "MECH_ARMOR", from, path)).toBeLessThan(1);
    }
  });

  it("ferries Danish units between Jutland and Zealand", () => {
    const from = at([9.3, 55.8]);
    const path = computeAmphibiousPath(state, "DNK", from, at([12.2, 55.6]));
    expect(path.length).toBeGreaterThan(0);
    expect(travel("DNK", "MECH_ARMOR", from, path)).toBeLessThan(1);
  });

  it("gets a troop transport out of the Bahamas", () => {
    const from = at([-77.7, 26.86]);
    const path = computeAmphibiousPath(state, "USA", from, at([2.3, 48.8]));
    expect(path.length).toBeGreaterThan(0);
    expect(travel("USA", "MECH_ARMOR", from, path, true)).toBeLessThan(1);
  });

  it("lets a unit walk back from a city drawn just offshore", () => {
    const from = at([72.86, 19.02]); // Mumbai
    expect(getCountryAtPoint(from)).toBeNull();
    const path = computeLandPath(state, "IND", from, at([78.5, 17.4]));
    expect(path.length).toBeGreaterThan(0);
    expect(travel("IND", "MECH_ARMOR", from, path)).toBeLessThan(1);
  });
});

describe("conventional strikes", () => {
  it.each(["BALLISTIC", "CRUISE"] as const)("%s hits enemies and leaves a neutral next to them alone", (profile) => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    setWar(state, "USA", "RUS");
    const astana = Object.values(state.cities).find((c) => c.controllerId === "KAZ")!;
    const neutral = Object.values(state.units).find((u) => u.nationId === "KAZ")!;
    const enemy = Object.values(state.units).find((u) => u.nationId === "RUS" && u.type === "MECH_ARMOR")!;
    // Either side of the border near Omsk
    enemy.pos = { lon: 73.4, lat: 54.8 };
    enemy.waypoints = [];
    neutral.pos = { lon: 73.4, lat: 54.05 };
    neutral.waypoints = [];
    expect([getCountryAtPoint(enemy.pos), getCountryAtPoint(neutral.pos)]).toEqual(["RUS", "KAZ"]);
    const rebels = { ...structuredClone(neutral), id: "rebels", isInsurgent: true };
    state.units = { [neutral.id]: neutral, [enemy.id]: enemy, rebels };
    const strikeAt = (id: string, { lon, lat }: GeoPoint): StrikeState => ({
      id,
      actorId: "USA",
      targetNationId: "RUS",
      launcherId: "gone",
      origin: { lon, lat },
      target: { lon, lat },
      currentPos: { lon, lat },
      profile,
      warhead: "CONVENTIONAL",
      speedKmh: 9000,
      apogeeKm: 100,
      progress: 0.99,
      launchDelayTicks: 0,
      evasion: 1,
    });
    state.strikes = {
      border: strikeAt("border", { lon: 73.4, lat: 54.4 }),
      city: strikeAt("city", astana.pos),
    };
    const before = { neutral: neutral.hp, enemy: enemy.hp, rebels: rebels.hp, city: astana.nodeHealth };
    stepSimulation(state, [], false);

    expect(state.strikes).toEqual({});
    expect(state.impacts.length).toBe(2);
    expect(neutral.hp).toBeGreaterThanOrEqual(before.neutral);
    expect(astana.nodeHealth).toBeGreaterThanOrEqual(before.city);
    expect(enemy.hp).toBeLessThan(before.enemy);
    expect(rebels.hp).toBeLessThan(before.rebels);
  });
});

describe("fog of war", () => {
  it.each([1.2, 2, 4])("never draws undetected enemies of the player at zoom %s", (zoom) => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    setWar(state, "USA", "CHN");
    setWar(state, "PAK", "IND");

    const drawnFrom = (isUnitVisible: () => boolean): Set<NationId> => {
      const noop = () => {};
      vi.stubGlobal(
        "Path2D",
        class {
          moveTo = noop;
          lineTo = noop;
          closePath = noop;
          arc = noop;
          rect = noop;
          quadraticCurveTo = noop;
          bezierCurveTo = noop;
        },
      );
      const gradient = { addColorStop: noop };
      const values: Record<string | symbol, unknown> = {
        createLinearGradient: () => gradient,
        createRadialGradient: () => gradient,
        createConicGradient: () => gradient,
        measureText: () => ({ width: 10 }),
        getLineDash: () => [],
      };
      const ctx = new Proxy(values, { get: (t, k) => (k in t ? t[k] : noop) });
      const canvas = {
        style: {},
        getContext: () => ctx,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 1600, height: 900 }),
      } as unknown as HTMLCanvasElement;
      const hud: HudOverlayState = {
        isLobby: false,
        mapMode: "POLITICAL",
        inspectedNationId: "USA",
        selectedUnitIds: [],
        selectedCityId: null,
        selectedChokepointId: null,
        hoveredGeo: null,
        marqueeRect: null,
        frontlineDrawPoints: null,
        strikeTargeting: null,
        cyberTargeting: null,
        paradropUnitId: null,
      };
      const renderer = new Canvas2DMapRenderer({ createVisibilityCheck: () => isUnitVisible });
      renderer.mount(canvas);
      renderer.resize(1600, 900, 1);
      renderer.panTo({ lon: 95, lat: 32 }, zoom);
      renderer.render(state, hud, 1000);
      const { renderedUnits } = renderer as unknown as { renderedUnits: Array<{ nationId: NationId }> };
      renderer.dispose();
      vi.unstubAllGlobals();
      return new Set(renderedUnits.map((u) => u.nationId));
    };

    expect(drawnFrom(() => false).has("CHN")).toBe(false);
    expect(drawnFrom(() => true).has("CHN")).toBe(true);
    // Somebody else's war is still shown up close
    if (zoom >= 1.8) expect(drawnFrom(() => false).has("IND")).toBe(true);
  });
});

describe("event dialog", () => {
  it("cannot be dismissed by the browser, only by picking an answer", () => {
    const state = startCampaignForPlayer(createInitialGameState("USA"), "USA");
    expect(state.activeEvents.length).toBeGreaterThan(0);
    const html = renderToStaticMarkup(createElement(EventDialog, { state, onCommand: () => {} }));
    expect(html).toContain('closedby="none"');
  });
});
