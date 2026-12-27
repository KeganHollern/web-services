// @vitest-environment node
//
// MP lobby coverage. Like the other `src/ui/**` suites the `solid-js/html`
// *rendering* is not exercised (it resolves to the SSR stub under Vitest;
// docs/deployment.md — `src/ui/**` is coverage-exempt). What this suite pins,
// Node-side, is the logic the MP screens + flow render from:
//
//   - the pure status / phase state machines (`nextHostPeerStatus`,
//     `nextGuestPhase`) that encode what happens when the host or the guest
//     drops out;
//   - `hostPayloadFromResult` (null for a save, until it has been read);
//   - the screen copy projections (`createRoomStatusLine`, `showsRoomId`,
//     `canSubmitRoomId`, `formatJoinConfirm`);
//   - the controller wired to the stub client end-to-end: host
//     waiting→connecting→connected→bootstrap, guest-left revert, guest
//     join→confirm + navigate, and the error when the host disconnects.

import { createRoot } from 'solid-js';
import { describe, expect, test, vi } from 'vitest';

import { HOSTING } from '@content/text/connection';
import { ERAS } from '@content/text/menus';
import { SIDES } from '@content/text/sides';
import type { LoadResult } from '@persistence/index';

import {
  createStubSignalingClient,
  type GuestSession,
  type SignalingClient,
  type SignalingErrorCode,
  type StubGuestSession,
  type StubHostSession,
} from '@net/index';

import { createRoomStatusLine, showsRoomId } from '../CreateRoomScreen';
import { canSubmitRoomId } from '../JoinRoomScreen';
import { formatJoinConfirm } from '../JoinConfirmScreen';
import { createLobbyStore, type LobbyResult } from '../routes';
import {
  createLobbySignaling,
  hostPayloadFromResult,
  nextGuestPhase,
  nextHostPeerStatus,
  type GuestPhase,
  type HostPeerStatus,
} from '../signalingController';

const NEW_GAME_MP: LobbyResult = {
  kind: 'new-game',
  era: 'armistice',
  hostFactionId: 'charter',
  guestFactionId: 'marshalate',
  mode: 'mp',
};

// Run several microtask turns so a Solid effect + the stub's deferred initial
// emission both settle.
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

// A stub client that records the sessions it hands out, so a test can reach
// the `__simulate*` hooks on the session the controller created internally.
function recordingClient(): {
  client: SignalingClient;
  hosts: StubHostSession[];
  guests: StubGuestSession[];
  hostTokens: Array<string | undefined>;
  guestTokens: Array<string | undefined>;
} {
  const base = createStubSignalingClient();
  const hosts: StubHostSession[] = [];
  const guests: StubGuestSession[] = [];
  const hostTokens: Array<string | undefined> = [];
  const guestTokens: Array<string | undefined> = [];
  return {
    hosts,
    guests,
    hostTokens,
    guestTokens,
    client: {
      hostRoom(payload, turnstileToken): StubHostSession {
        const s = base.hostRoom(payload);
        hosts.push(s);
        hostTokens.push(turnstileToken);
        return s;
      },
      joinRoom(roomId, turnstileToken): StubGuestSession {
        const s = base.joinRoom(roomId);
        guests.push(s);
        guestTokens.push(turnstileToken);
        return s;
      },
    },
  };
}

// -----------------------------------------------------------------------------
// Pure host state machine.
// -----------------------------------------------------------------------------

describe('nextHostPeerStatus', () => {
  test('the happy path: verifying → waiting → connecting → connected', () => {
    let s: HostPeerStatus = 'verifying';
    s = nextHostPeerStatus(s, 'created');
    expect(s).toBe('waiting');
    s = nextHostPeerStatus(s, 'peer-joined');
    expect(s).toBe('connecting');
    s = nextHostPeerStatus(s, 'peer-ready');
    expect(s).toBe('connected');
  });

  test('guest drop reverts connecting → waiting (room stays open)', () => {
    expect(nextHostPeerStatus('connecting', 'peer-left')).toBe('waiting');
  });

  test('guest drop reverts connected → waiting before bootstrap', () => {
    expect(nextHostPeerStatus('connected', 'peer-left')).toBe('waiting');
  });

  test('error is sticky (dismissed via cancel, not further events)', () => {
    const errored = nextHostPeerStatus('connecting', 'error');
    expect(errored).toBe('error');
    expect(nextHostPeerStatus(errored, 'peer-joined')).toBe('error');
    expect(nextHostPeerStatus(errored, 'peer-left')).toBe('error');
  });
});

