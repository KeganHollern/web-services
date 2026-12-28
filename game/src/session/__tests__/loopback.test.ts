import { describe, expect, test } from 'vitest';
import { createLoopbackPair, createSelfLoopPeer } from '../loopback';
import type { CloseReason } from '../peer';

// `await Promise.resolve()` drains exactly one microtask round. Several tests
// chain hops (a.send → microtask 1 → b.onMessage → b.send → microtask 2 →
// a.onMessage), so the helper makes the count explicit at the call site.
const flushMicrotasks = (): Promise<void> => Promise.resolve();

describe('createLoopbackPair', () => {
  test('round-trips bytes from one end to the other', async () => {
    const [a, b] = createLoopbackPair('a', 'b');
    const received: Uint8Array[] = [];
    b.onMessage((bytes) => received.push(bytes));

    const payload = new Uint8Array([1, 2, 3]);
    a.send(payload);

    expect(received).toHaveLength(0); // microtask hop, not synchronous
    await flushMicrotasks();
    expect(received).toHaveLength(1);
    expect(Array.from(received[0]!)).toEqual([1, 2, 3]);
  });

  test('round-trips bytes in both directions independently', async () => {
    const [a, b] = createLoopbackPair('a', 'b');
    const aReceived: number[] = [];
    const bReceived: number[] = [];
    a.onMessage((bytes) => aReceived.push(bytes[0]!));
    b.onMessage((bytes) => bReceived.push(bytes[0]!));

    a.send(new Uint8Array([1]));
    b.send(new Uint8Array([2]));
    await flushMicrotasks();

    expect(bReceived).toEqual([1]);
    expect(aReceived).toEqual([2]);
  });

  test('exposes ids in both directions', () => {
    const [a, b] = createLoopbackPair('peer-A', 'peer-B');
    expect(a.id).toBe('peer-A');
    expect(b.id).toBe('peer-B');
  });

  test('microtask hop: a.send inside a.onMessage does NOT synchronously re-enter', async () => {
    // sessions.md — the microtask boundary prevents observing one's own
    // command synchronously inside the same call stack as the originating
    // send. Here we set up a ping-pong where `a`'s handler immediately sends
    // back via `b`, which would deliver to `a` again. The verification: that
    // second delivery to `a` is NOT visible inside the first handler's call
    // stack — it waits for the next microtask.
    const [a, b] = createLoopbackPair('a', 'b');
    const aHandlerCallsAtEachStep: number[] = [];
    let aCalls = 0;
    a.onMessage(() => {
      aCalls++;
      if (aCalls === 1) {
        // From inside a's handler, route a message back via b → a.
        b.send(new Uint8Array([99]));
        // If b.send synchronously delivered to a, aCalls would already be 2.
        aHandlerCallsAtEachStep.push(aCalls);
      }
    });

    b.send(new Uint8Array([1])); // schedules a.onMessage(1) on microtask
    expect(aCalls).toBe(0); // pre-microtask: nothing fired yet

    await flushMicrotasks(); // drain microtask 1: a.onMessage(1) runs
    expect(aCalls).toBe(1);
    expect(aHandlerCallsAtEachStep).toEqual([1]); // re-entry did not happen

    await flushMicrotasks(); // drain microtask 2: a.onMessage(99) runs
    expect(aCalls).toBe(2);
  });

  test('multiple onMessage subscribers all receive each delivery', async () => {
    const [a, b] = createLoopbackPair('a', 'b');
    const seenBy1: number[] = [];
    const seenBy2: number[] = [];
    b.onMessage((bytes) => seenBy1.push(bytes[0]!));
    b.onMessage((bytes) => seenBy2.push(bytes[0]!));

    a.send(new Uint8Array([7]));
    await flushMicrotasks();

    expect(seenBy1).toEqual([7]);
    expect(seenBy2).toEqual([7]);
  });

  test('onMessage unsubscribe stops further deliveries', async () => {
    const [a, b] = createLoopbackPair('a', 'b');
    const received: number[] = [];
    const unsub = b.onMessage((bytes) => received.push(bytes[0]!));

    a.send(new Uint8Array([1]));
    await flushMicrotasks();
    expect(received).toEqual([1]);

    unsub();
    a.send(new Uint8Array([2]));
    await flushMicrotasks();
    expect(received).toEqual([1]);
  });

  test('close() on one end fires onClose on both, with local/remote tags', async () => {
    const [a, b] = createLoopbackPair('a', 'b');
    const aReason: CloseReason[] = [];
    const bReason: CloseReason[] = [];
    a.onClose((r) => aReason.push(r));
    b.onClose((r) => bReason.push(r));

    a.close();
    expect(aReason).toEqual([{ kind: 'local' }]);
    expect(bReason).toEqual([{ kind: 'remote' }]);
  });

  test('close() is idempotent — second call does not refire close listeners', () => {
    const [a, b] = createLoopbackPair('a', 'b');
    const aReason: CloseReason[] = [];
    const bReason: CloseReason[] = [];
    a.onClose((r) => aReason.push(r));
    b.onClose((r) => bReason.push(r));

    a.close();
    a.close();
    a.close();

    expect(aReason).toHaveLength(1);
    expect(bReason).toHaveLength(1);
  });

  test('after close, send() drops without delivering', async () => {
    const [a, b] = createLoopbackPair('a', 'b');
    const received: Uint8Array[] = [];
    b.onMessage((bytes) => received.push(bytes));

    a.close();
    a.send(new Uint8Array([1]));
    await flushMicrotasks();
    expect(received).toHaveLength(0);
  });

  test('send queued before close still drops if close races during the microtask', async () => {
    // Send schedules delivery for the next microtask. If close happens
    // between schedule and fire (e.g. close() called synchronously after
    // send()), the delivery should not arrive — the receiver is gone.
    const [a, b] = createLoopbackPair('a', 'b');
    const received: Uint8Array[] = [];
    b.onMessage((bytes) => received.push(bytes));

    a.send(new Uint8Array([42]));
    a.close();
    await flushMicrotasks();
    expect(received).toHaveLength(0);
  });

  test('onClose subscribed AFTER close still fires once with the stored reason', async () => {
    const [a, b] = createLoopbackPair('a', 'b');
    a.close();

    const lateA: CloseReason[] = [];
    const lateB: CloseReason[] = [];
    a.onClose((r) => lateA.push(r));
    b.onClose((r) => lateB.push(r));

    // Late subscribers fire on the next microtask, not synchronously, to
    // match the never-synchronous-from-inside-send invariant.
    expect(lateA).toEqual([]);
    expect(lateB).toEqual([]);
    await flushMicrotasks();
    expect(lateA).toEqual([{ kind: 'local' }]);
    expect(lateB).toEqual([{ kind: 'remote' }]);
  });

  test('onMessage unsubscribe inside a handler does not skip sibling subscribers (pair)', async () => {
    const [a, b] = createLoopbackPair('a', 'b');
    const seenBy1: number[] = [];
    const seenBy2: number[] = [];
    const unsub1 = b.onMessage((bytes) => {
      seenBy1.push(bytes[0]!);
      unsub1(); // unsubscribe self mid-iteration
    });
    b.onMessage((bytes) => seenBy2.push(bytes[0]!));

    a.send(new Uint8Array([1]));
    await flushMicrotasks();
    expect(seenBy1).toEqual([1]);
    expect(seenBy2).toEqual([1]); // sibling not skipped
  });
});

