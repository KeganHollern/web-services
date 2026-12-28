// Signaling controller — the reactive orchestrator that wires a
// `SignalingClient` (src/net) to the three MP screens and drives the host /
// guest bootstrap (lobby.md, signaling.md).
//
// Two layers, so the state-machine logic stays Node-testable while the
// reactive shell does not (docs/deployment.md: `src/ui/**` rendering / wiring is
// coverage-exempt, verified by manual smoke):
//
//   1. PURE TRANSITIONS — `nextHostPeerStatus` / `nextGuestPhase`. The whole
//      edge-case behaviour (guest-left reverts host to `waiting`; host-drop
//      flips the guest to `error`) reduces to these two functions, unit-tested
//      in __tests__/multiplayer.test.ts.
//   2. REACTIVE CONTROLLER — `createLobbySignaling`. Owns the at-most-one live
//      host/guest session + Solid signals the screens read, subscribes to the
//      client's lifecycle events, and applies the pure transitions. It is
//      created ONCE in `LobbyRootView` (so it survives the per-route child
//      remounts the lobby switch causes) and disposed on lobby teardown.
//
// Construction-site rule: the controller never builds a `Session`. On the
// host's `peer-ready` it calls `onResolve(result, peer)` — the same hand-off
// SP uses, with the connected `WebRtcPeer` carried as the second arg — and the
// game builds the `[LocalHumanPeer, WebRtcPeer]` peer set and bootstraps.
//
// Why `solid-js` (signals) here and not in src/net: the client seam is a pure
// transport (Node-testable); the *reactive projection* of its events is UI
// state, so it lives in the Solid layer.

import { createEffect, createSignal, type Accessor } from 'solid-js';

import type { PeerId } from '@session/peer';
import type { MpHandoff } from '@lobby/types';
import { computeGuestFaction } from '@lobby/guestFaction';
import {
  SIGNALING_ERROR_STRINGS,
  type GuestSession,
  type HostBootstrapPayload,
  type HostSession,
  type SignalingClient,
} from '@net/index';
import {
  loadGame as defaultLoadGame,
  LOAD_ERROR_STRINGS,
  type LoadResult,
} from '@persistence/index';

import type { LobbyResult, LobbyStore } from './routes';

// -----------------------------------------------------------------------------
// Pure state machines — Node-testable.
// -----------------------------------------------------------------------------

// Host `CreateRoomScreen.peerStatus` (lobby.md). `opening` lasts until the relay
// has made the room: the code for online play is loaded, a save is read.
export type HostPeerStatus = 'opening' | 'waiting' | 'connecting' | 'connected' | 'error';

export type HostSignalEvent =
  | 'created' // room allocated → waiting
  | 'peer-joined' // guest connected → connecting
  | 'peer-ready' // RTCDataChannel open → connected (then bootstrap)
  | 'peer-left' // guest dropped → revert to waiting
  | 'error';

/**
 * Host peer-status transition. Once `error`, the status is sticky (a terminal
 * failure is dismissed via cancel, not by further events). A guest dropping
 * (`peer-left`) from `connecting` OR `connected` reverts to `waiting` so the
 * room stays open for a new guest.
 */
export function nextHostPeerStatus(cur: HostPeerStatus, ev: HostSignalEvent): HostPeerStatus {
  if (cur === 'error') return 'error';
  switch (ev) {
    case 'created':
      return 'waiting';
    case 'peer-joined':
      return 'connecting';
    case 'peer-ready':
      return 'connected';
    case 'peer-left':
      return 'waiting';
    case 'error':
      return 'error';
  }
}

// Guest flow phase. `input` / `connecting` / `error` live on `JoinRoomScreen`
// (its own internal state); `confirm` / `error` live on `JoinConfirmScreen`.
// The controller tracks the post-join phase (`confirm` → `error`) for the
// confirm screen; the join screen's pre-confirm `connecting`/`error` is owned
// by that component (driven by the `joinGuest` promise).
export type GuestPhase = 'input' | 'connecting' | 'confirm' | 'error';

export type GuestSignalEvent =
  | 'join-submitted' // user hit Connect → connecting
  | 'peer-joined' // host payload arrived → confirm
  | 'host-disconnected' // host dropped before bootstrap → error
  | 'error';