// -----------------------------------------------------------------------------
// Pure guest state machine.
// -----------------------------------------------------------------------------

describe('nextGuestPhase', () => {
  test('input → connecting → confirm', () => {
    let p: GuestPhase = 'input';
    p = nextGuestPhase(p, 'join-submitted');
    expect(p).toBe('connecting');
    p = nextGuestPhase(p, 'peer-joined');
    expect(p).toBe('confirm');
  });

  test('host disconnect after confirm flips to error', () => {
    expect(nextGuestPhase('confirm', 'host-disconnected')).toBe('error');
  });

  test('a host drop while still connecting also flips to error', () => {
    expect(nextGuestPhase('connecting', 'host-disconnected')).toBe('error');
  });

  test('peer-joined after an error does not un-error', () => {
    expect(nextGuestPhase('error', 'peer-joined')).toBe('error');
  });
});

// -----------------------------------------------------------------------------
// Host payload derivation.
// -----------------------------------------------------------------------------

describe('hostPayloadFromResult', () => {
  test('new-game serialises era + host + guest faction', () => {
    expect(hostPayloadFromResult(NEW_GAME_MP)).toEqual({
      era: 'armistice',
      hostFactionId: 'charter',
      guestFactionId: 'marshalate',
    });
  });

  test('a save gives null (its era is known only after it loads)', () => {
    expect(
      hostPayloadFromResult({
        kind: 'load-save',
        slot: 'slot-1',
        hostFactionId: 'marshalate',
        mode: 'mp',
      }),
    ).toBeNull();
  });
});

// -----------------------------------------------------------------------------
// Screen copy projections.
// -----------------------------------------------------------------------------

describe('CreateRoomScreen copy', () => {
  test('each status maps to its status line', () => {
    expect(createRoomStatusLine('waiting')).toBe(HOSTING.waiting);
    expect(createRoomStatusLine('connecting')).toBe(HOSTING.connecting);
    expect(createRoomStatusLine('connected')).toBe(HOSTING.connected);
  });

  test('error shows the detail, falling back to a generic string', () => {
    expect(createRoomStatusLine('error', 'Room expired.')).toBe('Room expired.');
    expect(createRoomStatusLine('error')).toBe(HOSTING.failed);
  });

  test('the room id + copy are shown only while waiting (copy hidden once joining)', () => {
    expect(showsRoomId('waiting')).toBe(true);
    expect(showsRoomId('connecting')).toBe(false);
    expect(showsRoomId('connected')).toBe(false);
    expect(showsRoomId('error')).toBe(false);
  });
});

describe('JoinRoomScreen submit guard', () => {
  test('non-empty after trim is submittable; blank / whitespace is not', () => {
    expect(canSubmitRoomId('ABC123')).toBe(true);
    expect(canSubmitRoomId('  ')).toBe(false);
    expect(canSubmitRoomId('')).toBe(false);
  });
});

describe('formatJoinConfirm', () => {
  test('resolves era + faction ids to registry labels', () => {
    expect(formatJoinConfirm('armistice', 'charter', 'marshalate')).toEqual({
      eraLabel: ERAS.armistice.label,
      hostName: SIDES.charter.title,
      guestName: SIDES.marshalate.title,
    });
  });

  test('falls back to the raw id for an unknown faction (defensive)', () => {
    const labels = formatJoinConfirm('armistice', 'charter', 'not-a-faction');
    expect(labels.guestName).toBe('not-a-faction');
  });
});

