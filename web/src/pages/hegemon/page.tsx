import { useCallback, useEffect, useRef, useState } from "react";

import { PageMeta } from "@/components/page-meta";
import "@/styles/poster.css";

import { COUNTRY_GEOM_BY_ID } from "./data/scenario-2024";
import { playTacticalSfx } from "./engine/audio";
import { stepFrontlinesAndSupply } from "./engine/frontline";
import {
  advanceContinuousFrame,
  applyGameCommand,
  computeSidebarMacroPreview,
  createInitialGameState,
  hasSavedGameInStorage,
  HOURS_PER_TICK,
  loadGameFromSlot,
  loadGameFromStorage,
  LocalLoopbackTransport,
  saveGameToStorage,
  startCampaignForPlayer,
  stepSimulation,
  type SaveSlotId,
} from "./engine/simulation";
import type {
  CityId,
  CyberAbilityId,
  GameCommand,
  GameState,
  GeoPoint,
  HudOverlayState,
  MapMode,
  NationId,
  UnitId,
} from "./engine/types";
import { estimateInterceptProbability, isUnitDetectedBy } from "./engine/warfare";
import "./hegemon.css";
import { Canvas2DMapRenderer } from "./renderer/canvas2d-renderer";
import { attachMapInput } from "./renderer/input-controller";
import { ActionAlertsBar } from "./ui/action-alerts-bar";
import { CommandSidebar, type CommandTabId } from "./ui/command-sidebar";
import { EventDialog } from "./ui/event-dialog";
import { LobbyOverlay } from "./ui/lobby-overlay";
import { SaveLoadDialog } from "./ui/save-load-dialog";
import { SelectedUnitsPanel } from "./ui/selected-units-panel";
import { TopTelemetryBar, type SimSpeed } from "./ui/top-telemetry-bar";
import { UnitActionBar } from "./ui/unit-action-bar";
import { WorldWireTicker } from "./ui/world-wire-ticker";

const TICKS_PER_SECOND: Record<SimSpeed, number> = {
  1: 1.1,
  2: 2.5,
  5: 6.0,
};

