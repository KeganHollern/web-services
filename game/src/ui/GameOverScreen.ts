// Game-over overlay. When the galaxy tick fires `game-victory`
// (`src/galaxy/victory.ts`), this Solid component shows a full-screen modal
// with the outcome and a "Return to lobby" button.
//
// Source-of-truth docs:
//   - galaxy.md — `winnerFactionId` semantics: a surviving faction id, or
//     `null` for the all-zero draw.
//   - lobby.md — LobbyRoot is the first screen; SceneManager and LobbyRoot
//     never coexist. "Return to lobby" is the unwind path back to that root
//     state.
//   - sessions.md, The end — the host's `onReturnToLobby` disposes the
//     active Session (`Session.stop()`, which closes every peer — in MP
//     that disconnects the WebRtcPeer from signaling cleanly) and tears
//     down the SceneManager before returning to the lobby. This component
//     owns the *decision* (render
//     + button); the host owns the *teardown* via the injected callback,
//     so the ui layer never imports Session / SceneManager lifecycle.
//   - audio.md — `game-victory` is delivered on the existing `galaxyBus`
//     mitt instance (the same one-way sim→render pipe the other galaxy
//     events use). This component subscribes; it never emits onto it.
//
// Why a callback seam: `onReturnToLobby` is a callback of the host. main.ts
// disposes the Session + SceneManager and loads the page again. The
// GameOverScreen stays a pure UI surface.
//
// Not paused, just over: the overlay blocks pointer events to the scenes
// underneath (full-screen, `pointer-events: auto`) but does NOT touch the
// clock. The galaxy + any live battle keep ticking — the determinism
// contract has no notion of pause for an ended game, and stopping the
// clock here would be a sim-affecting side effect from the ui layer.
//
// Why `solid-js/html` (not JSX): same rationale as `timeControlBar.ts` /
// `HUD.ts` — the project has no `vite-plugin-solid` / JSX tsconfig, so
// components use the `solid-js/html` template API. Per docs/deployment.md
// `src/ui/**` is coverage-exempt: `solid-js/html` rendering
// resolves to the SSR stub under Vitest, so the *rendering* is verified by
// manual `?scene=galaxy` smoke, while the testable surface here is the pure
// `gameOverCopy` derivation and the `createGameOverState` bus seam (both
// Node-runnable, covered in `__tests__/GameOverScreen.test.ts`).

import type { FactionId } from '@core/types';
import { galaxyBus, type GalaxyEvents } from '@galaxy/bus';
import type { GameVictoryEvent } from '@galaxy/victory';
import type { Emitter } from 'mitt';
import type { Accessor, JSX } from 'solid-js';
import { createSignal, onCleanup } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { sideText } from './sideText';
import { FONT_DISPLAY, modalCardChrome } from './theme';
import { audioBus } from '@audio/bus';
import { ENDINGS, warWonBy } from '@content/text/endgame';

// Test ids — exported so the manual smoke + any future harness can grep
// for the exact selectors (mirrors `PLANET_PANEL_TESTID` etc.).
export const GAME_OVER_SCREEN_TESTID = 'game-over-screen';
export const GAME_OVER_HEADLINE_TESTID = 'game-over-headline';
export const GAME_OVER_OUTCOME_TESTID = 'game-over-outcome';
export const GAME_OVER_RETURN_TESTID = 'game-over-return';

// -----------------------------------------------------------------------------
// Copy derivation — pure, Node-testable.
// -----------------------------------------------------------------------------

export type GameOverKind = 'victory' | 'defeat' | 'draw';

export type GameOverCopy = {
  readonly kind: GameOverKind;
  readonly headline: string;
  // What happened, in plain words: who won.
  readonly outcome: string;
};

/**
 * Map a `game-victory` payload to the outcome copy from the *local
 * player's* perspective. Pure — no DOM, no signals.
 *
 *   - `winnerFactionId === localFactionId`        → victory
 *   - `winnerFactionId` is another faction        → defeat
 *   - `winnerFactionId === null` (all-zero draw)  → draw
 *
 * A won tutorial has its own words, because no war was won.
 *
 * `resolveFactionName` reads the active game's roster. It is only asked for a
 * side the texts don't know; without an answer the raw id is shown.
 */
export function gameOverCopy(
  event: GameVictoryEvent,
  localFactionId: FactionId,
  resolveFactionName: (id: FactionId) => string | undefined,
  tutorial = false,
): GameOverCopy {
  const winner = event.winnerFactionId;
  if (winner === null) {
    return { kind: 'draw', ...ENDINGS.draw };
  }
  if (tutorial && winner === localFactionId) {
    return { kind: 'victory', ...ENDINGS.tutorial };
  }
  const kind = winner === localFactionId ? 'victory' : 'defeat';
  return {
    kind,
    headline: ENDINGS[kind].headline,
    outcome: warWonBy({ winner: sideText(winner, resolveFactionName(winner)).title }),
  };
}

// -----------------------------------------------------------------------------
// Bus-subscription state seam — Node-testable (no `solid-js/web`).
// -----------------------------------------------------------------------------

export type GameOverState = {
  // Latest `game-victory` payload, or `null` until the game ends. The
  // modal shows itself the moment this flips non-null. There is a
  // single fire per game; a re-fire (defensive) simply overwrites.
  readonly event: Accessor<GameVictoryEvent | null>;
  // Detach the bus subscription. Idempotent via mitt's `off`.
  readonly dispose: () => void;
};

