import { useCallback, useEffect, useRef, useState } from "react";

import { PageMeta } from "@/components/page-meta";
import { gamePages } from "@/pages/game-pages";
import "@/styles/poster.css";

import { COUNTRY_GEOM_BY_ID } from "./data/scenario-2024";
import { playTacticalSfx } from "./engine/audio";
import { stepFrontlinesAndSupply } from "./engine/frontline";
import {
  advanceContinuousFrame,
  applyGameCommand,
  computeSidebarMacroPreview,
  createInitialGameState,
  HOURS_PER_TICK,
  LocalLoopbackTransport,
  startCampaignForPlayer,
  tickPieces,
} from "./engine/simulation";
import { hasSavedGame, migrateOldSaves } from "./engine/saves";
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
import { findWarWarning, type WarWarning } from "./engine/war-warning";
import { createDetector, estimateInterceptProbability } from "./engine/warfare";
import "./hegemon.css";
import { Canvas2DMapRenderer } from "./renderer/canvas2d-renderer";
import { attachMapInput } from "./renderer/input-controller";
import { ActionAlertsBar } from "./ui/action-alerts-bar";
import { CommandSidebar, type CommandTabId } from "./ui/command-sidebar";
import { EventDialog } from "./ui/event-dialog";
import { LobbyOverlay } from "./ui/lobby-overlay";
import { SaveLoadDialog } from "./ui/save-load-dialog";
import { SelectedUnitsPanel } from "./ui/selected-units-panel";
import { MapLegend } from "./ui/map-legend";
import { TopTelemetryBar, type SimSpeed } from "./ui/top-telemetry-bar";
import { UnitActionBar } from "./ui/unit-action-bar";
import { WarWarningDialog } from "./ui/war-warning-dialog";
import { WorldWireTicker } from "./ui/world-wire-ticker";

const TICKS_PER_SECOND: Record<SimSpeed, number> = {
  1: 1.1,
  2: 2.5,
  5: 6.0,
};

/** Milliseconds per frame for the tick in hand, and when the next one is already waiting. */
const TICK_BUDGET_MS = 3;
const LATE_TICK_BUDGET_MS = 9;