// -----------------------------------------------------------------------------
// Controller end-to-end against the stub client.
// -----------------------------------------------------------------------------

describe('createLobbySignaling — host flow', () => {
  test('host verifies (Turnstile), then parks on the room id, then guest connect drives the bootstrap', async () => {
    const { client, hosts, hostTokens } = recordingClient();
    const onResolve = vi.fn();
    let disposeRoot!: () => void;

    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/host-wait', result: NEW_GAME_MP });
      const signaling = createLobbySignaling({ client, store, onResolve });
      // The route effect auto-starts the host under `render()`; trigger it
      // explicitly here (effects do not flush in a non-rendered root).
      signaling.startHost(NEW_GAME_MP);
      return { store, signaling };
    });

    // SECURITY gate: the host parks in `verifying` and does NOT open a room
    // socket until the Turnstile token arrives.
    await settle();
    expect(ctx.signaling.hostStatus()).toBe('verifying');
    expect(hosts).toHaveLength(0);

    // The widget supplies the token (the dev dummy here) → room opens.
    ctx.signaling.provideHostToken('host-token');
    await settle();
    // `created` landed: room id shown, waiting; the token rode the CREATE call.
    expect(ctx.signaling.hostRoomId()).not.toBe('');
    expect(ctx.signaling.hostStatus()).toBe('waiting');
    expect(hosts).toHaveLength(1);
    expect(hostTokens).toEqual(['host-token']);
    // Idempotent: a second token (widget re-fire / reset) does not reopen.
    ctx.signaling.provideHostToken('host-token-2');
    expect(hosts).toHaveLength(1);

    hosts[0].__simulateGuestJoin();
    expect(ctx.signaling.hostStatus()).toBe('connecting');

    hosts[0].__simulateGuestReady();
    expect(ctx.signaling.hostStatus()).toBe('connected');
    // Bootstrap hand-off: the captured result + the MP hand-off bundle
    // (connected WebRtcPeer + this client's role/id).
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve.mock.calls[0][0]).toBe(NEW_GAME_MP);
    const handoff = onResolve.mock.calls[0][1];
    expect(handoff.role).toBe('host');
    expect(typeof handoff.peer.id).toBe('string'); // remote = the guest's id
    expect(typeof handoff.localPeerId).toBe('string'); // the host's own id (created.selfPeerId)

    disposeRoot();
  });

  test('load-save host: reads the save first, then opens the room with the SAVED era', async () => {
    // Regression for "load a save → host MP → Connection Failed": the era
    // (and from it the guest faction) lives inside the save, so the room
    // must open only after the async read — with a real payload, not the
    // null that made the client error out immediately.
    const { client, hosts } = recordingClient();
    const payloads: Array<unknown> = [];
    const recordingPayloadClient: SignalingClient = {
      hostRoom(payload, token) {
        payloads.push(payload);
        return client.hostRoom(payload, token);
      },
      joinRoom: client.joinRoom.bind(client),
    };
    let resolveLoad!: (r: LoadResult) => void;
    const loadGame = vi.fn(() => new Promise<LoadResult>((res) => (resolveLoad = res)));
    const LOAD_SAVE_MP: LobbyResult = {
      kind: 'load-save',
      slot: 'slot-1',
      hostFactionId: 'marshalate',
      mode: 'mp',
    };
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/host-wait', result: LOAD_SAVE_MP });
      const signaling = createLobbySignaling({
        client: recordingPayloadClient,
        store,
        onResolve: vi.fn(),
        loadGame,
      });
      signaling.startHost(LOAD_SAVE_MP);
      return { signaling };
    });

    // Token arrives while the save is still loading: the room must NOT
    // open yet (there is no payload to advertise).
    ctx.signaling.provideHostToken('host-token');
    await settle();
    expect(hosts).toHaveLength(0);
    expect(ctx.signaling.hostStatus()).toBe('verifying');

    // The save resolves → the payload derives from the SAVED era and the
    // host's faction pick → the room opens.
    resolveLoad({
      ok: true,
      save: {
        payload: { era: 'armistice' },
        activeBattles: [],
      } as unknown as import('@persistence/index').SavedGame,
    });
    await settle();
    expect(hosts).toHaveLength(1);
    expect(payloads[0]).toEqual({
      era: 'armistice',
      hostFactionId: 'marshalate',
      guestFactionId: 'charter',
    });
    expect(ctx.signaling.hostStatus()).toBe('waiting');
    expect(ctx.signaling.hostRoomId()).not.toBe('');

    disposeRoot();
  });

  test('load-save host: a failed save read surfaces an error instead of opening a room', async () => {
    const { client, hosts } = recordingClient();
    const loadGame = vi.fn(
      async (): Promise<LoadResult> => ({
        ok: false,
        error: { kind: 'corrupt', detail: 'nope' },
      }),
    );
    const LOAD_SAVE_MP: LobbyResult = {
      kind: 'load-save',
      slot: 'slot-1',
      hostFactionId: 'charter',
      mode: 'mp',
    };
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/host-wait', result: LOAD_SAVE_MP });
      const signaling = createLobbySignaling({ client, store, onResolve: vi.fn(), loadGame });
      signaling.startHost(LOAD_SAVE_MP);
      signaling.provideHostToken('host-token');
      return { signaling };
    });
    await settle();
    expect(hosts).toHaveLength(0);
    expect(ctx.signaling.hostStatus()).toBe('error');
    expect(ctx.signaling.hostErrorMessage()).toContain("Couldn't load the save");
    disposeRoot();
  });

  test('load-save host: cancel during the save read never opens a room', async () => {
    const { client, hosts } = recordingClient();
    let resolveLoad!: (r: LoadResult) => void;
    const loadGame = vi.fn(() => new Promise<LoadResult>((res) => (resolveLoad = res)));
    const LOAD_SAVE_MP: LobbyResult = {
      kind: 'load-save',
      slot: 'slot-1',
      hostFactionId: 'charter',
      mode: 'mp',
    };
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/host-wait', result: LOAD_SAVE_MP });
      const signaling = createLobbySignaling({ client, store, onResolve: vi.fn(), loadGame });
      signaling.startHost(LOAD_SAVE_MP);
      signaling.provideHostToken('host-token');
      return { signaling };
    });
    ctx.signaling.cancelHost();
    resolveLoad({
      ok: true,
      save: {
        payload: { era: 'armistice' },
        activeBattles: [],
      } as unknown as import('@persistence/index').SavedGame,
    });
    await settle();
    expect(hosts).toHaveLength(0);
    disposeRoot();
  });

  test('guest drop mid-wait reverts host to waiting', async () => {
    const { client, hosts } = recordingClient();
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/host-wait', result: NEW_GAME_MP });
      const signaling = createLobbySignaling({ client, store, onResolve: vi.fn() });
      signaling.startHost(NEW_GAME_MP);
      signaling.provideHostToken('host-token');
      return { signaling };
    });

    await settle();
    hosts[0].__simulateGuestJoin();
    expect(ctx.signaling.hostStatus()).toBe('connecting');
    hosts[0].__simulateGuestLeft();
    expect(ctx.signaling.hostStatus()).toBe('waiting');

    disposeRoot();
  });

  test('cancelHost from waiting tears down the room and pops to the mode pick', async () => {
    const { client } = recordingClient();
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      // host-wait pushed on top of the new-game/mode pick it came from.
      const store = createLobbyStore({
        kind: 'new-game/mode',
        eraId: 'armistice',
        hostFactionId: 'charter',
      });
      store.navigate({ kind: 'mp/host-wait', result: NEW_GAME_MP });
      const signaling = createLobbySignaling({ client, store, onResolve: vi.fn() });
      signaling.startHost(NEW_GAME_MP);
      signaling.provideHostToken('host-token');
      return { store, signaling };
    });

    await settle();
    ctx.signaling.cancelHost();
    expect(ctx.store.route().kind).toBe('new-game/mode');

    disposeRoot();
  });
});