export type CreateGameOverStateOptions = {
  // Defaults to the module-singleton `galaxyBus`. Tests inject a fresh
  // emitter so subscriptions don't leak across cases.
  readonly bus?: Emitter<GalaxyEvents>;
};

export function createGameOverState(options: CreateGameOverStateOptions = {}): GameOverState {
  const bus = options.bus ?? galaxyBus;
  const [event, setEvent] = createSignal<GameVictoryEvent | null>(null);
  const handler = (e: GameVictoryEvent): void => {
    setEvent(e);
  };
  bus.on('game-victory', handler);
  return {
    event,
    dispose: (): void => {
      bus.off('game-victory', handler);
    },
  };
}

// -----------------------------------------------------------------------------
// View + mount.
// -----------------------------------------------------------------------------

// Per-outcome accent for the headline. Colour only — confetti / animation
// are explicitly out of scope. Greens / reds / neutrals echo the HUD's
// `rgba(120, 160, 220, …)` accent family.
const HEADLINE_ACCENT: Record<GameOverKind, string> = {
  victory: '#7fd49a',
  defeat: '#e2786f',
  draw: '#c8d2e0',
};

function overlayStyle(visible: boolean): string {
  return [
    'position: fixed',
    'inset: 0',
    // Above every `#hud` overlay (time bar, panels, marquee z=50, audio
    // harness z=200). The game is over — covering the HUD is intended.
    'z-index: 1000',
    `display: ${visible ? 'flex' : 'none'}`,
    'align-items: center',
    'justify-content: center',
    // `auto` (vs the `#hud` root's `none`) makes the overlay swallow every
    // pointer event so clicks can't reach the scenes underneath.
    `pointer-events: ${visible ? 'auto' : 'none'}`,
    'background: rgba(4, 6, 12, 0.78)',
    'font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  ].join('; ');
}

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'align-items: center',
  'gap: 16px',
  'box-sizing: border-box',
  'width: min(560px, calc(100vw / var(--ui-scale, 1) - 24px))',
  'padding: 44px clamp(20px, 6vw, 56px)',
  ...modalCardChrome(),
].join('; ');

function headlineStyle(kind: GameOverKind): string {
  return [
    'margin: 0',
    'font-size: 42px',
    `font-family: ${FONT_DISPLAY}`,
    'letter-spacing: 0.12em',
    'text-transform: uppercase',
    `color: ${HEADLINE_ACCENT[kind]}`,
    `text-shadow: 0 0 16px ${HEADLINE_ACCENT[kind]}66`,
    'text-align: center',
  ].join('; ');
}

const OUTCOME_STYLE = [
  'margin: 0 0 12px',
  'font-size: 16px',
  'line-height: 1.5',
  'text-align: center',
  'color: rgba(200, 214, 232, 0.8)',
].join('; ');

const RETURN_BUTTON_STYLE = [
  'min-width: 200px',
  'padding: 10px 18px',
  'font-size: 14px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.45)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

export type GameOverScreenProps = {
  // The local player's faction — decides Victory vs Defeat.
  readonly localFactionId: FactionId;
  // Resolves a faction id to its display name (host passes a reader over
  // the active `GalaxyState.factions`).
  readonly resolveFactionName: (id: FactionId) => string | undefined;
  // The game was the tutorial.
  readonly tutorial?: boolean;
  // Invoked when the player clicks "Return to lobby". The host disposes
  // the Session + SceneManager and remounts LobbyRoot (sessions.md /
  // lobby.md). This component does not perform the teardown itself.
  readonly onReturnToLobby: () => void;
  // Defaults to `galaxyBus`. Tests inject a fresh emitter.
  readonly bus?: Emitter<GalaxyEvents>;
};

function GameOverScreenView(props: GameOverScreenProps): JSX.Element {
  const state = createGameOverState({ bus: props.bus });
  // Detach the bus subscription when the Solid root tears down (the
  // `render` dispose returned by `mountGameOverScreen`).
  onCleanup(state.dispose);

  const onReturn = (): void => {
    // Player-facing button activation fires `ui.button` (audio.md),
    // same as the time-control bar.
    audioBus.emit('ui.button', {});
    props.onReturnToLobby();
  };

  return html`
    <div
      data-testid=${GAME_OVER_SCREEN_TESTID}
      role="dialog"
      aria-modal="true"
      style=${(): string => overlayStyle(state.event() !== null)}
    >
      ${(): JSX.Element | null => {
        const e = state.event();
        if (e === null) return null;
        const copy = gameOverCopy(
          e,
          props.localFactionId,
          props.resolveFactionName,
          props.tutorial,
        );
        return html`
          <div style=${CARD_STYLE}>
            <h1
              data-testid=${GAME_OVER_HEADLINE_TESTID}
              data-kind=${copy.kind}
              style=${headlineStyle(copy.kind)}
            >
              ${copy.headline}
            </h1>
            <p data-testid=${GAME_OVER_OUTCOME_TESTID} style=${OUTCOME_STYLE}>${copy.outcome}</p>
            <button
              type="button"
              data-testid=${GAME_OVER_RETURN_TESTID}
              onClick=${onReturn}
              style=${RETURN_BUTTON_STYLE}
            >
              Return to lobby
            </button>
          </div>
        ` as unknown as JSX.Element;
      }}
    </div>
  ` as unknown as JSX.Element;
}

export type MountedGameOverScreen = {
  // Tear down the Solid root (and the bus subscription via onCleanup).
  // Idempotent.
  dispose(): void;
};

export function mountGameOverScreen(
  root: HTMLElement,
  props: GameOverScreenProps,
): MountedGameOverScreen {
  const disposeFn = render(() => GameOverScreenView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
