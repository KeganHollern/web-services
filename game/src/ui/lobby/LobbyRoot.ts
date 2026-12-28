// LobbyRoot — the main menu, and the switch between the lobby's screens
// (lobby.md).
//
// Owns the route signal (via `createLobbyStore`, routes.ts) and mounts
// exactly one child per route group:
//
//   group            child
//   ---------------  -------------------------------------------
//   root             RootMenu (below)
//   new-game/*       NewGameFlow       EraPicker→Faction→Mode→Difficulty
//   load/*           LoadSaveFlow      SlotPicker→Faction→Mode
//   mp/host-wait     HostWaitView      CreateRoomScreen
//   mp/guest-join    GuestJoinView     JoinRoomScreen
//   mp/guest-confirm GuestConfirmView  JoinConfirmScreen
//   settings         SettingsScreen
//   credits          CreditsScreen
//
// The MP views are bound to the signaling controller (signalingController.ts),
// which is created ONCE in `LobbyRootView` so the live host room / guest
// connection survives the per-route child remounts the switch causes (a
// remounting child cannot hold a connection).
//
// The lobby is the FIRST screen on app boot, and it never coexists with a
// Three.js scene. This component enforces that *structurally*: it imports
// nothing from @render, so it cannot construct a scene. When the player has
// chosen a game, it calls `onResolve(result, mp?)`; the host (main.ts) unmounts
// the lobby and starts the game.
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header. The route store
// (routes.ts) and the `ROOT_MENU_ITEMS` data the menu maps over are unit-tested
// in __tests__/lobby.test.ts.

import { onCleanup, type JSX } from 'solid-js';
import html from 'solid-js/html';
import { render } from 'solid-js/web';

import { modalCardChrome } from '../theme';
import { audioBus } from '@audio/bus';
import { MAIN_MENU } from '@content/text/menus';
import { createStubSignalingClient, type SignalingClient } from '@net/index';
import type { MpHandoff } from '@lobby/types';

import { cardSize } from './cardSize';
import { CreditsScreen } from './CreditsScreen';
import { createLobbyBackdrop } from './LobbyBackdrop';
import { LoadSaveFlow } from './LoadSaveFlow';
import { MenuTitle } from './MenuTitle';
import {
  GuestConfirmView,
  GuestJoinView,
  HostWaitView,
  type MultiplayerFlowProps,
} from './MultiplayerFlow';
import { NewGameFlow } from './NewGameFlow';
import { SettingsScreen } from './SettingsScreen';
import { createLobbySignaling, type LobbySignaling } from './signalingController';
import {
  createLobbyStore,
  routeGroup,
  type LobbyResult,
  type LobbyRoute,
  type LobbyStore,
} from './routes';

// Test ids — exported so manual smoke + any future harness greps the exact
// selectors (mirrors PLANET_PANEL_TESTID etc.).
export const LOBBY_ROOT_TESTID = 'lobby-root';
export const LOBBY_BACK_TESTID = 'lobby-back';
export const LOBBY_SITE_TESTID = 'lobby-site';

// -----------------------------------------------------------------------------
// Root menu (lobby.md).
// -----------------------------------------------------------------------------

// One entry of the menu. It needs a route and a switch case below. Driven off data
// so "menu shows exactly these buttons" is a pure, Node-testable assertion over
// this array, not a DOM scrape.
export type RootMenuItem = {
  readonly label: string;
  readonly testid: string;
  // The route this entry navigates to (pushed onto the lobby route stack).
  readonly route: LobbyRoute;
};

// Join Multiplayer is only for the guest. The host starts from New Game or Load
// Save.
export const ROOT_MENU_ITEMS: readonly RootMenuItem[] = [
  { label: MAIN_MENU.newGame, testid: 'lobby-new-game', route: { kind: 'new-game/era' } },
  { label: MAIN_MENU.loadSave, testid: 'lobby-load-save', route: { kind: 'load/slot' } },
  { label: MAIN_MENU.joinMultiplayer, testid: 'lobby-join-mp', route: { kind: 'mp/guest-join' } },
  { label: MAIN_MENU.settings, testid: 'lobby-settings', route: { kind: 'settings' } },
  { label: MAIN_MENU.credits, testid: 'lobby-credits', route: { kind: 'credits' } },
];

// -----------------------------------------------------------------------------
// Styling — minimal, consistent with GameOverScreen.ts's dark monospace card.
// -----------------------------------------------------------------------------

