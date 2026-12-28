import { useEffect, useId, useMemo, useRef, type SyntheticEvent } from "react";

import type {
  ActivePopupEvent,
  GameCommand,
  GameState,
  PendingPeaceDeal,
} from "../engine/types";

export interface EventDialogProps {
  readonly state: GameState;
  readonly onCommand: (command: GameCommand) => void;
}

type SettlementId =
  | "CONTINUE_WAR"
  | "ANNEX"
  | "PUPPET"
  | "REPARATIONS_DMZ"
  | "CEASEFIRE_FREEZE";

interface PeaceSettlementOption {
  readonly id: SettlementId;
  readonly label: string;
  readonly badges: ReadonlyArray<{
    readonly text: string;
    readonly tone: "positive" | "negative" | "warning" | "neutral";
  }>;
  readonly lockedReason?: string;
}

const VICTOR_PEACE_SETTLEMENTS: ReadonlyArray<Omit<PeaceSettlementOption, "lockedReason">> = [
  {
    id: "CONTINUE_WAR",
    label: "Continue Offensive",
    badges: [
      { text: "Keep Invading", tone: "warning" },
      { text: "Occupy More Land", tone: "neutral" },
    ],
  },
  {
    id: "ANNEX",
    label: "Annex Occupied Regions",
    badges: [
      { text: "+Occupied Land Only", tone: "positive" },
      { text: "4-Year Truce", tone: "neutral" },
    ],
  },
  {
    id: "PUPPET",
    label: "Install Puppet",
    badges: [
      { text: "+Allied Buffer", tone: "positive" },
      { text: "4-Year Truce", tone: "neutral" },
    ],
  },
  {
    id: "REPARATIONS_DMZ",
    label: "Demand Reparations",
    badges: [
      { text: "+War Indemnity", tone: "positive" },
      { text: "4-Year Truce", tone: "neutral" },
    ],
  },
  {
    id: "CEASEFIRE_FREEZE",
    label: "Freeze Frontlines",
    badges: [
      { text: "-War Exhaustion", tone: "positive" },
      { text: "4-Year Truce", tone: "neutral" },
    ],
  },
];

const LOSER_PEACE_SETTLEMENTS: ReadonlyArray<PeaceSettlementOption> = [
  {
    id: "CONTINUE_WAR",
    label: "Refuse & Fight On",
    badges: [
      { text: "Keep Fighting", tone: "warning" },
      { text: "-5 Stability", tone: "negative" },
    ],
  },
  {
    id: "CEASEFIRE_FREEZE",
    label: "Freeze Frontlines",
    badges: [
      { text: "-War Exhaustion", tone: "positive" },
      { text: "4-Year Truce", tone: "neutral" },
    ],
  },
  {
    id: "REPARATIONS_DMZ",
    label: "Accept Terms",
    badges: [
      { text: "Pay Indemnity", tone: "warning" },
      { text: "4-Year Truce", tone: "neutral" },
    ],
  },
];

function toOneSentence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^.+?[.!?](?=\s|$)/);
  return match ? match[0] : trimmed;
}

