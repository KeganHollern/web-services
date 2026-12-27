// The lobby's connection to the room server, before the code for it is there. The lobby gets a
// session at once and listens to it as usual; the download starts with the first room that is opened
// or joined, and the real session takes over when it is done.

import type { GuestSession, HostSession, SignalingClient } from '@net/signaling';
import type { Unsubscribe } from '@session/peer';

type Session = HostSession | GuestSession;
type FailureListener = Parameters<Session['onError']>[0];

/** `load` fetches the code. If that fails, the session reports a failed connection. */
export function createLazySignalingClient(load: () => Promise<SignalingClient>): SignalingClient {
  /** Open the real session as soon as the code is there, with everything that listened until then. */
  function open<S extends Session>(
    connect: (client: SignalingClient) => S,
  ): {
    listen(subscribe: (session: S) => Unsubscribe): Unsubscribe;
    onError(cb: FailureListener): Unsubscribe;
    close(): void;
  } {
    let session: S | null = null;
    let closed = false;
    const waiting = new Set<(session: S) => void>();
    const failureListeners = new Set<FailureListener>();

    load().then(
      (client) => {
        if (closed) return;
        session = connect(client);
        // In the same turn, so that no event of the new session is missed.
        for (const attach of waiting) attach(session);
        waiting.clear();
      },
      (err: unknown) => {
        console.warn('[net] the multiplayer code could not be loaded:', err);
        if (closed) return;
        for (const cb of [...failureListeners]) cb({ code: 'signaling-failed' });
      },
    );

    const listen = (subscribe: (session: S) => Unsubscribe): Unsubscribe => {
      if (session !== null) return subscribe(session);
      let unsubscribe: Unsubscribe | null = null;
      const attach = (opened: S): void => {
        unsubscribe = subscribe(opened);
      };
      waiting.add(attach);
      return () => {
        waiting.delete(attach);
        unsubscribe?.();
      };
    };

    return {
      listen,
      onError(cb) {
        failureListeners.add(cb);
        const unsubscribe = listen((s) => s.onError(cb));
        return () => {
          failureListeners.delete(cb);
          unsubscribe();
        };
      },
      close() {
        closed = true;
        waiting.clear();
        failureListeners.clear();
        session?.close();
      },
    };
  }

  return {
    hostRoom(payload, turnstileToken) {
      const room = open((client) => client.hostRoom(payload, turnstileToken));
      return {
        onCreated: (cb) => room.listen((s) => s.onCreated(cb)),
        onPeerJoined: (cb) => room.listen((s) => s.onPeerJoined(cb)),
        onPeerReady: (cb) => room.listen((s) => s.onPeerReady(cb)),
        onPeerLeft: (cb) => room.listen((s) => s.onPeerLeft(cb)),
        onError: room.onError,
        close: room.close,
      };
    },
    joinRoom(roomId, turnstileToken) {
      const room = open((client) => client.joinRoom(roomId, turnstileToken));
      return {
        onPeerJoined: (cb) => room.listen((s) => s.onPeerJoined(cb)),
        onPeerReady: (cb) => room.listen((s) => s.onPeerReady(cb)),
        onClosed: (cb) => room.listen((s) => s.onClosed(cb)),
        onError: room.onError,
        close: room.close,
      };
    },
  };
}