// The overlay is just the fixed full-screen stage + theme defaults; the
// visible backdrop is the `LobbyBackdrop` rotation (LobbyBackdrop.ts) painted
// behind the content layer, NOT a flat fill here. The deep-space base color is
// kept only as a fallback for the instant before the backdrop's first image
// resolves (and for the no-art / reduced-motion paths).
const ROOT_OVERLAY_STYLE = [
  'position: fixed',
  'inset: 0',
  'z-index: 900',
  'pointer-events: auto',
  'background: #04070e',
  'font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  'color: #e6f0ff',
].join('; ');

// The card layer that floats above the backdrop. Holds the per-route screens
// and owns the centering the overlay used to do — kept on its own stacking
// level (z-index 1) so the absolutely-positioned backdrop (z-index 0) always
// paints behind it regardless of flow order.
const CONTENT_LAYER_STYLE = [
  'position: absolute',
  'inset: 0',
  'z-index: 1',
  'display: flex',
  'align-items: center',
  'justify-content: center',
].join('; ');

const CARD_STYLE = [
  'display: flex',
  'flex-direction: column',
  'align-items: stretch',
  'gap: 16px',
  ...cardSize(410),
  ...modalCardChrome(),
].join('; ');

const BUTTON_STYLE = [
  'min-width: 220px',
  'padding: 12px 18px',
  'font-size: 15px',
  'font-family: inherit',
  'color: #e6f0ff',
  'background: rgba(20, 28, 44, 0.9)',
  'border: 1px solid rgba(120, 160, 220, 0.45)',
  'border-radius: 6px',
  'cursor: pointer',
].join('; ');

const SITE_LINK_STYLE = [
  'align-self: center',
  'padding: 4px 8px',
  'font-size: 13px',
  'color: rgba(200, 210, 224, 0.85)',
  'text-decoration: none',
].join('; ');

// -----------------------------------------------------------------------------
// Child views: the RootMenu + sub-flow components.
// -----------------------------------------------------------------------------

// State every child needs from `LobbyRoot`: the store (to navigate / go back),
// the `resolve` hand-off (terminal screens call it), and the signaling
// controller the MP views drive. `resolve` takes an optional connected
// `WebRtcPeer` — present for the MP branches (the host bootstraps
// `[LocalHumanPeer, WebRtcPeer]`), undefined for SP.
type LobbyChildProps = {
  readonly store: LobbyStore;
  readonly resolve: (result: LobbyResult, mp?: MpHandoff) => void;
  readonly signaling: LobbySignaling;
};

function RootMenu(props: LobbyChildProps): JSX.Element {
  return html`
    <div style=${CARD_STYLE}>
      ${MenuTitle()}
      ${ROOT_MENU_ITEMS.map(
        (item) => html`
          <button
            type="button"
            data-testid=${item.testid}
            style=${BUTTON_STYLE}
            onClick=${(): void => {
              // Lobby root menu buttons fire the dedicated `ui.menuButton` (distinct
              // menu-button-click.ogg SFX). Other lobby surfaces also use it.
              // (In-game UI uses `ui.button` + button-click.ogg instead.)
              // Emitting on the bus before audio bootstrap is a harmless no-op.
              audioBus.emit('ui.menuButton', {});
              props.store.navigate(item.route);
            }}
          >
            ${item.label}
          </button>
        `,
      )}
      ${import.meta.env.BASE_URL === '/'
        ? null // The game is the whole website, as with `pnpm dev`.
        : (html`<a href="/" data-testid=${LOBBY_SITE_TESTID} style=${SITE_LINK_STYLE}>
            ${MAIN_MENU.backToSite}
          </a>` as unknown as JSX.Element)}
    </div>
  ` as unknown as JSX.Element;
}

// -----------------------------------------------------------------------------
// LobbyRoot view + mount.
// -----------------------------------------------------------------------------

export type LobbyRootProps = {
  // Hand-off seam to the host. The terminal screens call this with the resolved
  // `LobbyResult`; the host (main.ts) unmounts the lobby and starts the game.
  // `mp` carries the connected `WebRtcPeer` for the MP branches (undefined for
  // SP).
  readonly onResolve?: (result: LobbyResult, mp?: MpHandoff) => void;
  // Injectable for tests / manual smoke that want to drive the route stack
  // from the outside. Defaults to a fresh store rooted at `root`.
  readonly store?: LobbyStore;
  // Injectable signaling transport. Defaults to a stub for tests
  // (src/net); main.ts passes the real client.
  readonly signalingClient?: SignalingClient;
  // The code of a room from an invite link. The menu then opens on Join
  // Multiplayer and connects at once.
  readonly invitedTo?: string;
};

