// Connection-lost modal (MP disconnect tearing). When the MP
// `WebRtcPeer.onClose` fires mid-session with a non-local reason (the remote
// peer hung up, or ICE failed), this full-screen Solid modal appears and the
// only action is "Return to lobby". Mid-session join is not supported, so a
// drop ends the session (sessions.md).
//
// Trigger model — imperative, not a bus: the close signal is a single
// `Peer.onClose` callback the host wires at session construction (main.ts),
// not a `galaxyBus` event. So unlike `GameOverScreen` this component exposes a
// `show(reason)` handle from `mount` and the host calls it from the onClose
// subscription. A `{ kind: 'local' }` reason (our OWN `Session.stop()` during
// return-to-lobby closes every peer → onClose('local')) must NOT raise the
// modal — the host filters it before calling `show` (and `show` guards too).
//
// The host owns the teardown: `onReturnToLobby` disposes the Session
// (`Session.stop()` closes the now-dead peer cleanly) + the SceneManager and
// remounts the lobby (the shared `createReturnToLobby` path, returnToLobby.ts).
// This component is a pure UI surface — it never imports Session / SceneManager
// lifecycle.
//
// Why `solid-js/html` (not JSX) + coverage posture: identical rationale to
// GameOverScreen.ts. The pure, Node-testable surface is `connectionLostCopy`;
// the rendering is verified by the manual MP smoke (two browser tabs).

import type { CloseReason } from '@session/peer';
import type { JSX } from 'solid-js';
import { createSignal } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { audioBus } from '@audio/bus';
import { AUTOSAVE_NOTE, CONNECTION_LOST } from '@content/text/connection';

export const CONNECTION_LOST_TESTID = 'connection-lost-modal';
export const CONNECTION_LOST_RETURN_TESTID = 'connection-lost-return';
export const CONNECTION_LOST_SAVE_TESTID = 'connection-lost-save';

// -----------------------------------------------------------------------------
// Copy derivation — pure, Node-testable.
// -----------------------------------------------------------------------------

export type ConnectionLostCopy = {
  readonly headline: string;
  readonly detail: string;
};

/**
 * Map a `CloseReason` to the modal copy. Pure — no DOM, no signals.
 *   - `remote`          → the other player hung up (channel/connection closed).
 *   - `transport-error` → ICE / NAT traversal failed mid-session.
 *   - `local`           → our own teardown; not normally shown (the host
 *     filters it), but copy is provided so a defensive `show` never blanks.
 */
export function connectionLostCopy(reason: CloseReason): ConnectionLostCopy {
  return CONNECTION_LOST[reason.kind];
}

// -----------------------------------------------------------------------------
// View + mount.
// -----------------------------------------------------------------------------

function overlayStyle(visible: boolean): string {
  return [
    'position: fixed',
    'inset: 0',
    // Above the GameOverScreen (z=1000) too: a mid-session drop supersedes any
    // other overlay — the game cannot continue without the peer.
    'z-index: 1100',
    `display: ${visible ? 'flex' : 'none'}`,
    'align-items: center',
    'justify-content: center',
    `pointer-events: ${visible ? 'auto' : 'none'}`,
    'background: rgba(4, 6, 12, 0.82)',
    'font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  ].join('; ');
}

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'align-items: center',
  'gap: 18px',
  'padding: 36px 52px',
  'background: rgba(12, 16, 26, 0.94)',
  'border: 1px solid rgba(226, 120, 111, 0.4)',
  'border-radius: 10px',
  'box-shadow: 0 12px 48px rgba(0, 0, 0, 0.55)',
  'max-width: 420px',
].join('; ');

const HEADLINE_STYLE = [
  'margin: 0',
  'font-size: 30px',
  'font-weight: 700',
  'letter-spacing: 0.04em',
  'color: #e2786f',
  'text-align: center',
].join('; ');

const DETAIL_STYLE = [
  'margin: 0',
  'font-size: 14px',
  'line-height: 1.5',
  'color: #c8d2e0',
  'text-align: center',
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

export type ConnectionLostModalProps = {
  // Invoked when the player clicks "Return to lobby". The host disposes the
  // Session + SceneManager and remounts the lobby (the shared returnToLobby
  // path). This component does not perform the teardown itself.
  readonly onReturnToLobby: () => void;
  // Optional save path. When provided, the modal shows the autosave note and
  // a "Save game…" button that invokes this (the host opens the SaveMenu
  // overlay). The galaxy state is still loaded after a drop — only the peer
  // is gone — so saving remains valid until return-to-lobby tears down.
  readonly onSaveGame?: () => void;
  // While true the overlay hides WITHOUT clearing its reason — used to let
  // the SaveMenu (z 910, below this modal's 1100) show through while open.
  // Reactive: reads a signal (the host passes `() => saveMenuState.open()`).
  readonly isObscured?: () => boolean;
};

export type MountedConnectionLostModal = {
  // Raise the modal for a dropped connection. A `{ kind: 'local' }` reason is
  // ignored (our own teardown is not a "lost" connection). Idempotent — the
  // first non-local reason wins; later calls are no-ops.
  show(reason: CloseReason): void;
  // Tear down the Solid root. Idempotent.
  dispose(): void;
};

export function mountConnectionLostModal(
  root: HTMLElement,
  props: ConnectionLostModalProps,
): MountedConnectionLostModal {
  const [reason, setReason] = createSignal<CloseReason | null>(null);

  const onReturn = (): void => {
    audioBus.emit('ui.button', {});
    props.onReturnToLobby();
  };

  const onSave = (): void => {
    audioBus.emit('ui.button', {});
    props.onSaveGame?.();
  };

  const View = (): JSX.Element =>
    html`
      <div
        data-testid=${CONNECTION_LOST_TESTID}
        role="dialog"
        aria-modal="true"
        style=${(): string => overlayStyle(reason() !== null && props.isObscured?.() !== true)}
      >
        ${(): JSX.Element | null => {
          const r = reason();
          if (r === null) return null;
          const copy = connectionLostCopy(r);
          // The autosave note is true whenever there is a save path (MP
          // sessions): main.ts writes the autosave in the same onClose handler
          // that calls `show`.
          return html`
            <div style=${CARD_STYLE}>
              <h1 style=${HEADLINE_STYLE}>${copy.headline}</h1>
              <p style=${DETAIL_STYLE}>${copy.detail}</p>
              ${props.onSaveGame !== undefined
                ? (html`<p style=${DETAIL_STYLE}>${AUTOSAVE_NOTE}</p>
                    <button
                      type="button"
                      data-testid=${CONNECTION_LOST_SAVE_TESTID}
                      onClick=${onSave}
                      style=${RETURN_BUTTON_STYLE}
                    >
                      Save game…
                    </button>` as unknown as JSX.Element)
                : null}
              <button
                type="button"
                data-testid=${CONNECTION_LOST_RETURN_TESTID}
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

  const disposeFn = render(View, root);
  let disposed = false;
  return {
    show(r: CloseReason): void {
      if (r.kind === 'local') return; // our own teardown — not a lost connection
      if (reason() !== null) return; // first drop wins
      setReason(r);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