describe('createLobbySignaling — guest flow', () => {
  test('join lands on JoinConfirm via the route, carrying the host trio', async () => {
    const { client } = recordingClient();
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/guest-join' });
      const signaling = createLobbySignaling({ client, store, onResolve: vi.fn() });
      return { store, signaling };
    });

    await ctx.signaling.joinGuest('ABC123');
    const route = ctx.store.route();
    expect(route.kind).toBe('mp/guest-confirm');
    if (route.kind === 'mp/guest-confirm') {
      expect(route.era).toBe('armistice');
      expect(route.hostFactionId).toBe('charter');
      expect(route.guestFactionId).toBe('marshalate');
    }
    expect(ctx.signaling.guestPhase()).toBe('confirm');

    disposeRoot();
  });

  test('host disconnect after confirm flips the guest to error', async () => {
    const { client, guests } = recordingClient();
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/guest-join' });
      const signaling = createLobbySignaling({ client, store, onResolve: vi.fn() });
      return { store, signaling };
    });

    await ctx.signaling.joinGuest('ABC123');
    expect(guests).toHaveLength(1);

    guests[0].__simulateHostDisconnect();
    expect(ctx.signaling.guestPhase()).toBe('error');
    expect(ctx.signaling.guestErrorMessage()).toBe('Host disconnected.');

    disposeRoot();
  });

  test('dismissing the guest error resets to LobbyRoot', async () => {
    const { client, guests } = recordingClient();
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/guest-join' });
      const signaling = createLobbySignaling({ client, store, onResolve: vi.fn() });
      return { store, signaling };
    });

    await ctx.signaling.joinGuest('ABC123');
    guests[0].__simulateHostDisconnect();
    ctx.signaling.dismissGuestError();
    expect(ctx.store.route().kind).toBe('root');
    expect(ctx.signaling.guestPhase()).toBe('input');

    disposeRoot();
  });

  test('cancel from confirm disconnects and pops to guest-join', async () => {
    const { client } = recordingClient();
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/guest-join' });
      const signaling = createLobbySignaling({ client, store, onResolve: vi.fn() });
      return { store, signaling };
    });

    await ctx.signaling.joinGuest('ABC123');
    expect(ctx.store.route().kind).toBe('mp/guest-confirm');
    ctx.signaling.disconnectGuest();
    expect(ctx.store.route().kind).toBe('mp/guest-join');
    expect(ctx.signaling.guestPhase()).toBe('input');

    disposeRoot();
  });

  test('a connect failure rejects joinGuest with the user-visible string', async () => {
    // A client whose guest session emits only `error` (room-not-found) — the
    // real Worker sends `error` instead of `peer-joined` for a bad room id, so
    // the two never both fire. Deferred to a microtask so it lands after the
    // controller has subscribed.
    const client: SignalingClient = {
      hostRoom: createStubSignalingClient().hostRoom,
      joinRoom(): GuestSession {
        const errCbs = new Set<(e: { code: SignalingErrorCode }) => void>();
        queueMicrotask(() => {
          for (const cb of Array.from(errCbs)) cb({ code: 'room-not-found' });
        });
        return {
          onPeerJoined: () => () => {},
          onPeerReady: () => () => {},
          onClosed: () => () => {},
          onError: (cb) => {
            errCbs.add(cb);
            return () => errCbs.delete(cb);
          },
          close: () => {},
        };
      },
    };
    let disposeRoot!: () => void;
    const ctx = createRoot((dispose) => {
      disposeRoot = dispose;
      const store = createLobbyStore({ kind: 'mp/guest-join' });
      const signaling = createLobbySignaling({ client, store, onResolve: vi.fn() });
      return { store, signaling };
    });

    await expect(ctx.signaling.joinGuest('NOPE00')).rejects.toThrow(
      'Room not found. Check the code and try again.',
    );
    await settle();
    // The failed join must NOT navigate to confirm (the dead session's
    // pending peer-joined is suppressed by the teardown).
    expect(ctx.store.route().kind).toBe('mp/guest-join');

    disposeRoot();
  });
});
