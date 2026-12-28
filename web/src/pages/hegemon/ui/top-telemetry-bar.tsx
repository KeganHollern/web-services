import { Download, Pause, Play, Save } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";

import { BackLink } from "@/components/back-link";

import {
  areAtFullWar,
  areInHostilities,
  checkNationDefconEligibility,
  getNationDefcon,
  getWorldHighestNuclearDefcon,
  hasNuclearArsenal,
} from "../engine/conflict";
import { MOBILIZATION_POP_RATIO } from "../engine/economy";
import type { GameCommand, GameState, MapMode, NationState } from "../engine/types";
import type { CommandTabId } from "./command-sidebar";

export type SimSpeed = 1 | 2 | 5;

export interface TopTelemetryBarProps {
  readonly state: GameState;
  readonly mapMode: MapMode;
  readonly paused: boolean;
  readonly speed: SimSpeed;
  readonly autoPauseEvents: boolean;
  readonly hasSavedGame?: boolean;
  readonly onSetMapMode: (mode: MapMode) => void;
  readonly onTogglePause: () => void;
  readonly onSetSpeed: (speed: SimSpeed) => void;
  readonly onToggleAutoPause: () => void;
  readonly onSaveGame: () => boolean | void;
  readonly onLoadGame: () => boolean | void;
  readonly onOpenSaveModal?: () => void;
  readonly onOpenLoadModal?: () => void;
  readonly onFocusCapital?: () => void;
  readonly onCommand?: (command: GameCommand) => void;
  readonly onOpenTab?: (tab: CommandTabId) => void;
}

const MAP_MODE_BUTTONS: ReadonlyArray<{ readonly mode: MapMode; readonly label: string }> = [
  { mode: "POLITICAL", label: "Map" },
  { mode: "DIPLOMATIC", label: "Relations" },
  { mode: "STRATCOM", label: "Radar" },
];