/** A tick being worked on across frames, with what to compare against once it is complete. */
interface TickInHand {
  readonly state: GameState;
  readonly work: Generator<void, void>;
  readonly before: { readonly defcon: number; readonly events: number; readonly peaceDeals: number };
}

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
  const [hasSaved, setHasSaved] = useState(() => hasSavedGame());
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
  const [warWarning, setWarWarning] = useState<WarWarning | null>(null);
  const warWarningRef = useRef(warWarning);
  warWarningRef.current = warWarning;
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const autoPauseRef = useRef(autoPauseEvents);
  autoPauseRef.current = autoPauseEvents;
  const syncToTRef = useRef(synchronizeToT);
  syncToTRef.current = synchronizeToT;
  const autoPausedByPopupRef = useRef(false);
  const tickInHandRef = useRef<TickInHand | null>(null);
  const tickAccumulatorRef = useRef(0);
  const controlGroupsRef = useRef<Record<string, UnitId[]>>({});

  const updateHud = useCallback((patch: Partial<HudOverlayState>) => {
    setHud((prev) => {
      const next = { ...prev, ...patch, isLobby: inLobbyRef.current };
      hudRef.current = next;
      return next;
    });
  }, []);

  /** Works on the tick in hand for about `budgetMs`, and reacts to what it brought once it is complete. */
  const workOnTick = useCallback((budgetMs: number) => {
    const tick = tickInHandRef.current;
    if (!tick) return;
    const startMs = performance.now();
    while (!tick.work.next().done) {
      if (performance.now() - startMs >= budgetMs) return;
    }
    tickInHandRef.current = null;

    const { state: st, before } = tick;
    const pauseClock = () => {
      pausedRef.current = true;
      setPaused(true);
      tickAccumulatorRef.current = 0;
    };
    if (st.defcon < before.defcon) {
      playTacticalSfx("DEFCON");
      if (st.defcon <= 2 && autoPauseRef.current) pauseClock();
      setUiRevision((v) => v + 1);
    }
    if (st.activeEvents.length > before.events || st.pendingPeaceDeals.length > before.peaceDeals) {
      playTacticalSfx("CRISIS");
      if (autoPauseRef.current) {
        autoPausedByPopupRef.current = true;
        pauseClock();
      }
      setUiRevision((v) => v + 1);
    }
  }, []);
  const finishTick = useCallback(() => workOnTick(Infinity), [workOnTick]);

  const carryOutCommand = useCallback((command: GameCommand) => {
    const st = stateRef.current;
    const tr = transportRef.current;
    if (!st || !tr) return;
    finishTick();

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
  }, [finishTick]);

  /** Carries out a player's order, but asks first if it would bring in enemies the player did not pick. */
  const dispatchCommand = useCallback(
    (command: GameCommand) => {
      finishTick();
      const warning = findWarWarning(stateRef.current!, command);
      if (warning) {
        playTacticalSfx("CRISIS");
        setWarWarning(warning);
      } else {
        carryOutCommand(command);
      }
    },
    [carryOutCommand, finishTick],
  );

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

  /** Switches the page to `next`, paused, with nothing selected, aimed or grouped from whatever was played before. */
  const enterCampaign = useCallback(
    (next: GameState) => {
      const nationId = next.playerNationId;
      stateRef.current = next;
      tickInHandRef.current = null;
      tickAccumulatorRef.current = 0;
      inLobbyRef.current = false;
      setInLobby(false);
      setDeployCityId(null);
      setSidebarCollapsed(false);
      // Always start paused (even after dismissing any Day-0 opening popup)
      autoPausedByPopupRef.current = false;
      pausedRef.current = true;
      setPaused(true);
      controlGroupsRef.current = {};
      updateHud({
        isLobby: false,
        inspectedNationId: nationId,
        selectedUnitIds: [],
        selectedCityId: null,
        selectedChokepointId: null,
        marqueeRect: null,
        frontlineDrawPoints: null,
        strikeTargeting: null,
        cyberTargeting: null,
        paradropUnitId: null,
        settingSpawnPoint: false,
        hoveredBorderSpline: null,
        moveNotice: null,
      });
      const geom = COUNTRY_GEOM_BY_ID[nationId];
      if (geom) {
        rendererRef.current?.panTo({ lon: geom.labelPos[0], lat: geom.labelPos[1] }, 3.0);
      }
      playTacticalSfx("CAPTURE");
      setUiRevision((v) => v + 1);
    },
    [updateHud],
  );

  const handleAssumeCommand = useCallback(
    (nationId: NationId) => {
      const fresh = startCampaignForPlayer(stateRef.current!, nationId);
      enterCampaign(fresh);
      setSrStatus(`Playing as ${fresh.nations[nationId]?.name ?? nationId}.`);
    },
    [enterCampaign],
  );

  const handleLoaded = useCallback(
    (loaded: GameState) => {
      enterCampaign(loaded);
      setSrStatus(`Loaded ${loaded.nations[loaded.playerNationId]?.name ?? loaded.playerNationId}.`);
    },
    [enterCampaign],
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

  // Move saves from earlier versions over, then offer Load if there are any (or if moving them needs attention)
  useEffect(() => {
    void migrateOldSaves().then((outcome) => setHasSaved(hasSavedGame() || !outcome.ok));
  }, []);

  // Mount Canvas2DMapRenderer + 60-144Hz Continuous Motion & Simulation Loop
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;

    const renderer = new Canvas2DMapRenderer({
      createVisibilityCheck: (st) =>
        inLobbyRef.current ? () => true : createDetector(st, st.playerNationId),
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
    let frontlineHoursAcc = 0;
    let lastFrontlinePaintMs = 0;
    let lastUiSyncMs = 0;

    const frame = (nowMs: number) => {
      const dtSec = Math.min(0.064, Math.max(0, (nowMs - lastFrameMs) / 1000));
      lastFrameMs = nowMs;

      const st = stateRef.current!;
      if (!inLobbyRef.current && !pausedRef.current && !warWarningRef.current && dtSec > 0) {
        // While ticks are running late the whole game slows down, so units never move further between two ticks
        const pace = Math.min(1, 2 - tickAccumulatorRef.current);
        const frameTicks = dtSec * TICKS_PER_SECOND[speedRef.current] * pace;
        const frameDtHours = frameTicks * HOURS_PER_TICK;

        // 1) Silky-smooth 60-144Hz continuous unit & missile motion EVERY frame!
        advanceContinuousFrame(st, frameDtHours, false);

        // 2) The 3-hour ticks and the front painting take turns, so one frame never pays for both
        tickAccumulatorRef.current += frameTicks;
        if (!tickInHandRef.current && tickAccumulatorRef.current >= 1) {
          tickAccumulatorRef.current -= 1;
          tickInHandRef.current = {
            state: st,
            work: tickPieces(st, transportRef.current!.drainForTick(st.tick + 1), true, true),
            before: {
              defcon: st.defcon,
              events: st.activeEvents.length,
              peaceDeals: st.pendingPeaceDeals.length,
            },
          };
        }
        frontlineHoursAcc += frameDtHours;
        const isPaintDue = frontlineHoursAcc >= 0.14 && nowMs - lastFrontlinePaintMs >= 135;
        const isTickDue = tickInHandRef.current !== null;
        if (isPaintDue) {
          stepFrontlinesAndSupply(st, frontlineHoursAcc, false);
          frontlineHoursAcc = 0;
          lastFrontlinePaintMs = nowMs;
        } else {
          workOnTick(tickAccumulatorRef.current >= 1 ? LATE_TICK_BUDGET_MS : TICK_BUDGET_MS);
        }

        // 3) Staggered React HUD sync, on a frame without other work when there is one in time
        const uiElapsedMs = nowMs - lastUiSyncMs;
        if ((!isPaintDue && !isTickDue && uiElapsedMs > 240) || uiElapsedMs > 420) {
          lastUiSyncMs = nowMs;
          setUiRevision((v) => v + 1);
        }
      } else {
        finishTick();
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
  }, [dispatchCommand, finishTick, handleInspectNation, updateHud, workOnTick]);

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
        title={gamePages.hegemon.title}
        description={gamePages.hegemon.description}
        image={gamePages.hegemon.image}
      />

      {!inLobby && (
        <TopTelemetryBar
          state={state}
          mapMode={hud.mapMode}
          paused={paused}
          speed={speed}
          autoPauseEvents={autoPauseEvents}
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
          {!inLobby && <MapLegend mapMode={hud.mapMode} />}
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
            <WarWarningDialog
              state={state}
              warning={warWarning}
              onConfirm={({ command }) => {
                setWarWarning(null);
                carryOutCommand(command);
              }}
              onCancel={() => setWarWarning(null)}
            />
          </>
        )}

        <SaveLoadDialog
          mode={saveDialogMode}
          state={state}
          canSave={!inLobby}
          onClose={() => setSaveDialogMode(null)}
          onBeforeSave={finishTick}
          onSaved={(name) => {
            playTacticalSfx("CLICK");
            setSrStatus(`Saved ${name}.`);
          }}
          onLoaded={handleLoaded}
          onSlotsChanged={() => setHasSaved(hasSavedGame())}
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