/**
 * Guest phase transition. A host disconnect at any live phase flips to
 * `error`; `error` is sticky until the guest dismisses (→ `LobbyRoot`) or
 * retries a fresh join.
 */
export function nextGuestPhase(cur: GuestPhase, ev: GuestSignalEvent): GuestPhase {
  switch (ev) {
    case 'join-submitted':
      return 'connecting';
    case 'peer-joined':
      return cur === 'error' ? 'error' : 'confirm';
    case 'host-disconnected':
      return 'error';
    case 'error':
      return 'error';
  }
}

/**
 * The host-authoritative payload to advertise on `create` (signaling.md).
 * Derivable synchronously only for `new-game` (era + faction pair are on the
 * `LobbyResult`). For `load-save` the era — and therefore the guest faction —
 * is known only after the save loads: this returns `null` and the controller
 * resolves the payload asynchronously (`startHost` reads the save BEFORE the
 * room opens).
 */
export function hostPayloadFromResult(result: LobbyResult): HostBootstrapPayload | null {
  if (result.kind === 'new-game') {
    return {
      era: result.era,
      hostFactionId: result.hostFactionId,
      guestFactionId: result.guestFactionId,
    };
  }
  return null;
}

// -----------------------------------------------------------------------------
// Reactive controller.
// -----------------------------------------------------------------------------

export type LobbySignalingDeps = {
  readonly client: SignalingClient;
  readonly store: LobbyStore;
  // The lobby → host hand-off. `mp` is the connected-peer + identity bundle
  // for the MP branches (host and guest); undefined for SP.
  readonly onResolve: (result: LobbyResult, mp?: MpHandoff) => void;
  // Injectable for tests; defaults to `persistence.loadGame`. Used by the
  // load-save MP host path, which must read the save (its era determines
  // the faction pair the `create` message advertises) BEFORE the room
  // opens.
  readonly loadGame?: (slot: string) => Promise<LoadResult>;
};

export type LobbySignaling = {
  // Host reactive state (CreateRoomScreen).
  readonly hostRoomId: Accessor<string>;
  readonly hostStatus: Accessor<HostPeerStatus>;
  readonly hostErrorMessage: Accessor<string | null>;
  // Guest reactive state (JoinConfirmScreen — the post-join phase).
  readonly guestPhase: Accessor<GuestPhase>;
  readonly guestErrorMessage: Accessor<string | null>;
  // Guest action: join a room. Resolves once the host payload lands (the guest
  // has navigated to `JoinConfirmScreen`); rejects with the user-visible
  // string if the connect fails before confirm (so `JoinRoomScreen` shows it).
  joinGuest(roomId: string): Promise<void>;
  // Cancel from `JoinConfirmScreen` (waiting): disconnect + back to guest-join.
  // Also the `JoinRoomScreen` back affordance (back to root). Both are a
  // disconnect-then-pop.
  disconnectGuest(): void;
  // Dismiss the guest error: disconnect + reset to `LobbyRoot`.
  dismissGuestError(): void;
  // Open a room for the captured result (idempotent). Driven
  // by the route effect on entering `mp/host-wait` when the lobby is rendered;
  // exposed for explicit / headless triggering.
  startHost(result: LobbyResult): void;
  // Cancel from `CreateRoomScreen`: tear down room + pop.
  cancelHost(): void;
  // Tear down everything (lobby unmount).
  dispose(): void;
};