const SPEED_BUTTONS: ReadonlyArray<{ readonly speed: SimSpeed; readonly label: string }> = [
  { speed: 1, label: "1×" },
  { speed: 2, label: "2×" },
  { speed: 5, label: "4×" },
];

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function formatShortDate(utcMs: number): string {
  const d = new Date(utcMs);
  const mon = MONTHS[d.getUTCMonth()] ?? "Nov";
  return `${mon} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

function formatFundsB(valB: number): string {
  const abs = Math.abs(valB);
  const sign = valB < 0 ? "-" : "";
  if (abs >= 1000) return `${sign}$${(abs / 1000).toFixed(1)}T`;
  if (abs >= 100) return `${sign}$${Math.round(abs)}B`;
  return `${sign}$${abs.toFixed(1)}B`;
}

function formatManpowerK(valK: number): string {
  const k = Math.max(0, valK);
  if (k >= 1000) return `${(k / 1000).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (k >= 10) return `${Math.round(k)}k`;
  return `${k.toFixed(1)}k`;
}

const POSTURE_NAMES = ["Peace", "Ready", "War Econ", "Total War"] as const;

export function TopTelemetryBar({
  state,
  mapMode,
  paused,
  speed,
  hasSavedGame = true,
  onSetMapMode,
  onTogglePause,
  onSetSpeed,
  onSaveGame,
  onLoadGame,
  onOpenSaveModal,
  onOpenLoadModal,
  onFocusCapital,
  onCommand,
  onOpenTab,
}: TopTelemetryBarProps) {
  void onOpenTab;
  const player = state.nations[state.playerNationId];
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [statusMessage, setStatusMessage] = useState("");

  // Roving tabindex fallback ONLY when native focusgroup is unsupported
  useEffect(() => {
    const bar = toolbarRef.current;
    if (!bar || (typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype)) {
      return;
    }
    const buttons = Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));
    const hasZero = buttons.some((b) => b.tabIndex === 0);
    if (!hasZero && buttons.length > 0) {
      buttons.forEach((b, idx) => {
        b.tabIndex = idx === 0 ? 0 : -1;
      });
    }
  });

  const handleToolbarFocusIn = (e: FocusEvent<HTMLDivElement>) => {
    if (typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype) return;
    const bar = toolbarRef.current;
    if (!bar || !(e.target instanceof HTMLButtonElement)) return;
    const buttons = Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));
    if (buttons.includes(e.target)) {
      for (const b of buttons) {
        b.tabIndex = b === e.target ? 0 : -1;
      }
    }
  };

  const handleToolbarKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype) return;
    const bar = toolbarRef.current;
    if (!bar) return;
    const buttons = Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));
    if (buttons.length === 0) return;

    const currentIdx = Math.max(
      0,
      buttons.findIndex((b) => b === document.activeElement),
    );
    const rtl = window.getComputedStyle(bar).direction === "rtl";

    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") {
      nextIdx = (currentIdx + (rtl ? -1 : 1) + buttons.length) % buttons.length;
    } else if (e.key === "ArrowLeft") {
      nextIdx = (currentIdx + (rtl ? 1 : -1) + buttons.length) % buttons.length;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = buttons.length - 1;
    }

    if (nextIdx !== null) {
      e.preventDefault();
      buttons.forEach((b, idx) => {
        b.tabIndex = idx === nextIdx ? 0 : -1;
      });
      buttons[nextIdx].focus();
    }
  };

  const { warEnemies, conflictEnemies } = useMemo(() => {
    if (!player) {
      return { warEnemies: [] as NationState[], conflictEnemies: [] as NationState[] };
    }
    const wars: NationState[] = [];
    const conflicts: NationState[] = [];
    for (const other of Object.values(state.nations)) {
      if (!other.alive || other.id === player.id) continue;
      if (areAtFullWar(state, player.id, other.id)) {
        wars.push(other);
      } else if (areInHostilities(state, player.id, other.id)) {
        conflicts.push(other);
      }
    }
    const rankSort = (a: NationState, b: NationState) =>
      Number(b.isMajor) - Number(a.isMajor) || b.gdpB - a.gdpB;
    wars.sort(rankSort);
    conflicts.sort(rankSort);
    return { warEnemies: wars, conflictEnemies: conflicts };
  }, [player, state]);

  if (!player) return null;

  const dateLabel = formatShortDate(state.simTimestampUtcMs);
  const deltaSign = player.dailySurplusB >= 0 ? "+" : "";
  const shownWars = warEnemies.slice(0, conflictEnemies.length > 0 ? 2 : 2);
  const conflictBudget = Math.max(
    conflictEnemies.length > 0 ? 1 : 0,
    2 - shownWars.length,
  );
  const shownConflicts = conflictEnemies.slice(0, conflictBudget);
  const totalActiveFoes = warEnemies.length + conflictEnemies.length;
  const extraFoeCount = Math.max(
    0,
    totalActiveFoes - shownWars.length - shownConflicts.length,
  );

  const nuclearArmed = hasNuclearArsenal(player);
  const myDefcon = getNationDefcon(player);
  const worldDefcon = getWorldHighestNuclearDefcon(state);

  return (
    <header className="heg-topbar">
      {/* Left: Home, Country Name & Unmistakable Active War Badges */}
      <div className="heg-topbar-left">
        <BackLink to="/" className="heg-home-link">
          Home
        </BackLink>

        <button
          type="button"
          className="heg-nation-pill"
          onClick={onFocusCapital}
          title="Center on capital"
        >
          <span
            className="heg-nation-swatch"
            style={{ backgroundColor: player.color }}
            aria-hidden="true"
          />
          <span className="heg-nation-name">{player.name}</span>
        </button>

        {(shownWars.length > 0 || shownConflicts.length > 0) && (
          <div className="heg-war-strip" aria-label="Active wars and conflicts">
            {shownWars.map((enemy) => (
              <span key={enemy.id} className="heg-war-pill">
                ⚔ WAR: {enemy.name.toUpperCase()}
              </span>
            ))}
            {shownConflicts.map((foe) => (
              <span
                key={foe.id}
                className="heg-war-pill"
                data-kind="conflict"
                title={`Localized hostilities with ${foe.name}`}
              >
                ⚡ CONFLICT: {foe.name.toUpperCase()}
              </span>
            ))}
            {extraFoeCount > 0 && <span className="heg-war-pill">+{extraFoeCount}</span>}
          </div>
        )}
      </div>

      {/* Center: 4 Crisp High-Signal National Metrics (Funds, Manpower, Stability, DEFCON) */}
      <div className="heg-topbar-metrics" aria-label="National summary">
        <div className="heg-metric">
          <span className="heg-metric-label">Funds</span>
          <span className="heg-metric-val">{formatFundsB(player.treasuryB)}</span>
          <span
            className="heg-metric-delta"
            data-tone={player.dailySurplusB >= 0 ? "pos" : "neg"}
          >
            ({deltaSign}
            {formatFundsB(player.dailySurplusB)}/d)
          </span>
        </div>

        <div
          className="heg-metric"
          title={`Manpower Reserve: ${formatManpowerK(player.manpowerPoolK)}${
            player.manpowerCapK ? ` / ${formatManpowerK(player.manpowerCapK)} cap` : ""
          } (${POSTURE_NAMES[player.mobilizationTier]} · ${(
            MOBILIZATION_POP_RATIO[player.mobilizationTier] * 100
          ).toFixed(1)}% pop)`}
        >
          <span className="heg-metric-label">Manpower</span>
          <span
            className="heg-metric-val"
            data-tone={
              player.manpowerPoolK < 10
                ? "neg"
                : player.manpowerPoolK < 25
                  ? "warn"
                  : undefined
            }
          >
            {formatManpowerK(player.manpowerPoolK)}
          </span>
        </div>

        <div className="heg-metric">
          <span className="heg-metric-label">Stability</span>
          <span
            className="heg-metric-val"
            data-tone={player.stability < 35 ? "neg" : player.stability < 55 ? "warn" : undefined}
          >
            {Math.round(player.stability)}%
          </span>
        </div>

        {nuclearArmed ? (
          <div
            role="group"
            aria-label="National DEFCON posture"
            className="heg-defcon-control"
            data-defcon={myDefcon}
          >
            <span className="heg-defcon-label">DEFCON</span>
            {([4, 3, 2, 1] as const).map((lvl) => {
              const elig = checkNationDefconEligibility(state, player.id, lvl);
              const active = myDefcon === lvl;
              return (
                <button
                  key={lvl}
                  type="button"
                  className="heg-defcon-step"
                  data-level={lvl}
                  aria-pressed={active}
                  aria-label={`DEFCON ${lvl}`}
                  aria-disabled={!elig.ok || undefined}
                  title={
                    elig.ok
                      ? `Switch to DEFCON ${lvl}`
                      : `DEFCON ${lvl} Locked: ${elig.reason}`
                  }
                  onClick={() => {
                    if (!elig.ok) return;
                    onCommand?.({ type: "SET_DEFCON", level: lvl });
                    setStatusMessage(`Switched to DEFCON ${lvl}`);
                  }}
                >
                  {lvl}
                </button>
              );
            })}
            {worldDefcon < myDefcon && (
              <span
                className="heg-world-defcon-pill"
                data-defcon={worldDefcon}
                title={`Another nuclear power has escalated to DEFCON ${worldDefcon}`}
              >
                World DEFCON {worldDefcon}
              </span>
            )}
          </div>
        ) : (
          <div
            className="heg-defcon-badge"
            data-defcon={worldDefcon}
            title="Only nuclear-armed states can change DEFCON levels"
          >
            WORLD DEFCON {worldDefcon}
          </div>
        )}
      </div>

      {/* Right: Modern Web Guidance Compliant Toolbar */}
      <div
        ref={toolbarRef}
        role="toolbar"
        aria-label="Map view and simulation controls"
        className="heg-toolbar"
        onFocus={handleToolbarFocusIn}
        onKeyDown={handleToolbarKeyDown}
        {...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
      >
        <div role="group" aria-label="Map view" className="heg-toolbar-group">
          {MAP_MODE_BUTTONS.map((btn) => (
            <button
              key={btn.mode}
              type="button"
              className="heg-tool-btn"
              aria-pressed={mapMode === btn.mode}
              onClick={() => onSetMapMode(btn.mode)}
            >
              {btn.label}
            </button>
          ))}
        </div>

        <span role="separator" aria-orientation="vertical" className="heg-toolbar-sep" />

        <div role="group" aria-label="Date and speed" className="heg-toolbar-group">
          <span className="heg-date" aria-live="off">
            {dateLabel}
          </span>

          <button
            type="button"
            className="heg-tool-btn heg-tool-icon"
            data-alert="true"
            aria-pressed={paused}
            aria-label="Pause simulation"
            title="Pause or resume (Space)"
            onClick={onTogglePause}
          >
            {paused ? <Play size={13} aria-hidden="true" /> : <Pause size={13} aria-hidden="true" />}
          </button>

          {SPEED_BUTTONS.map((btn) => (
            <button
              key={btn.speed}
              type="button"
              className="heg-tool-btn"
              aria-pressed={!paused && speed === btn.speed}
              aria-label={`Speed ${btn.label}`}
              onClick={() => onSetSpeed(btn.speed)}
            >
              {btn.label}
            </button>
          ))}
        </div>

        <span role="separator" aria-orientation="vertical" className="heg-toolbar-sep" />

        <div role="group" aria-label="Session" className="heg-toolbar-group">
          <button
            type="button"
            className="heg-tool-btn heg-tool-icon"
            aria-label="Save game"
            title="Save game to named slot"
            onClick={() => {
              if (onOpenSaveModal) {
                onOpenSaveModal();
                return;
              }
              const res = onSaveGame();
              setStatusMessage(res === false ? "Save failed" : `Saved ${dateLabel}`);
            }}
          >
            <Save size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="heg-tool-btn heg-tool-icon"
            aria-label="Load game"
            title="Load saved campaign slot"
            aria-disabled={(!hasSavedGame && !onOpenLoadModal) || undefined}
            onClick={() => {
              if (onOpenLoadModal) {
                onOpenLoadModal();
                return;
              }
              if (!hasSavedGame) return;
              const res = onLoadGame();
              setStatusMessage(res === false ? "No saved game" : "Game loaded");
            }}
          >
            <Download size={13} aria-hidden="true" />
          </button>
        </div>
      </div>

      <p role="status" className="heg-sr-only">
        {statusMessage}
      </p>
    </header>
  );
}