export default function HegemonPage() {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<Canvas2DMapRenderer | null>(null);

  const [inLobby, setInLobby] = useState(true);
  const [lobbyNationId, setLobbyNationId] = useState<NationId>("USA");
  const [paused, setPaused] = useState(true);
  const [speed, setSpeed] = useState<SimSpeed>(1);
  const [autoPauseEvents, setAutoPauseEvents] = useState(true);
  const [activeTab, setActiveTab] = useState<CommandTabId>("ECON");
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [expandSignal, setExpandSignal] = useState(0);
  const [deployCityId, setDeployCityId] = useState<CityId | null>(null);
  const [synchronizeToT, setSynchronizeToT] = useState(true);
  const [hasSaved, setHasSaved] = useState(() => hasSavedGameInStorage());
  const [saveDialogMode, setSaveDialogMode] = useState<"SAVE" | "LOAD" | null>(null);
  const [srStatus, setSrStatus] = useState("");

  const stateRef = useRef<GameState | null>(null);
  if (!stateRef.current) {
    stateRef.current = createInitialGameState("USA");
  }
  const [, setUiRevision] = useState(0);

  const transportRef = useRef<LocalLoopbackTransport | null>(null);
  if (!transportRef.current) {
    transportRef.current = new LocalLoopbackTransport(() => stateRef.current!.tick);
  }

  const [hud, setHud] = useState<HudOverlayState>({
    isLobby: true,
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
    settingSpawnPoint: false,
    hoveredBorderSpline: null,
    moveNotice: null,
  });
  const hudRef = useRef<HudOverlayState>(hud);
  hudRef.current = { ...hud, isLobby: inLobby };

  const inLobbyRef = useRef(inLobby);
  inLobbyRef.current = inLobby;
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const autoPauseRef = useRef(autoPauseEvents);
  autoPauseRef.current = autoPauseEvents;
  const syncToTRef = useRef(synchronizeToT);
  syncToTRef.current = synchronizeToT;
  const autoPausedByPopupRef = useRef(false);
  const controlGroupsRef = useRef<Record<string, UnitId[]>>({});

  const updateHud = useCallback((patch: Partial<HudOverlayState>) => {
    setHud((prev) => {
      const next = { ...prev, ...patch, isLobby: inLobbyRef.current };
      hudRef.current = next;
      return next;
    });
  }, []);

  const dispatchCommand = useCallback((command: GameCommand) => {
    const st = stateRef.current;
    const tr = transportRef.current;
    if (!st || !tr) return;

    if (command.type === "LAUNCH_STRIKE") {
      playTacticalSfx("LAUNCH");
    } else if (command.type === "MOVE_UNITS" || command.type === "PARADROP_UNIT") {
      playTacticalSfx("ORDER");
    } else {
      playTacticalSfx("CLICK");
    }

    // Apply player commands immediately so unit paths, policy levers, builds & popups respond with 0ms lag!
    tr.submit(st.playerNationId, command);
    const immediate = tr.drainForTick(st.tick + 1);
    for (const item of immediate) {
      applyGameCommand(st, item.actorNationId, item.command);
    }

    // Automatically resume clock when player dismisses an event/peace popup that had auto-paused gameplay
    if (
      (command.type === "RESOLVE_EVENT" || command.type === "RESOLVE_PEACE_DEAL") &&
      autoPausedByPopupRef.current
    ) {
      const stillHasPopup =
        st.activeEvents.some((ev) => ev.targetNationId === st.playerNationId) ||
        st.pendingPeaceDeals.some(
          (d) => d.victorId === st.playerNationId || d.loserId === st.playerNationId,
        );
      if (!stillHasPopup) {
        autoPausedByPopupRef.current = false;
        pausedRef.current = false;
        setPaused(false);
      }
    }

    setUiRevision((v) => v + 1);
  }, []);

  const handleInspectNation = useCallback(
    (nationId: NationId, keepCurrentTab = false) => {
      if (inLobbyRef.current) {
        setLobbyNationId(nationId);
        updateHud({ inspectedNationId: nationId });
      } else {
        updateHud({ inspectedNationId: nationId });
        if (!keepCurrentTab && nationId !== stateRef.current?.playerNationId) {
          setActiveTab("DIPLO");
          setSidebarCollapsed(false);
          setExpandSignal((s) => s + 1);
        }
      }
    },
    [updateHud],
  );

  const handleSelectLobbyNation = useCallback(
    (nationId: NationId, focus?: { pos: GeoPoint; zoom: number }) => {
      playTacticalSfx("CLICK");
      setLobbyNationId(nationId);
      updateHud({ inspectedNationId: nationId });
      if (focus) {
        rendererRef.current?.panTo(focus.pos, focus.zoom);
      } else {
        const geom = COUNTRY_GEOM_BY_ID[nationId];
        if (geom) {
          rendererRef.current?.panTo({ lon: geom.labelPos[0], lat: geom.labelPos[1] }, 3.0);
        }
      }
    },
    [updateHud],
  );

  const handleAssumeCommand = useCallback(
    (nationId: NationId) => {
      playTacticalSfx("CAPTURE");
      const fresh = startCampaignForPlayer(stateRef.current!, nationId);
      stateRef.current = fresh;
      inLobbyRef.current = false;
      setInLobby(false);
      setDeployCityId(null);
      setSidebarCollapsed(false);
      // Always start new campaigns paused (even after dismissing any Day-0 opening popup)
      autoPausedByPopupRef.current = false;
      pausedRef.current = true;
      setPaused(true);
      updateHud({
        isLobby: false,
        inspectedNationId: nationId,
        selectedUnitIds: [],
        selectedCityId: null,
        selectedChokepointId: null,
        settingSpawnPoint: false,
        hoveredBorderSpline: null,
      });
      const geom = COUNTRY_GEOM_BY_ID[nationId];
      if (geom) {
        rendererRef.current?.panTo({ lon: geom.labelPos[0], lat: geom.labelPos[1] }, 3.0);
      }
      setSrStatus(`Playing as ${fresh.nations[nationId]?.name ?? nationId}.`);
      setUiRevision((v) => v + 1);
    },
    [updateHud],
  );

  const handleFocusCapital = useCallback(() => {
    const st = stateRef.current;
    if (!st) return;
    const cap = Object.values(st.cities).find(
      (c) => c.controllerId === st.playerNationId && c.isCapital,
    );
    if (cap) {
      rendererRef.current?.panTo(cap.pos, 3.8);
    }
  }, []);

  const handleSaveGame = useCallback(() => {
    if (!stateRef.current) return false;
    const ok = saveGameToStorage(stateRef.current);
    if (ok) {
      setHasSaved(true);
      playTacticalSfx("CLICK");
      setSrStatus("Saved.");
    }
    return ok;
  }, []);

  const applyLoadedGameState = useCallback(
    (loaded: GameState) => {
      stateRef.current = loaded;
      inLobbyRef.current = false;
      setInLobby(false);
      setDeployCityId(null);
      setSidebarCollapsed(false);
      autoPausedByPopupRef.current = false;
      pausedRef.current = true;
      setPaused(true);
      updateHud({
        isLobby: false,
        inspectedNationId: loaded.playerNationId,
        selectedUnitIds: [],
        selectedCityId: null,
        selectedChokepointId: null,
        settingSpawnPoint: false,
        hoveredBorderSpline: null,
      });
      const geom = COUNTRY_GEOM_BY_ID[loaded.playerNationId];
      if (geom) {
        rendererRef.current?.panTo({ lon: geom.labelPos[0], lat: geom.labelPos[1] }, 3.0);
      }
      playTacticalSfx("CAPTURE");
      setSrStatus(`Loaded ${loaded.nations[loaded.playerNationId]?.name ?? loaded.playerNationId}.`);
      setUiRevision((v) => v + 1);
    },
    [updateHud],
  );

  const handleLoadGame = useCallback(() => {
    const loaded = loadGameFromStorage();
    if (!loaded) return false;
    applyLoadedGameState(loaded);
    return true;
  }, [applyLoadedGameState]);

  const handleLoadSlot = useCallback(
    (slotId: SaveSlotId) => {
      const loaded = loadGameFromSlot(slotId);
      if (!loaded) return;
      applyLoadedGameState(loaded);
    },
    [applyLoadedGameState],
  );

  // Mount Canvas2DMapRenderer + 60-144Hz Continuous Motion & Simulation Loop
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;

    const renderer = new Canvas2DMapRenderer({
      isUnitVisible: (st, unit) =>
        inLobbyRef.current ? true : isUnitDetectedBy(st, unit, st.playerNationId),
    });
    renderer.mount(canvas);
    rendererRef.current = renderer;

    const doResize = () => {
      const rect = wrap.getBoundingClientRect();
      renderer.resize(
        Math.max(1, Math.floor(rect.width)),
        Math.max(1, Math.floor(rect.height)),
        window.devicePixelRatio || 1,
      );
    };
    doResize();
    const ro = new ResizeObserver(doResize);
    ro.observe(wrap);

    renderer.panTo({ lon: 18, lat: 34 }, 1.45);

    const detachInput = attachMapInput({
      canvas,
      renderer,
      getState: () => stateRef.current!,
      getHud: () => hudRef.current,
      onHudChange: updateHud,
      onCommand: dispatchCommand,
      onInspectNation: handleInspectNation,
      isLobby: () => inLobbyRef.current,
      getSynchronizeToT: () => syncToTRef.current,
    });

    let rafId = 0;
    let lastFrameMs = performance.now();
    let tickAccumulator = 0;
    let frontlineHoursAcc = 0;
    let lastFrontlinePaintMs = 0;
    let lastUiSyncMs = 0;

    const frame = (nowMs: number) => {
      const dtSec = Math.min(0.064, Math.max(0, (nowMs - lastFrameMs) / 1000));
      lastFrameMs = nowMs;

      const st = stateRef.current!;
      if (!inLobbyRef.current && !pausedRef.current && dtSec > 0) {
        const targetRate = TICKS_PER_SECOND[speedRef.current];
        const frameTicks = Math.min(2.5, dtSec * targetRate);
        const frameDtHours = frameTicks * HOURS_PER_TICK;

        // 1) Silky-smooth 60-144Hz continuous unit & missile motion EVERY frame!
        advanceContinuousFrame(st, frameDtHours, false);

        // 2) Discrete 3-hour tactical/AI/daily ticks (frame-budgeted so multiple ticks NEVER pile up and stutter!)
        tickAccumulator = Math.min(2.0, tickAccumulator + frameTicks);
        let steps = 0;
        let needsImmediateUiSync = false;
        const simStepStartMs = performance.now();

        while (tickAccumulator >= 1 && steps < 2) {
          if (steps >= 1 && performance.now() - simStepStartMs > 4.5) {
            break;
          }
          tickAccumulator -= 1;
          steps += 1;

          const prevEventCount = st.activeEvents.length;
          const prevPeaceCount = st.pendingPeaceDeals.length;
          const prevDefcon = st.defcon;

          const cmds = transportRef.current!.drainForTick(st.tick + 1);
          stepSimulation(st, cmds, true, true);

          if (st.defcon < prevDefcon) {
            playTacticalSfx("DEFCON");
            needsImmediateUiSync = true;
            if (st.defcon <= 2 && autoPauseRef.current) {
              pausedRef.current = true;
              setPaused(true);
              tickAccumulator = 0;
            }
          }

          if (st.activeEvents.length > prevEventCount || st.pendingPeaceDeals.length > prevPeaceCount) {
            playTacticalSfx("CRISIS");
            needsImmediateUiSync = true;
            if (autoPauseRef.current) {
              autoPausedByPopupRef.current = true;
              pausedRef.current = true;
              setPaused(true);
              tickAccumulator = 0;
              break;
            }
          }
        }

        // 3) Wall-clock capped ~7.5Hz visual frontline contour painting (runs only on non-tick frames so work never stacks!)
        frontlineHoursAcc += frameDtHours;
        if (steps === 0 && frontlineHoursAcc >= 0.14 && nowMs - lastFrontlinePaintMs >= 135) {
          stepFrontlinesAndSupply(st, frontlineHoursAcc, false);
          frontlineHoursAcc = 0;
          lastFrontlinePaintMs = nowMs;
        }

        // 4) Staggered React HUD sync (avoids stacking React reconciliation onto simulation tick frames!)
        const uiElapsedMs = nowMs - lastUiSyncMs;
        if (
          needsImmediateUiSync ||
          (steps === 0 && uiElapsedMs > 240) ||
          uiElapsedMs > 420
        ) {
          lastUiSyncMs = nowMs;
          setUiRevision((v) => v + 1);
        }
      }

      renderer.render(st, hudRef.current, nowMs);
      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(rafId);
      detachInput();
      ro.disconnect();
      renderer.dispose();
      rendererRef.current = null;
    };
  }, [dispatchCommand, handleInspectNation, updateHud]);

  // Global tactical hotkeys (Space pause, Ctrl+1..9 / 1..9 control groups)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (inLobbyRef.current) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.closest("dialog[open]"))
      ) {
        return;
      }

      if (e.code === "Space") {
        e.preventDefault();
        playTacticalSfx("CLICK");
        autoPausedByPopupRef.current = false;
        const nextPaused = !pausedRef.current;
        pausedRef.current = nextPaused;
        setPaused(nextPaused);
        return;
      }

      if (/^[1-9]$/.test(e.key)) {
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          const current = [...hudRef.current.selectedUnitIds];
          if (current.length > 0) {
            controlGroupsRef.current[e.key] = current;
            playTacticalSfx("CLICK");
          }
        } else {
          const group = controlGroupsRef.current[e.key];
          if (group && group.length > 0 && stateRef.current) {
            const alive = group.filter((id) => Boolean(stateRef.current!.units[id]));
            controlGroupsRef.current[e.key] = alive;
            if (alive.length > 0) {
              updateHud({ selectedUnitIds: alive, selectedCityId: null, selectedChokepointId: null });
              const first = stateRef.current.units[alive[0]];
              if (first) rendererRef.current?.panTo(first.pos);
            }
          }
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [updateHud]);

  const estimateInterceptPct = useCallback(
    (st: GameState, target: GeoPoint | null, salvoSize: number, launcherIds: readonly UnitId[]) => {
      if (!target) return 0;
      const actor = st.nations[st.playerNationId];
      const hasHypersonics = actor?.researchedTechs.includes("HYPERSONICS_T2");
      const hasBallisticLauncher = launcherIds.some((id) => {
        const u = st.units[id];
        return u && (u.type === "MISSILE_COMPLEX" || u.type === "MISSILE_SUB");
      });
      const profile = hasHypersonics
        ? "HYPERSONIC"
        : hasBallisticLauncher
          ? "BALLISTIC"
          : "CRUISE";
      const singlePk = estimateInterceptProbability(st, st.playerNationId, target, profile);
      const saturationFactor = salvoSize > 1 ? Math.max(0.25, 1 - (salvoSize - 1) * 0.08) : 1;
      return Math.round(singlePk * saturationFactor * 100);
    },
    [],
  );

  const handleStartCyberTargeting = useCallback(
    (ability: CyberAbilityId | null) => {
      playTacticalSfx("CLICK");
      updateHud({
        cyberTargeting: ability,
        strikeTargeting: null,
        paradropUnitId: null,
        settingSpawnPoint: false,
      });
    },
    [updateHud],
  );

  const handleStartNuclearStrike = useCallback(() => {
    playTacticalSfx("CLICK");
    const isNuclearActive =
      hudRef.current.strikeTargeting?.active &&
      hudRef.current.strikeTargeting.warhead === "NUCLEAR";
    updateHud({
      strikeTargeting: isNuclearActive
        ? null
        : {
            active: true,
            warhead: "NUCLEAR",
            salvoSize: 4,
          },
      cyberTargeting: null,
      paradropUnitId: null,
      settingSpawnPoint: false,
    });
  }, [updateHud]);

  const handleToggleSettingSpawn = useCallback(() => {
    playTacticalSfx("CLICK");
    const next = !hudRef.current.settingSpawnPoint;
    updateHud({
      settingSpawnPoint: next,
      strikeTargeting: null,
      cyberTargeting: null,
      paradropUnitId: null,
    });
  }, [updateHud]);

  const handleAlertOpenTab = useCallback((tab: CommandTabId) => {
    playTacticalSfx("CLICK");
    setActiveTab(tab);
    setSidebarCollapsed(false);
    setExpandSignal((s) => s + 1);
  }, []);

  const handleAlertFocusGeo = useCallback((pos: GeoPoint, zoom?: number) => {
    playTacticalSfx("CLICK");
    setSidebarCollapsed(false);
    setExpandSignal((s) => s + 1);
    rendererRef.current?.panTo(pos, zoom);
  }, []);

  const handleAlertSelectUnits = useCallback(
    (unitIds: UnitId[], focusPos?: GeoPoint) => {
      playTacticalSfx("CLICK");
      setSidebarCollapsed(false);
      setExpandSignal((s) => s + 1);
      updateHud({
        selectedUnitIds: unitIds,
        selectedCityId: null,
        selectedChokepointId: null,
      });
      if (focusPos) {
        rendererRef.current?.panTo(focusPos, 4.2);
      }
    },
    [updateHud],
  );

  const state = stateRef.current!;

  return (
    <div className="poster hegemon-root" data-defcon={state.defcon}>
      <PageMeta
        title="Hegemon — modern grand strategy"
        description="Real-time modern geopolitical & strategic warfare starting November 2024."
      />

      {!inLobby && (
        <TopTelemetryBar
          state={state}
          mapMode={hud.mapMode}
          paused={paused}
          speed={speed}
          autoPauseEvents={autoPauseEvents}
          hasSavedGame={hasSaved}
          onSetMapMode={(mode: MapMode) => updateHud({ mapMode: mode })}
          onTogglePause={() => {
            playTacticalSfx("CLICK");
            autoPausedByPopupRef.current = false;
            const nextPaused = !pausedRef.current;
            pausedRef.current = nextPaused;
            setPaused(nextPaused);
          }}
          onSetSpeed={(s: SimSpeed) => {
            playTacticalSfx("CLICK");
            autoPausedByPopupRef.current = false;
            speedRef.current = s;
            pausedRef.current = false;
            setSpeed(s);
            setPaused(false);
          }}
          onToggleAutoPause={() => setAutoPauseEvents((a) => !a)}
          onSaveGame={handleSaveGame}
          onLoadGame={handleLoadGame}
          onOpenSaveModal={() => {
            playTacticalSfx("CLICK");
            setSaveDialogMode("SAVE");
          }}
          onOpenLoadModal={() => {
            playTacticalSfx("CLICK");
            setSaveDialogMode("LOAD");
          }}
          onFocusCapital={handleFocusCapital}
          onCommand={dispatchCommand}
          onOpenTab={handleAlertOpenTab}
        />
      )}

      <main className="heg-stage">
        <div ref={wrapRef} className="heg-map-wrap">
          <canvas
            ref={canvasRef}
            className="heg-canvas"
            aria-label="Interactive world strategic command map"
          />
        </div>

        {inLobby ? (
          <LobbyOverlay
            state={state}
            selectedNationId={lobbyNationId}
            hasSavedGame={hasSaved}
            onSelectNation={handleSelectLobbyNation}
            onAssumeCommand={handleAssumeCommand}
            onOpenLoadModal={() => {
              playTacticalSfx("CLICK");
              setSaveDialogMode("LOAD");
            }}
          />
        ) : (
          <>
            <ActionAlertsBar
              state={state}
              onOpenTab={handleAlertOpenTab}
              onFocusGeo={handleAlertFocusGeo}
              onSelectUnits={handleAlertSelectUnits}
              onInspectNation={handleInspectNation}
            />

            <CommandSidebar
              state={state}
              inspectedNationId={hud.inspectedNationId}
              activeCyberTargeting={hud.cyberTargeting}
              activeNuclearTargeting={Boolean(
                hud.strikeTargeting?.active && hud.strikeTargeting.warhead === "NUCLEAR",
              )}
              activeTab={activeTab}
              onTabChange={setActiveTab}
              collapsed={sidebarCollapsed}
              onCollapsedChange={setSidebarCollapsed}
              expandSignal={expandSignal}
              paused={paused}
              onResumeClock={() => {
                playTacticalSfx("CLICK");
                autoPausedByPopupRef.current = false;
                pausedRef.current = false;
                setPaused(false);
              }}
              selectedUnitIds={hud.selectedUnitIds}
              deployCityId={deployCityId}
              onDeployCityChange={setDeployCityId}
              settingSpawnPoint={Boolean(hud.settingSpawnPoint)}
              onToggleSettingSpawn={handleToggleSettingSpawn}
              onFocusGeo={(pos) => rendererRef.current?.panTo(pos, 3.8)}
              onCommand={dispatchCommand}
              onInspectNation={handleInspectNation}
              onStartCyberTargeting={handleStartCyberTargeting}
              onStartNuclearStrike={handleStartNuclearStrike}
              onPreviewMacro={(nation, draft) => computeSidebarMacroPreview(state, nation, draft)}
            />

            {hud.selectedUnitIds.length > 0 && (
              <SelectedUnitsPanel state={state} hud={hud} onHudChange={updateHud} />
            )}

            <UnitActionBar
              state={state}
              hud={hud}
              deployCityId={deployCityId}
              onDeployCityChange={setDeployCityId}
              synchronizeToT={synchronizeToT}
              onSynchronizeToTChange={setSynchronizeToT}
              onHudChange={updateHud}
              onCommand={dispatchCommand}
              onInspectNation={handleInspectNation}
              estimateInterceptPct={estimateInterceptPct}
            />

            <EventDialog state={state} onCommand={dispatchCommand} />
          </>
        )}

        <SaveLoadDialog
          mode={saveDialogMode}
          state={state}
          onClose={() => setSaveDialogMode(null)}
          onSaved={(name) => {
            playTacticalSfx("CLICK");
            setHasSaved(true);
            setSrStatus(`Saved ${name}.`);
          }}
          onLoadSlot={handleLoadSlot}
          onSlotsChanged={() => setHasSaved(hasSavedGameInStorage())}
        />
      </main>

      {!inLobby && (
        <WorldWireTicker
          items={state.newsWire}
          onLocate={(pos) => rendererRef.current?.panTo(pos, 4.0)}
        />
      )}

      <p role="status" className="sr-only">
        {srStatus}
      </p>
    </div>
  );
}