export function createLobbySignaling(deps: LobbySignalingDeps): LobbySignaling {
  const { client, store } = deps;

  const [hostRoomId, setHostRoomId] = createSignal('');
  const [hostStatus, setHostStatus] = createSignal<HostPeerStatus>('opening');
  const [hostErrorMessage, setHostErrorMessage] = createSignal<string | null>(null);

  const [guestPhase, setGuestPhase] = createSignal<GuestPhase>('input');
  const [guestPayload, setGuestPayload] = createSignal<HostBootstrapPayload | null>(null);
  const [guestErrorMessage, setGuestErrorMessage] = createSignal<string | null>(null);

  // The single live session per side + their subscription teardowns.
  let hostSession: HostSession | null = null;
  let hostUnsubs: Array<() => void> = [];
  let hostResult: LobbyResult | null = null;
  // The host's OWN relay-assigned id, learned from `created` (signaling.md).
  // Threaded into the MP hand-off so the host builds its self-loop peer with
  // the id the guest calls it by.
  let hostSelfPeerId: PeerId | null = null;
  let guestSession: GuestSession | null = null;
  let guestUnsubs: Array<() => void> = [];

  const teardownHost = (): void => {
    for (const u of hostUnsubs) u();
    hostUnsubs = [];
    hostSession?.close();
    hostSession = null;
    hostResult = null;
    hostSelfPeerId = null;
  };

  const teardownGuest = (): void => {
    for (const u of guestUnsubs) u();
    guestUnsubs = [];
    guestSession?.close();
    guestSession = null;
  };

  // --- Host -----------------------------------------------------------------

  const startHost = (result: LobbyResult): void => {
    // Idempotent: the route effect re-fires on every change while parked at
    // `mp/host-wait`, so a second call while opening or with a live session
    // is a no-op.
    if (hostSession !== null || hostResult !== null) return;
    hostResult = result;
    setHostRoomId('');
    setHostStatus('opening');
    setHostErrorMessage(null);

    // Resolve the host-authoritative payload. Synchronous for new-game; for
    // load-save the era — and from it the guest faction — lives INSIDE the
    // save, so it must be read before the `create` message can be built.
    const sync = hostPayloadFromResult(result);
    if (sync !== null) {
      openHostRoom(sync);
      return;
    }
    if (result.kind !== 'load-save') return; // unreachable; typed exhaustively
    const load = deps.loadGame ?? defaultLoadGame;
    void load(result.slot).then(
      (res) => {
        if (hostResult !== result || hostSession !== null) return; // cancelled / superseded
        if (!res.ok) {
          setHostStatus('error');
          setHostErrorMessage(LOAD_ERROR_STRINGS[res.error.kind]);
          return;
        }
        let payload: HostBootstrapPayload;
        try {
          const era = res.save.payload.era;
          payload = {
            era,
            hostFactionId: result.hostFactionId,
            guestFactionId: computeGuestFaction(era, result.hostFactionId),
          };
        } catch (e) {
          // A save from an era this build no longer ships (or a faction pick
          // outside its roster) cannot host a session.
          setHostStatus('error');
          setHostErrorMessage(`This save can't be hosted: ${String(e)}`);
          return;
        }
        openHostRoom(payload);
      },
      (e: unknown) => {
        if (hostResult !== result || hostSession !== null) return;
        setHostStatus('error');
        setHostErrorMessage(`Couldn't load the save: ${String(e)}`);
      },
    );
  };

  const openHostRoom = (payload: HostBootstrapPayload): void => {
    const session = client.hostRoom(payload);
    hostSession = session;
    hostUnsubs = [
      session.onCreated(({ roomId, selfPeerId }) => {
        hostSelfPeerId = selfPeerId;
        setHostRoomId(roomId);
        setHostStatus((s) => nextHostPeerStatus(s, 'created'));
      }),
      session.onPeerJoined(() => {
        setHostStatus((s) => nextHostPeerStatus(s, 'peer-joined'));
      }),
      session.onPeerReady(({ peer }) => {
        setHostStatus((s) => nextHostPeerStatus(s, 'peer-ready'));
        // The host serialised its era + faction pair to the guest on `create`; now
        // both data channels are open. Hand the connected WebRtcPeer + the host's
        // own id up for the `[LocalHumanPeer, WebRtcPeer]` bootstrap — the lobby
        // unmounts.
        if (hostResult !== null && hostSelfPeerId !== null) {
          deps.onResolve(hostResult, {
            peer,
            localPeerId: hostSelfPeerId,
            role: 'host',
          });
        }
      }),
      session.onPeerLeft(() => {
        // Guest dropped mid-wait — revert to waiting, room stays open.
        setHostStatus((s) => nextHostPeerStatus(s, 'peer-left'));
      }),
      session.onError(({ code }) => {
        setHostStatus((s) => nextHostPeerStatus(s, 'error'));
        setHostErrorMessage(SIGNALING_ERROR_STRINGS[code]);
      }),
    ];
  };

  const cancelHost = (): void => {
    // Tear down the room + in-progress WebRtcPeer. Destination depends on the
    // status: after an error, back to the main menu; a normal cancel pops to
    // the mode pick.
    const wasError = hostStatus() === 'error';
    teardownHost();
    setHostStatus('opening');
    setHostErrorMessage(null);
    setHostRoomId('');
    if (wasError) store.reset();
    else store.back();
  };

  // Auto-start the host session on entering `mp/host-wait`. The route carries
  // the captured `LobbyResult`; `startHost` is idempotent so the effect
  // re-firing is harmless.
  createEffect(() => {
    const route = store.route();
    if (route.kind === 'mp/host-wait') startHost(route.result);
  });

  // --- Guest ----------------------------------------------------------------

  const resetGuestState = (): void => {
    setGuestPhase('input');
    setGuestPayload(null);
    setGuestErrorMessage(null);
  };

  const joinGuest = (roomId: string): Promise<void> => {
    teardownGuest();
    resetGuestState();
    setGuestPhase((p) => nextGuestPhase(p, 'join-submitted'));

    return new Promise<void>((resolve, reject) => {
      const session = client.joinRoom(roomId);
      guestSession = session;
      let settled = false; // before-confirm errors reject; after-confirm set the error state
      // The guest's OWN relay-assigned id, learned from `peer-joined`
      // (PeerJoinedGuestMessage.selfPeerId). Threaded into the MP hand-off so
      // the guest builds its self-loop peer with the id the host calls it by —
      // both clients then hold the identical `{hostPeerId, guestPeerId}` pair.
      let guestSelfPeerId: PeerId | null = null;

      guestUnsubs = [
        session.onPeerJoined(({ payload, selfPeerId }) => {
          guestSelfPeerId = selfPeerId;
          setGuestPayload(payload);
          setGuestPhase((p) => nextGuestPhase(p, 'peer-joined'));
          // Render JoinConfirmScreen via the route (`mp/guest-confirm`
          // carries the host's choices).
          store.navigate({
            kind: 'mp/guest-confirm',
            era: payload.era,
            hostFactionId: payload.hostFactionId,
            guestFactionId: payload.guestFactionId,
          });
          if (!settled) {
            settled = true;
            resolve();
          }
        }),
        session.onPeerReady(({ peer }) => {
          // Host started → guest's WebRtcPeer ready. Bootstrap the guest
          // perspective: the result carries the host-authoritative era +
          // faction pair; the MP hand-off carries the connected peer (id =
          // host's id), the guest's OWN id, and role.
          const p = guestPayload();
          if (p !== null && guestSelfPeerId !== null) {
            deps.onResolve(
              {
                kind: 'new-game',
                era: p.era,
                hostFactionId: p.hostFactionId,
                guestFactionId: p.guestFactionId,
                mode: 'mp',
              },
              { peer, localPeerId: guestSelfPeerId, role: 'guest' },
            );
          }
        }),
        session.onClosed(({ reason }) => {
          const msg = SIGNALING_ERROR_STRINGS[reason];
          if (!settled) {
            // Host vanished before the payload landed — fail the join attempt;
            // JoinRoomScreen shows the message and re-enables the input. Tear
            // the dead session down (the real relay sends `peer-left` instead
            // of `peer-joined`, so the two are mutually exclusive — closing
            // also suppresses any racing inbound event).
            settled = true;
            teardownGuest();
            reject(new Error(msg));
            return;
          }
          // Host vanished after confirm — flip the confirm screen to
          // its error state.
          setGuestPhase((ph) => nextGuestPhase(ph, 'host-disconnected'));
          setGuestErrorMessage(msg);
        }),
        session.onError(({ code }) => {
          const msg = SIGNALING_ERROR_STRINGS[code];
          if (!settled) {
            settled = true;
            teardownGuest();
            reject(new Error(msg));
            return;
          }
          setGuestPhase((ph) => nextGuestPhase(ph, 'error'));
          setGuestErrorMessage(msg);
        }),
      ];
    });
  };

  const disconnectGuest = (): void => {
    // Cancel from confirm (→ guest-join) or back from guest-join (→ root):
    // both are a disconnect-then-pop.
    teardownGuest();
    resetGuestState();
    store.back();
  };

  const dismissGuestError = (): void => {
    // No Session exists, so just go back to the main menu.
    teardownGuest();
    resetGuestState();
    store.reset();
  };

  const dispose = (): void => {
    teardownHost();
    teardownGuest();
  };

  return {
    hostRoomId,
    hostStatus,
    hostErrorMessage,
    guestPhase,
    guestErrorMessage,
    joinGuest,
    disconnectGuest,
    dismissGuestError,
    startHost,
    cancelHost,
    dispose,
  };
}