function doesPlayerHoldEnemyLandOrCity(state: GameState, enemyId: string): boolean {
  const playerId = state.playerNationId;
  for (const city of Object.values(state.cities)) {
    if (city.countryId === enemyId && city.controllerId === playerId) {
      return true;
    }
  }
  if (state.nations[playerId]?.occupations[enemyId]) {
    return true;
  }
  const grid = state.occupationGrids[enemyId];
  if (grid) {
    if (
      grid.cachedContours.some(
        (c) => c.occupierId === playerId && c.polygons.length > 0,
      )
    ) {
      return true;
    }
    const playerWeights = grid.weights[playerId];
    const ownerWeights = grid.weights[enemyId];
    if (playerWeights) {
      for (let i = 0; i < playerWeights.length; i++) {
        if (
          grid.landMask[i] &&
          playerWeights[i] > 0.05 &&
          playerWeights[i] > (ownerWeights?.[i] ?? 0)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function EventDialog({ state, onCommand }: EventDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  const activePeaceDeal: PendingPeaceDeal | null =
    state.pendingPeaceDeals.find(
      (d) => d.victorId === state.playerNationId || d.loserId === state.playerNationId,
    ) ?? null;

  const activeEvent: ActivePopupEvent | null = !activePeaceDeal
    ? state.activeEvents.find((ev) => ev.targetNationId === state.playerNationId) ?? null
    : null;

  const shouldBeOpen = Boolean(activePeaceDeal || activeEvent);

  // Imperatively open via showModal() / close via close() per Modern Web Guidance
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (shouldBeOpen) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [shouldBeOpen]);

  const peaceOptions: ReadonlyArray<PeaceSettlementOption> = useMemo(() => {
    if (!activePeaceDeal) return [];
    if (activePeaceDeal.loserId === state.playerNationId) {
      return LOSER_PEACE_SETTLEMENTS;
    }
    const holdsEnemyLand = doesPlayerHoldEnemyLandOrCity(state, activePeaceDeal.loserId);
    return VICTOR_PEACE_SETTLEMENTS.map((opt) => {
      if (opt.id === "ANNEX" && !holdsEnemyLand) {
        return {
          ...opt,
          lockedReason: "Occupy territory first",
        };
      }
      if (opt.id === "PUPPET" && !holdsEnemyLand && activePeaceDeal.warScore < 60) {
        return {
          ...opt,
          lockedReason: "Capture land first",
        };
      }
      return opt;
    });
  }, [activePeaceDeal, state]);

  const resolveDefaultOrDismiss = () => {
    if (activePeaceDeal) {
      // Pressing Escape dismisses premature peace talks and keeps the current offensive active!
      onCommand({
        type: "RESOLVE_PEACE_DEAL",
        peaceDealId: activePeaceDeal.id,
        settlement: "CONTINUE_WAR",
      });
      return;
    }
    if (activeEvent) {
      const fallbackId =
        activeEvent.options.find(
          (o) => o.id === activeEvent.defaultOptionId && !o.lockedReason,
        )?.id ??
        activeEvent.options.find((o) => !o.lockedReason)?.id ??
        activeEvent.defaultOptionId;
      onCommand({
        type: "RESOLVE_EVENT",
        eventUid: activeEvent.uid,
        optionId: fallbackId,
      });
    }
  };

  const handleCancel = (e: SyntheticEvent<HTMLDialogElement>) => {
    e.preventDefault();
    resolveDefaultOrDismiss();
  };

  const victorName = activePeaceDeal
    ? state.nations[activePeaceDeal.victorId]?.name ?? activePeaceDeal.victorId
    : "";
  const loserName = activePeaceDeal
    ? state.nations[activePeaceDeal.loserId]?.name ?? activePeaceDeal.loserId
    : "";

  return (
    <dialog
      ref={dialogRef}
      className="heg-dialog"
      aria-labelledby={titleId}
      data-urgency={activeEvent?.urgency}
      onCancel={handleCancel}
    >
      {activePeaceDeal && (
        <div className="heg-dialog-body">
          <span className="heg-dialog-tag" data-tone="warning">
            {activePeaceDeal.victorId === state.playerNationId ? "ENEMY SURRENDER OFFER" : "PEACE TALKS"}
          </span>

          <h1 id={titleId} className="heg-dialog-h1">
            {activePeaceDeal.victorId === state.playerNationId
              ? `${loserName} Requests Peace`
              : `${victorName} Demands Terms`}
          </h1>

          <p className="heg-dialog-desc">
            {activePeaceDeal.victorId === state.playerNationId
              ? `${loserName} is collapsing—impose peace terms now or continue your offensive to occupy more territory.`
              : `${victorName} has seized our capital—refuse and fight on, or accept armistice terms.`}
          </p>

          <div className="heg-dialog-options">
            {peaceOptions.map((opt) => {
              const isLocked = Boolean(opt.lockedReason);
              return (
                <button
                  key={opt.id}
                  type="button"
                  className="heg-option-card"
                  autoFocus={opt.id === "CONTINUE_WAR"}
                  aria-disabled={isLocked || undefined}
                  onClick={() => {
                    if (isLocked) return;
                    onCommand({
                      type: "RESOLVE_PEACE_DEAL",
                      peaceDealId: activePeaceDeal.id,
                      settlement: opt.id,
                    });
                  }}
                >
                  <span className="heg-option-title">{opt.label}</span>
                  <div className="heg-option-badges">
                    {isLocked ? (
                      <span className="heg-badge" data-tone="warning">
                        {opt.lockedReason}
                      </span>
                    ) : (
                      opt.badges.slice(0, 2).map((b) => (
                        <span key={b.text} className="heg-badge" data-tone={b.tone}>
                          {b.text}
                        </span>
                      ))
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {!activePeaceDeal && activeEvent && (
        <div className="heg-dialog-body">
          <span
            className="heg-dialog-tag"
            data-tone={activeEvent.urgency === "CRISIS_COUNTDOWN" ? "negative" : undefined}
          >
            CRISIS
          </span>

          <h1 id={titleId} className="heg-dialog-h1">
            {activeEvent.title}
          </h1>

          <p className="heg-dialog-desc">{toOneSentence(activeEvent.description)}</p>

          <div className="heg-dialog-options">
            {activeEvent.options.map((opt) => {
              const isLocked = Boolean(opt.lockedReason);
              const isDefault = opt.id === activeEvent.defaultOptionId;
              const pills = opt.badges.slice(0, 2);

              return (
                <button
                  key={opt.id}
                  type="button"
                  className="heg-option-card"
                  autoFocus={isDefault && !isLocked}
                  aria-disabled={isLocked || undefined}
                  title={opt.lockedReason}
                  onClick={() => {
                    if (isLocked) return;
                    onCommand({
                      type: "RESOLVE_EVENT",
                      eventUid: activeEvent.uid,
                      optionId: opt.id,
                    });
                  }}
                >
                  <span className="heg-option-title">{opt.label}</span>
                  <div className="heg-option-badges">
                    {isLocked ? (
                      <span className="heg-badge" data-tone="negative">
                        Locked
                      </span>
                    ) : (
                      pills.map((badge, idx) => (
                        <span
                          key={`${badge.text}-${idx}`}
                          className="heg-badge"
                          data-tone={badge.tone}
                        >
                          {badge.text}
                        </span>
                      ))
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </dialog>
  );
}
