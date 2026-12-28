import { Trash2, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import {
  deleteSaveSlot,
  listSaveSlots,
  SAVE_SLOT_IDS,
  saveGameToSlot,
  type SaveSlotId,
  type SaveSlotMeta,
} from "../engine/simulation";
import type { GameState } from "../engine/types";

export interface SaveLoadDialogProps {
  readonly mode: "SAVE" | "LOAD" | null;
  readonly state: GameState;
  readonly onClose: () => void;
  readonly onSaved: (slotName: string) => void;
  readonly onLoadSlot: (slotId: SaveSlotId) => void;
  readonly onSlotsChanged?: () => void;
}

function defaultCampaignSaveName(state: GameState): string {
  const player = state.nations[state.playerNationId];
  const ms = state.simTimestampUtcMs || state.startDateUtcMs + state.day * 86_400_000;
  const dateStr = new Date(ms).toISOString().slice(0, 10);
  return `${player?.name ?? state.playerNationId} · ${dateStr}`;
}

export function SaveLoadDialog({
  mode,
  state,
  onClose,
  onSaved,
  onLoadSlot,
  onSlotsChanged,
}: SaveLoadDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = useId();
  const inputId = useId();

  const [slots, setSlots] = useState<Array<SaveSlotMeta | null>>(() => listSaveSlots());
  const [draftName, setDraftName] = useState(() => defaultCampaignSaveName(state));
  const [activeMode, setActiveMode] = useState<"SAVE" | "LOAD">("SAVE");

  const [prevOpenMode, setPrevOpenMode] = useState<"SAVE" | "LOAD" | null>(null);
  if (mode !== prevOpenMode) {
    setPrevOpenMode(mode);
    if (mode !== null) {
      setActiveMode(mode);
      setSlots(listSaveSlots());
      setDraftName(defaultCampaignSaveName(state));
    }
  }

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (mode !== null) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [mode]);

  // Light-dismiss fallback for browsers without native <dialog closedby="any">
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || "closedBy" in HTMLDialogElement.prototype) return;

    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect();
      return (
        e.clientX < r.left ||
        e.clientX > r.right ||
        e.clientY < r.top ||
        e.clientY > r.bottom
      );
    };
    const onDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
    };
    dialog.addEventListener("pointerdown", onDown);
    dialog.addEventListener("pointerup", onUp);
    return () => {
      dialog.removeEventListener("pointerdown", onDown);
      dialog.removeEventListener("pointerup", onUp);
    };
  }, []);

  const handleSaveIntoSlot = (slotId: SaveSlotId, existing: SaveSlotMeta | null) => {
    const chosenName = draftName.trim() || existing?.name || defaultCampaignSaveName(state);
    const ok = saveGameToSlot(state, slotId, chosenName);
    if (ok) {
      setSlots(listSaveSlots());
      onSlotsChanged?.();
      onSaved(chosenName);
      onClose();
    }
  };

  const handleDeleteSlot = (slotId: SaveSlotId) => {
    deleteSaveSlot(slotId);
    setSlots(listSaveSlots());
    onSlotsChanged?.();
  };

  return (
    <dialog
      ref={dialogRef}
      className="heg-dialog heg-saveload-dialog"
      aria-labelledby={titleId}
      onClose={onClose}
      {...({ closedby: "any" } as Record<string, string>)}
    >
      {mode !== null && (
        <div className="heg-dialog-body">
          <div className="heg-saveload-head">
            <h1 id={titleId} className="heg-dialog-h1">
              {activeMode === "SAVE" ? "Save Campaign" : "Load Campaign"}
            </h1>
            <div className="heg-saveload-head-actions">
              <button
                type="button"
                className="heg-btn heg-btn-compact"
                aria-pressed={activeMode === "SAVE"}
                onClick={() => setActiveMode("SAVE")}
              >
                Save
              </button>
              <button
                type="button"
                className="heg-btn heg-btn-compact"
                aria-pressed={activeMode === "LOAD"}
                onClick={() => setActiveMode("LOAD")}
              >
                Load
              </button>
              <button
                type="button"
                className="heg-btn heg-icon-close"
                aria-label="Close save dialog"
                onClick={onClose}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </div>

          {activeMode === "SAVE" && (
            <div className="heg-saveload-name-row">
              <label htmlFor={inputId} className="heg-mini-head">
                Save Name
              </label>
              <input
                id={inputId}
                type="text"
                className="heg-save-input"
                maxLength={44}
                autoFocus
                value={draftName}
                placeholder="Name this save..."
                onChange={(e) => setDraftName(e.target.value)}
              />
            </div>
          )}

          <div className="heg-slot-list" role="group" aria-label="Campaign save slots">
            {SAVE_SLOT_IDS.map((slotId, idx) => {
              const meta = slots[idx] ?? null;
              return (
                <div
                  key={slotId}
                  className="heg-slot-row"
                  data-occupied={Boolean(meta) || undefined}
                >
                  <span className="heg-slot-num">#{idx + 1}</span>

                  {meta ? (
                    <div className="heg-slot-info">
                      <span className="heg-slot-title">{meta.name}</span>
                      <span className="heg-slot-sub">
                        <span
                          className="heg-nation-swatch"
                          style={{ backgroundColor: meta.nationColor }}
                          aria-hidden="true"
                        />
                        <span>{meta.nationName}</span>
                        <span aria-hidden="true">·</span>
                        <span>{meta.simDateStr}</span>
                      </span>
                    </div>
                  ) : (
                    <div className="heg-slot-info">
                      <span className="heg-slot-empty">Empty Slot</span>
                    </div>
                  )}

                  <div className="heg-slot-actions">
                    {activeMode === "SAVE" ? (
                      <button
                        type="button"
                        className="heg-btn heg-btn-teal heg-btn-compact"
                        onClick={() => handleSaveIntoSlot(slotId, meta)}
                      >
                        {meta ? "Overwrite" : "Save Here"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="heg-btn heg-btn-primary heg-btn-compact"
                        autoFocus={idx === 0 && Boolean(meta)}
                        aria-disabled={!meta || undefined}
                        onClick={() => {
                          if (!meta) return;
                          onLoadSlot(slotId);
                          onClose();
                        }}
                      >
                        Load
                      </button>
                    )}

                    {meta && (
                      <button
                        type="button"
                        className="heg-queue-cancel"
                        aria-label={`Delete ${meta.name}`}
                        title="Delete save slot"
                        onClick={() => handleDeleteSlot(slotId)}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </dialog>
  );
}
