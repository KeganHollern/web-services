// LoadSaveFlow — the Load Save stepper wrapping SlotPicker → FactionPicker →
// ModePicker (lobby.md).
//
// The **EraPicker step is SKIPPED**: a loaded save's era is fixed by the
// snapshot (`GalaxyState.era`). Selecting a slot navigates straight to
// `load/faction`, carrying the era read off the save's preview — the player
// never picks an era on the Load path. The only meaningful pick is faction, and
// it defaults to the save's `hostFactionId` (lobby.md / persistence.md) while
// still allowing override — *this* host picks for *this* session.
//
// State model mirrors NewGameFlow.ts: the route stack IS the state (`load/slot`
// → `load/faction {slotId, era, savedHostFactionId}` → `load/mode {slotId,
// hostFactionId}`); forward picks `store.navigate(...)`, breadcrumb back is
// `store.back()`.
//
// Terminal step (ModePicker): SP resolves a `load-save` `LobbyResult` up
// through `LobbyRoot`'s `resolve` seam (the host runs `bootstrapSession` →
// `loadGame(slot)`); MP navigates to `mp/host-wait` carrying the result. The
// SP/MP fork is the pure `loadModeTransition` so it is Node-testable without
// rendering (docs/deployment.md: `src/ui/**` rendering is coverage-exempt —
// `solid-js/html` resolves to the SSR stub under Vitest).
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header.

import type { JSX } from 'solid-js';
import html from 'solid-js/html';

import { findEra } from '@core/eras';
import type { FactionId } from '@core/types';

import { audioBus } from '@audio/bus';
import { STEP_TITLES } from '@content/text/menus';

import { cardSize } from './cardSize';
import { FactionPicker } from './FactionPicker';
import { ModePicker, type GameMode } from './ModePicker';
import type { NewGameModeTransition } from './NewGameFlow';
import { SlotPicker, type SlotRowModel } from './SlotPicker';
import type { LobbyResult, LobbyStore, SaveSlotId } from './routes';

export const LOAD_SAVE_FLOW_TESTID = 'load-save-flow';
export const LOAD_SAVE_BACK_TESTID = 'load-save-back';

// -----------------------------------------------------------------------------
// Pure mode→action transition — Node-testable.
// -----------------------------------------------------------------------------

// Same shape as the New Game flow's terminal transition (resolve in SP,
// navigate to `mp/host-wait` in MP) — reuse its type.
export type LoadModeTransition = NewGameModeTransition;

/**
 * Map a chosen slot + host faction + mode to the next action. Assembles the
 * `load-save` `LobbyResult`. The faction pick only chooses which side the
 * player sits on; the saved galaxy stays as it is. SP resolves up to
 * `LobbyRoot`; MP pushes `mp/host-wait` carrying the result.
 */
export function loadModeTransition(
  slot: SaveSlotId,
  hostFactionId: FactionId,
  mode: GameMode,
): LoadModeTransition {
  const result: LobbyResult = { kind: 'load-save', slot, hostFactionId, mode };
  return mode === 'sp'
    ? { kind: 'resolve', result }
    : { kind: 'navigate', route: { kind: 'mp/host-wait', result } };
}

// -----------------------------------------------------------------------------
// Styling — consistent with NewGameFlow.ts's card.
// -----------------------------------------------------------------------------

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'align-items: stretch',
  'gap: 16px',
  ...cardSize(540),
  'background: rgba(12, 16, 26, 0.92)',
  'border: 1px solid rgba(120, 160, 220, 0.3)',
  'border-radius: 10px',
  'box-shadow: 0 12px 48px rgba(0, 0, 0, 0.55)',
].join('; ');

const TITLE_STYLE = [
  'margin: 0',
  'font-size: 18px',
  'font-weight: 700',
  'letter-spacing: 0.04em',
  'text-align: center',
  'color: #c8d2e0',
].join('; ');

const BACK_STYLE = [
  'align-self: flex-start',
  'padding: 6px 14px',
  'font-size: 13px',
  'font-family: inherit',
  'color: rgba(200, 210, 224, 0.85)',
  'background: transparent',
  'border: 1px solid rgba(120, 160, 220, 0.35)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

// -----------------------------------------------------------------------------
// View.
// -----------------------------------------------------------------------------

export type LoadSaveFlowProps = {
  readonly store: LobbyStore;
  // The `LobbyRoot` hand-off; SP mode resolves through it (the host's
  // `bootstrapSession` → `loadGame`).
  readonly resolve: (result: LobbyResult) => void;
};

export function LoadSaveFlow(props: LoadSaveFlowProps): JSX.Element {
  const { store } = props;

  const goBack = (): void => {
    audioBus.emit('ui.menuButton', {});
    store.back();
  };

  // The current step's body. Re-runs on every route change, mounting the picker
  // for the precise `load/*` kind and reading the carried state off the frame.
  const stepBody = (): JSX.Element => {
    const route = store.route();
    switch (route.kind) {
      case 'load/slot':
        return SlotPicker({
          // A selected (available) slot fixes the era from the save and jumps
          // straight to faction — the EraPicker step is skipped.
          onSelect: (model: SlotRowModel): void => {
            store.navigate({
              kind: 'load/faction',
              slotId: model.slotId,
              era: model.eraId,
              savedHostFactionId: model.hostFactionId,
            });
          },
          // Empty state → back to root. `load/slot`'s parent is always
          // `root`, so a generic pop is "back to menu".
          onEmptyBack: (): void => {
            store.back();
          },
        });
      case 'load/faction': {
        const era = findEra(route.era);
        // Defensive: only available rows (enabled era) reach here, so the era
        // is always in the registry; render nothing rather than throw in view.
        if (era === undefined) return null as unknown as JSX.Element;
        return FactionPicker({
          era,
          // Default to the saved host's faction, still overridable — this
          // host picks for this session.
          defaultFactionId: route.savedHostFactionId,
          onCommit: (hostFactionId: FactionId): void => {
            store.navigate({ kind: 'load/mode', slotId: route.slotId, hostFactionId });
          },
        });
      }
      case 'load/mode': {
        const { slotId, hostFactionId } = route;
        return ModePicker({
          onSelect: (mode: GameMode): void => {
            const transition = loadModeTransition(slotId, hostFactionId, mode);
            if (transition.kind === 'resolve') {
              props.resolve(transition.result);
            } else {
              store.navigate(transition.route);
            }
          },
        });
      }
      // Not a load step — LobbyRoot would not mount this component for other
      // route groups. Render nothing.
      default:
        return null as unknown as JSX.Element;
    }
  };

  // There is no 'era' step here: the save fixes the era.
  const stepKey = (): 'slot' | 'faction' | 'mode' => {
    const kind = store.route().kind;
    if (kind === 'load/faction') return 'faction';
    if (kind === 'load/mode') return 'mode';
    return 'slot';
  };

  return html`
    <div data-testid=${LOAD_SAVE_FLOW_TESTID} style=${CARD_STYLE}>
      ${(): JSX.Element | null =>
        store.canGoBack()
          ? (html`
              <button
                type="button"
                data-testid=${LOAD_SAVE_BACK_TESTID}
                style=${BACK_STYLE}
                onClick=${goBack}
              >
                ← Back
              </button>
            ` as unknown as JSX.Element)
          : null}
      <h1 style=${TITLE_STYLE}>${(): string => STEP_TITLES[stepKey()]}</h1>
      ${stepBody}
    </div>
  ` as unknown as JSX.Element;
}
