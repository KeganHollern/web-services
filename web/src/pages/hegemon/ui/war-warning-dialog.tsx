import { Radiation } from "lucide-react";
import { useEffect, useId, useRef } from "react";

import type { GameState } from "../engine/types";
import type { WarWarning } from "../engine/war-warning";

export interface WarWarningDialogProps {
  readonly state: GameState;
  readonly warning: WarWarning | null;
  readonly onConfirm: (warning: WarWarning) => void;
  readonly onCancel: () => void;
}

/** Asks before an order that would bring more countries into the war than the one it names. */
export function WarWarningDialog({ state, warning, onConfirm, onCancel }: WarWarningDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (warning && !dialog.open) dialog.showModal();
    else if (!warning && dialog.open) dialog.close();
  }, [warning]);

  const targetName = warning ? state.nations[warning.targetId].name : "";
  const joining = warning ? warning.joiningIds.map((id) => state.nations[id]) : [];

  return (
    <dialog
      ref={dialogRef}
      className="heg-dialog heg-war-warning"
      aria-labelledby={titleId}
      data-urgency="CRISIS_COUNTDOWN"
      onClose={onCancel}
      {...({ closedby: "any" } as Record<string, string>)}
    >
      {warning && (
        <div className="heg-dialog-body">
          <h1 id={titleId} className="heg-dialog-h1">
            Declare war on {targetName}?
          </h1>

          <p className="heg-dialog-desc">
            {joining.length === 1 ? "1 country" : `${joining.length} countries`} will defend {targetName}:
          </p>

          <ul className="heg-war-list">
            {joining.map((nation) => (
              <li key={nation.id} className="heg-war-nation">
                <span
                  className="heg-nation-swatch"
                  style={{ backgroundColor: nation.color }}
                  aria-hidden="true"
                />
                {nation.name}
                {nation.nuclearWarheads > 0 && (
                  <span className="heg-war-nuclear" title="Has nuclear weapons">
                    <Radiation size={13} aria-hidden="true" />
                    <span className="sr-only">(has nuclear weapons)</span>
                  </span>
                )}
              </li>
            ))}
          </ul>

          <div className="heg-war-actions">
            <button type="button" className="heg-btn" autoFocus onClick={onCancel}>
              Cancel
            </button>
            <button type="button" className="heg-btn heg-btn-danger" onClick={() => onConfirm(warning)}>
              Declare War
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
