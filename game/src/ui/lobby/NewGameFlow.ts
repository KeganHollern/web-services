// NewGameFlow — the stepper that wraps EraPicker → FactionPicker → ModePicker →
// DifficultyPicker (lobby.md).
//
// The route stack IS the state: `new-game/era` → `new-game/faction {eraId}` →
// `new-game/mode {eraId, hostFactionId}`. A pick calls `store.navigate(...)`,
// the back button `store.back()`, which drops the most recent field. A second
// copy of the picks in a local signal could drift from the route.
//
// After ModePicker, SP goes on to `new-game/difficulty`, which resolves a
// `LobbyResult` up through `LobbyRoot`'s `resolve` seam (the host runs
// `bootstrapSession`); MP navigates to `mp/host-wait` carrying the result. The
// SP/MP fork + guest-faction computation is the pure `newGameModeTransition` so
// it is Node-testable without rendering (docs/deployment.md: `src/ui/**` rendering is
// coverage-exempt — `solid-js/html` resolves to the SSR stub under Vitest).
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header.

import type { JSX } from 'solid-js';
import html from 'solid-js/html';

import { findEra, otherFactionId } from '@core/eras';
import type { EraId, FactionId } from '@core/types';

import { audioBus } from '@audio/bus';
import { STEP_TITLES } from '@content/text/menus';

import type { AiDifficultyPresetName } from '@ai/presets';

import { cardSize } from './cardSize';
import { DifficultyPicker } from './DifficultyPicker';
import { EraPicker } from './EraPicker';
import { FactionPicker } from './FactionPicker';
import { ModePicker, type GameMode } from './ModePicker';
import type { LobbyResult, LobbyRoute, LobbyStore } from './routes';

export const NEW_GAME_FLOW_TESTID = 'new-game-flow';
export const NEW_GAME_BACK_TESTID = 'new-game-back';

// -----------------------------------------------------------------------------
// Pure mode→action transition — Node-testable.
// -----------------------------------------------------------------------------

// The action the terminal ModePicker resolves to, given the accumulated picks
// and the chosen mode. Assembling the `LobbyResult` (incl. the auto-assigned
// `guestFactionId`) lives here so the SP/MP fork is verified without a DOM.
export type NewGameModeTransition =
  // SP: hand the result up to `LobbyRoot.resolve` (host bootstraps).
  | { readonly kind: 'resolve'; readonly result: LobbyResult }
  // MP: push `mp/host-wait` carrying the result.
  | { readonly kind: 'navigate'; readonly route: LobbyRoute };

/**
 * Map the accumulated `{ eraId, hostFactionId }` + chosen `mode` to the next
 * action. `guestFactionId` is computed at the boundary as "the other faction",
 * never chosen.
 *
 * Single Player doesn't resolve yet: it navigates to the `new-game/difficulty`
 * step (the AI opponent's difficulty pick), which then assembles + resolves the
 * `LobbyResult` via {@link newGameDifficultyResult}. Multiplayer assembles the
 * result here (a human guest has no difficulty) and navigates to `mp/host-wait`.
 *
 * @throws if `eraId` is not in the registry, or `hostFactionId` is not a
 *   faction of that era (both are programmer errors — the flow only reaches
 *   ModePicker after EraPicker + FactionPicker have committed valid ids).
 */
export function newGameModeTransition(
  eraId: EraId,
  hostFactionId: FactionId,
  mode: GameMode,
): NewGameModeTransition {
  const era = findEra(eraId);
  if (era === undefined) {
    throw new Error(`newGameModeTransition: unknown era '${eraId}'`);
  }
  if (mode === 'sp') {
    return { kind: 'navigate', route: { kind: 'new-game/difficulty', eraId, hostFactionId } };
  }
  const guestFactionId = otherFactionId(era, hostFactionId);
  const result: LobbyResult = {
    kind: 'new-game',
    era: eraId,
    hostFactionId,
    guestFactionId,
    mode,
  };
  return { kind: 'navigate', route: { kind: 'mp/host-wait', result } };
}

/**
 * Assemble the singleplayer `LobbyResult` from the accumulated picks + the
 * chosen AI difficulty (the terminal `new-game/difficulty` step). `mode` is
 * always `'sp'` here — this path is only reached after ModePicker chose Single
 * Player. `guestFactionId` is computed as "the other faction".
 *
 * @throws if `eraId` is not in the registry, or `hostFactionId` is not a
 *   faction of that era (programmer errors — same preconditions as
 *   {@link newGameModeTransition}).
 */