function LobbyRootView(props: LobbyRootProps): JSX.Element {
  const store = props.store ?? createLobbyStore();
  const resolve = (result: LobbyResult, mp?: MpHandoff): void => props.onResolve?.(result, mp);
  // The signaling controller is created ONCE here (the stable root that does
  // not remount) so it survives the per-route child remounts the switch below
  // causes — the host room / guest connection cannot live in a remounting
  // child (signalingController.ts header). Disposed with the lobby.
  const signaling = createLobbySignaling({
    client: props.signalingClient ?? createStubSignalingClient(),
    store,
    onResolve: resolve,
  });
  onCleanup(() => signaling.dispose());

  let invite = props.invitedTo ?? null;
  const takeInvite = (): string | null => {
    const roomId = invite;
    invite = null;
    return roomId;
  };
  if (invite !== null) store.navigate({ kind: 'mp/guest-join' });

  // Fading artwork backdrop (LobbyBackdrop.ts). Created ONCE on this persistent
  // root — not inside the per-route switch — so the rotation keeps running
  // across sub-screen navigation instead of restarting on every remount.
  // Disposed (clearing its timers) when the lobby unmounts.
  const backdrop = createLobbyBackdrop();
  onCleanup(() => backdrop.dispose());

  // Escape mirrors the on-screen "← Back" affordance — a hotkey for the same
  // pop the Back button performs. For the plain-pop screens (settings, credits + the
  // new-game / load steppers) that is a pure `store.back()` with no side
  // effects. For `mp/guest-join` (the "Join Multiplayer" screen) the Back
  // button instead disconnects any in-flight join before popping to root, so
  // Escape routes through the controller's disconnect-then-pop (`disconnectGuest`)
  // rather than a bare `store.back()` that would strand the connection. The
  // remaining MP screens (host-wait / guest-confirm) keep their explicit
  // Cancel/Back controls. Registered on the persistent root (not a remounting
  // child) and torn down with the lobby.
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || e.defaultPrevented || !store.canGoBack()) return;
    const group = routeGroup(store.route().kind);
    if (group === 'settings' || group === 'credits' || group === 'new-game' || group === 'load') {
      e.preventDefault();
      audioBus.emit('ui.menuButton', {});
      store.back();
      return;
    }
    if (group === 'mp/guest-join') {
      e.preventDefault();
      audioBus.emit('ui.menuButton', {});
      signaling.disconnectGuest();
    }
  };
  window.addEventListener('keydown', onKeyDown);
  onCleanup(() => window.removeEventListener('keydown', onKeyDown));

  const child: LobbyChildProps = { store, resolve, signaling };
  const mp: MultiplayerFlowProps = { store, signaling, takeInvite };

  return html`
    <div data-testid=${LOBBY_ROOT_TESTID} style=${ROOT_OVERLAY_STYLE}>
      ${backdrop.element}
      <div style=${CONTENT_LAYER_STYLE}>
        ${(): JSX.Element => {
          // The top-level switch, keyed off the route signal. Re-runs whenever
          // `store.route()` changes (forward `navigate` or `back`), mounting
          // exactly one child for the active route group.
          switch (routeGroup(store.route().kind)) {
            case 'root':
              return RootMenu(child);
            case 'settings':
              return SettingsScreen(child);
            case 'credits':
              return CreditsScreen(child);
            case 'new-game':
              return NewGameFlow(child);
            case 'load':
              return LoadSaveFlow(child);
            case 'mp/host-wait':
              return HostWaitView(mp);
            case 'mp/guest-join':
              return GuestJoinView(mp);
            case 'mp/guest-confirm':
              return GuestConfirmView(mp);
          }
        }}
      </div>
    </div>
  ` as unknown as JSX.Element;
}

export type MountedLobbyRoot = {
  // Tear down the Solid root. Idempotent. The host calls this once the lobby
  // has resolved, before it builds the game.
  dispose(): void;
};

export function mountLobbyRoot(root: HTMLElement, props: LobbyRootProps = {}): MountedLobbyRoot {
  const disposeFn = render(() => LobbyRootView(props), root);
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      disposeFn();
    },
  };
}