describe('createSelfLoopPeer', () => {
  test('send routes to its own onMessage on the next microtask', async () => {
    // LocalHumanPeer is a self-loop (sessions.md): Session.broadcast
    // calls peer.send to fan packets out, and the local-side Scheduler
    // subscribes to peer.onMessage to receive. For the local human, both
    // ends must be the SAME peer instance — there is no remote partner.
    const peer = createSelfLoopPeer('local');
    const received: number[] = [];
    peer.onMessage((bytes) => received.push(bytes[0]!));

    peer.send(new Uint8Array([42]));

    expect(received).toEqual([]); // microtask hop, never synchronous
    await flushMicrotasks();
    expect(received).toEqual([42]);
  });

  test('id is stable and matches construction', () => {
    const peer = createSelfLoopPeer('local-human');
    expect(peer.id).toBe('local-human');
  });

  test('multiple subscribers all receive the same delivery', async () => {
    const peer = createSelfLoopPeer('p');
    const a: number[] = [];
    const b: number[] = [];
    peer.onMessage((bytes) => a.push(bytes[0]!));
    peer.onMessage((bytes) => b.push(bytes[0]!));
    peer.send(new Uint8Array([7]));
    await flushMicrotasks();
    expect(a).toEqual([7]);
    expect(b).toEqual([7]);
  });

  test('onMessage unsubscribe stops further deliveries', async () => {
    const peer = createSelfLoopPeer('p');
    const seen: number[] = [];
    const unsub = peer.onMessage((bytes) => seen.push(bytes[0]!));

    peer.send(new Uint8Array([1]));
    await flushMicrotasks();
    expect(seen).toEqual([1]);

    unsub();
    peer.send(new Uint8Array([2]));
    await flushMicrotasks();
    expect(seen).toEqual([1]);
  });

  test('close() fires onClose with kind=local; second close is a no-op', () => {
    const peer = createSelfLoopPeer('p');
    const reasons: CloseReason[] = [];
    peer.onClose((r) => reasons.push(r));

    peer.close();
    peer.close();
    peer.close();
    expect(reasons).toEqual([{ kind: 'local' }]);
  });

  test('after close, send() drops without delivering', async () => {
    const peer = createSelfLoopPeer('p');
    const seen: Uint8Array[] = [];
    peer.onMessage((bytes) => seen.push(bytes));
    peer.close();
    peer.send(new Uint8Array([1]));
    await flushMicrotasks();
    expect(seen).toHaveLength(0);
  });

  test('send queued before close still drops if close races during the microtask', async () => {
    const peer = createSelfLoopPeer('p');
    const seen: Uint8Array[] = [];
    peer.onMessage((bytes) => seen.push(bytes));

    peer.send(new Uint8Array([42]));
    peer.close();
    await flushMicrotasks();
    expect(seen).toHaveLength(0);
  });

  test('onClose subscribed AFTER close fires once on next microtask with stored reason', async () => {
    const peer = createSelfLoopPeer('p');
    peer.close();

    const late: CloseReason[] = [];
    peer.onClose((r) => late.push(r));
    expect(late).toEqual([]); // never synchronous
    await flushMicrotasks();
    expect(late).toEqual([{ kind: 'local' }]);
  });

  test('onMessage unsubscribe inside a handler does not skip sibling subscribers (self-loop)', async () => {
    const peer = createSelfLoopPeer('p');
    const a: number[] = [];
    const b: number[] = [];
    const unsub1 = peer.onMessage((bytes) => {
      a.push(bytes[0]!);
      unsub1();
    });
    peer.onMessage((bytes) => b.push(bytes[0]!));
    peer.send(new Uint8Array([1]));
    await flushMicrotasks();
    expect(a).toEqual([1]);
    expect(b).toEqual([1]);
  });
});