export function newGameDifficultyResult(
  eraId: EraId,
  hostFactionId: FactionId,
  spDifficulty: AiDifficultyPresetName,
): LobbyResult {
  const era = findEra(eraId);
  if (era === undefined) {
    throw new Error(`newGameDifficultyResult: unknown era '${eraId}'`);
  }
  const guestFactionId = otherFactionId(era, hostFactionId);
  return {
    kind: 'new-game',
    era: eraId,
    hostFactionId,
    guestFactionId,
    mode: 'sp',
    spDifficulty,
  };
}

// -----------------------------------------------------------------------------
// Styling — consistent with LobbyRoot.ts's card.
// -----------------------------------------------------------------------------

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'align-items: stretch',
  'gap: 16px',
  ...cardSize(500),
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

export type NewGameFlowProps = {
  readonly store: LobbyStore;
  // The `LobbyRoot` hand-off; SP mode resolves through it.
  readonly resolve: (result: LobbyResult) => void;
};

export function NewGameFlow(props: NewGameFlowProps): JSX.Element {
  const { store } = props;

  const goBack = (): void => {
    audioBus.emit('ui.menuButton', {});
    store.back();
  };

  // The current step's body. Re-runs on every route change (forward navigate
  // or back), mounting the picker for the precise `new-game/*` kind and
  // reading the carried state off the route frame.
  const stepBody = (): JSX.Element => {
    const route = store.route();
    switch (route.kind) {
      case 'new-game/era':
        return EraPicker({
          onSelect: (eraId: EraId): void => {
            // The tutorial is a fixed, guided single-player scenario: it skips
            // the faction/mode/difficulty steps and resolves straight to a
            // Charter SP game via the existing `resolve` seam. The AI is
            // mounted inert for the tutorial (see app/galaxyHost.ts), so
            // `spDifficulty` is cosmetic here — `'easy'` just keeps the
            // `LobbyResult` well-formed and the SP starting-credits handicap
            // minimal.
            if (eraId === 'tutorial') {
              props.resolve({
                kind: 'new-game',
                era: 'tutorial',
                hostFactionId: 'charter',
                guestFactionId: 'marshalate',
                mode: 'sp',
                spDifficulty: 'easy',
              });
              return;
            }
            store.navigate({ kind: 'new-game/faction', eraId });
          },
        });
      case 'new-game/faction': {
        const era = findEra(route.eraId);
        // Defensive: EraPicker only emits ids from the registry, so this is
        // unreachable in practice; render nothing rather than throw in view.
        if (era === undefined) return null as unknown as JSX.Element;
        return FactionPicker({
          era,
          onCommit: (hostFactionId: FactionId): void => {
            store.navigate({ kind: 'new-game/mode', eraId: route.eraId, hostFactionId });
          },
        });
      }
      case 'new-game/mode': {
        const { eraId, hostFactionId } = route;
        return ModePicker({
          onSelect: (mode: GameMode): void => {
            const transition = newGameModeTransition(eraId, hostFactionId, mode);
            if (transition.kind === 'resolve') {
              props.resolve(transition.result);
            } else {
              store.navigate(transition.route);
            }
          },
        });
      }
      case 'new-game/difficulty': {
        const { eraId, hostFactionId } = route;
        return DifficultyPicker({
          onCommit: (spDifficulty: AiDifficultyPresetName): void => {
            props.resolve(newGameDifficultyResult(eraId, hostFactionId, spDifficulty));
          },
        });
      }
      // Not a new-game step — LobbyRoot would not mount this component for
      // other route groups. Render nothing.
      default:
        return null as unknown as JSX.Element;
    }
  };

  const stepKey = (): 'era' | 'faction' | 'mode' | 'difficulty' => {
    const kind = store.route().kind;
    if (kind === 'new-game/faction') return 'faction';
    if (kind === 'new-game/mode') return 'mode';
    if (kind === 'new-game/difficulty') return 'difficulty';
    return 'era';
  };

  return html`
    <div data-testid=${NEW_GAME_FLOW_TESTID} style=${CARD_STYLE}>
      ${(): JSX.Element | null =>
        store.canGoBack()
          ? (html`
              <button
                type="button"
                data-testid=${NEW_GAME_BACK_TESTID}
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
