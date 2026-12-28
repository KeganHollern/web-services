// MultiplayerFlow — the three MP route views that bind the signaling
// controller to the MP screens (lobby.md).
//
// `LobbyRoot` mounts exactly one of these per MP route group. They are thin
// reactive wrappers: each reads the live state off the `LobbySignaling`
// controller (created once in `LobbyRootView`, so it survives the per-route
// remounts the lobby switch causes — see signalingController.ts) and the route
// frame, and renders the matching dumb screen inside a `${() => …}` so it
// re-renders when the controller's signals change. All side effects (start /
// cancel / disconnect, the host bootstrap) live in the controller; these views
// only wire screen callbacks to controller methods.
//
// Why `solid-js/html` (not JSX): see EraPicker.ts header.
//
// ⚠ ROOT-ELEMENT REQUIREMENT: `solid-js/html` (lit-dom-expressions) compiles a
// template to a render function at runtime and requires a root *element*. A
// template that is only an interpolation (`html`${…}`` with no wrapping tag)
// compiles to invalid JS (`_$el = .firstChild`) and throws `SyntaxError:
// Unexpected token '.'` in the browser. Vitest swaps `solid-js/html` for the
// SSR stub, which never runs the compiler, so this is invisible to the unit
// tests — it only surfaces in a real browser. Hence every reactive screen below
// is hosted in a layout-neutral `<div style="display: contents">` (the child
// screen owns the visible card; `display: contents` keeps it centred in the
// lobby overlay exactly as a bare child would be).

import type { JSX } from 'solid-js';
import html from 'solid-js/html';

import { CreateRoomScreen } from './CreateRoomScreen';
import { JoinConfirmScreen } from './JoinConfirmScreen';
import { JoinRoomScreen } from './JoinRoomScreen';
import type { LobbySignaling } from './signalingController';
import type { LobbyStore } from './routes';

export type MultiplayerFlowProps = {
  readonly store: LobbyStore;
  readonly signaling: LobbySignaling;
  // The code from an invite link, only for the first caller. After a failed or
  // canceled try the player comes back to an empty screen.
  readonly takeInvite: () => string | null;
};

// `mp/host-wait` — the host's `CreateRoomScreen`. The controller's route effect
// has already started the signaling room; this view just projects its reactive
// state. Re-renders on every `hostStatus` / `hostRoomId` change so the screen
// follows `waiting → connecting → connected`.
export function HostWaitView(props: MultiplayerFlowProps): JSX.Element {
  const { signaling } = props;
  return html`
    <div style="display: contents">
      ${(): JSX.Element =>
        CreateRoomScreen({
          roomId: signaling.hostRoomId(),
          peerStatus: signaling.hostStatus(),
          errorMessage: signaling.hostErrorMessage(),
          onCancel: () => signaling.cancelHost(),
        })}
    </div>
  ` as unknown as JSX.Element;
}

// `mp/guest-join` — the guest's `JoinRoomScreen`. The screen owns its own
// idle / connecting / error state; `onConnect` hands the room ID to the
// controller, whose `joinGuest` promise resolves once the host payload lands
// (navigating to `mp/guest-confirm`) or rejects with the user-visible error.
export function GuestJoinView(props: MultiplayerFlowProps): JSX.Element {
  const { signaling } = props;
  return JoinRoomScreen({
    onConnect: (roomId: string) => signaling.joinGuest(roomId),
    invitedTo: props.takeInvite(),
    // `mp/guest-join`'s only back target is root; disconnect any in-flight
    // join and pop.
    onBack: () => signaling.disconnectGuest(),
  });
}

// `mp/guest-confirm` — the guest's read-only `JoinConfirmScreen`. Reads the
// host's choices off the route frame and the disconnect error off the
// controller. Re-renders when `guestErrorMessage` flips so the error state
// appears in place.
export function GuestConfirmView(props: MultiplayerFlowProps): JSX.Element {
  const { signaling, store } = props;
  return html`
    <div style="display: contents">
      ${(): JSX.Element | null => {
        const route = store.route();
        if (route.kind !== 'mp/guest-confirm') return null;
        return JoinConfirmScreen({
          era: route.era,
          hostFactionId: route.hostFactionId,
          guestFactionId: route.guestFactionId,
          errorMessage: signaling.guestErrorMessage(),
          // Waiting-state Cancel: disconnect + back to `mp/guest-join`.
          onCancel: () => signaling.disconnectGuest(),
          // Error-state dismiss: back to the main menu.
          onDismissError: () => signaling.dismissGuestError(),
        });
      }}
    </div>
  ` as unknown as JSX.Element;
}
