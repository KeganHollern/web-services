import { describe, expect, test } from 'vitest';
import { createLoopbackPair } from '../loopback';
import { encodePacket } from '../encoding';
import {
  createScheduler,
  type RoutedCommands,
  type RoutedGalaxyCommand,
  type SimAdapter,
} from '../scheduler';
import type { Command } from '../types';
import type { Peer } from '../peer';

// `await Promise.resolve()` drains exactly one microtask round. Loopback
// delivery is one hop (a.send → microtask → b.onMessage), so a single flush
// per send batch lands every packet in the Scheduler's buffer.
const flushMicrotasks = (): Promise<void> => Promise.resolve();

type RecordedTick = {
  readonly tick: number;
  readonly galaxy: readonly RoutedGalaxyCommand[];
  readonly battle: ReadonlyMap<string, readonly Command[]>;
};

// Minimal SimAdapter: snapshots each `onTick` into an array so tests can
// inspect tick-by-tick what the gate emitted. Snapshots copy the arrays so a
// test that mutates the result later does not poison the recorded view.
function recordingSim(): { adapter: SimAdapter; ticks: RecordedTick[] } {
  const ticks: RecordedTick[] = [];
  const adapter: SimAdapter = {
    onTick(tick: number, routed: RoutedCommands): void {
      ticks.push({
        tick,
        galaxy: routed.galaxy.slice(),
        battle: new Map([...routed.battle.entries()].map(([k, v]) => [k, v.slice()])),
      });
    },
  };
  return { adapter, ticks };
}

function mkGalaxyCmd(type: string): Command {
  return {
    scope: { kind: 'galaxy' },
    type,
    payload: {},
    issuedAtTick: 0,
    targetTick: 0,
  };
}

function mkBattleCmd(encounterId: string, type: string): Command {
  return {
    scope: { kind: 'battle', encounterId },
    type,
    payload: {},
    issuedAtTick: 0,
    targetTick: 0,
  };
}

// Wires N loopback peer pairs into a single Scheduler. The Scheduler holds
// one end of each pair; the test holds the matching "remote" end and uses
// it to send packets, mimicking what a `WebRtcPeer` does.
function setupScheduler(peerIds: readonly string[]): {
  scheduler: ReturnType<typeof createScheduler>;
  remotes: Record<string, Peer>;
  ticks: RecordedTick[];
} {
  const innerPeers: Peer[] = [];
  const remotes: Record<string, Peer> = {};
  for (const id of peerIds) {
    const [inner, remote] = createLoopbackPair(id, `${id}-remote`);
    innerPeers.push(inner);
    remotes[id] = remote;
  }
  const { adapter, ticks } = recordingSim();
  const scheduler = createScheduler({ peers: innerPeers, sim: adapter });
  return { scheduler, remotes, ticks };
}

describe('Scheduler', () => {
  test('1-peer Session ticks forward when packets arrive', async () => {
    const { scheduler, remotes, ticks } = setupScheduler(['A']);

    expect(scheduler.getNextTick()).toBe(0);
    expect(scheduler.tryAdvance()).toBe(false); // gate closed: no packet yet

    remotes.A!.send(encodePacket({ tick: 0, commands: [] }));
    await flushMicrotasks();

    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(1);
    expect(ticks[0]!.tick).toBe(0);
    expect(ticks[0]!.galaxy).toEqual([]);
    expect(scheduler.getNextTick()).toBe(1);

    // Without a tick-1 packet, the gate stays closed.
    expect(scheduler.tryAdvance()).toBe(false);

    remotes.A!.send(encodePacket({ tick: 1, commands: [] }));
    await flushMicrotasks();
    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(2);
    expect(ticks[1]!.tick).toBe(1);
  });

  test('2-peer gate stays closed when only one peer has acked the tick', async () => {
    const { scheduler, remotes, ticks } = setupScheduler(['A', 'B']);

    remotes.A!.send(encodePacket({ tick: 0, commands: [] }));
    await flushMicrotasks();

    // The gate opens for tick T only with a packet from every peer;
    // otherwise the sim does not advance.
    expect(scheduler.tryAdvance()).toBe(false);
    expect(ticks).toEqual([]);
    expect(scheduler.getNextTick()).toBe(0); // unchanged
  });

  test('2-peer gate opens once both peers have acked the tick', async () => {
    const { scheduler, remotes, ticks } = setupScheduler(['A', 'B']);

    remotes.A!.send(encodePacket({ tick: 0, commands: [] }));
    remotes.B!.send(encodePacket({ tick: 0, commands: [] }));
    await flushMicrotasks();

    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(1);
    expect(ticks[0]!.tick).toBe(0);
  });

  test('empty-packet ack: tick advances even when no peer issued any commands', async () => {
    // sessions.md — an empty packet IS the explicit "no input this tick"
    // gate ack. `commands === []` must not stall the gate.
    const { scheduler, remotes, ticks } = setupScheduler(['A', 'B']);
    remotes.A!.send(encodePacket({ tick: 0, commands: [] }));
    remotes.B!.send(encodePacket({ tick: 0, commands: [] }));
    await flushMicrotasks();

    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks[0]!.galaxy).toEqual([]);
    expect(ticks[0]!.battle.size).toBe(0);
  });

  test('flatten order: (peerId asc, cmd-idx asc) across two peers', async () => {
    // The order is (peerId asc, command index within the packet asc).
    // Verifies it is determined by peerId, NOT by packet arrival order:
    // B's packet arrives first below, but its commands still come AFTER
    // A's in the flattened list.
    const { scheduler, remotes, ticks } = setupScheduler(['A', 'B']);

    const aPacket = encodePacket({
      tick: 0,
      commands: [mkGalaxyCmd('A0'), mkGalaxyCmd('A1')],
    });
    const bPacket = encodePacket({
      tick: 0,
      commands: [mkGalaxyCmd('B0')],
    });

    remotes.B!.send(bPacket);
    remotes.A!.send(aPacket);
    await flushMicrotasks();

    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks[0]!.galaxy.map((c) => c.command.type)).toEqual(['A0', 'A1', 'B0']);
  });

  test('flatten order is independent of peer-construction order', async () => {
    // Hands `peers` to the Scheduler with B before A. The flatten order
    // must still be A-then-B because the Scheduler sorts internally.
    const [aInner, aRemote] = createLoopbackPair('A', 'A-remote');
    const [bInner, bRemote] = createLoopbackPair('B', 'B-remote');
    const { adapter, ticks } = recordingSim();
    const scheduler = createScheduler({
      peers: [bInner, aInner], // construction order: B first
      sim: adapter,
    });

    aRemote.send(encodePacket({ tick: 0, commands: [mkGalaxyCmd('A0')] }));
    bRemote.send(encodePacket({ tick: 0, commands: [mkGalaxyCmd('B0')] }));
    await flushMicrotasks();
    expect(scheduler.tryAdvance()).toBe(true);

    expect(ticks[0]!.galaxy.map((c) => c.command.type)).toEqual(['A0', 'B0']);
  });

  test('battle commands route by encounterId; flatten order preserved per encounter', async () => {
    const { scheduler, remotes, ticks } = setupScheduler(['A', 'B']);

    const aCmds: Command[] = [mkBattleCmd('E1', 'A0'), mkGalaxyCmd('A1'), mkBattleCmd('E2', 'A2')];
    const bCmds: Command[] = [mkBattleCmd('E1', 'B0'), mkGalaxyCmd('B1')];
    remotes.A!.send(encodePacket({ tick: 0, commands: aCmds }));
    remotes.B!.send(encodePacket({ tick: 0, commands: bCmds }));
    await flushMicrotasks();
    expect(scheduler.tryAdvance()).toBe(true);

    expect(ticks[0]!.galaxy.map((c) => c.command.type)).toEqual(['A1', 'B1']);
    expect(ticks[0]!.battle.get('E1')!.map((c) => c.type)).toEqual(['A0', 'B0']);
    expect(ticks[0]!.battle.get('E2')!.map((c) => c.type)).toEqual(['A2']);
  });

  test('command at packet.tick = T+inputDelay applies at T+inputDelay, not earlier', async () => {
    // sessions.md: producer stamps `targetTick = issuedAtTick +
    // inputDelay` and packs that on the wire as `packet.tick`. The
    // Scheduler must buffer the command at `packet.tick` and surface it
    // only at that tick — earlier ticks must see no commands.
    const INPUT_DELAY = 3;
    const { scheduler, remotes, ticks } = setupScheduler(['A', 'B']);

    // Each peer emits one packet per tick from 0..INPUT_DELAY. Peer A
    // attaches a command to its packet for tick INPUT_DELAY; everyone
    // else's packets are empty.
    for (let t = 0; t < INPUT_DELAY; t++) {
      remotes.A!.send(encodePacket({ tick: t, commands: [] }));
      remotes.B!.send(encodePacket({ tick: t, commands: [] }));
    }
    remotes.A!.send(
      encodePacket({
        tick: INPUT_DELAY,
        commands: [mkGalaxyCmd('delayed')],
      }),
    );
    remotes.B!.send(encodePacket({ tick: INPUT_DELAY, commands: [] }));
    await flushMicrotasks();

    // Drain INPUT_DELAY+1 ticks.
    for (let i = 0; i <= INPUT_DELAY; i++) {
      expect(scheduler.tryAdvance()).toBe(true);
    }
    // No tick-(INPUT_DELAY+1) packets, so the gate is now closed.
    expect(scheduler.tryAdvance()).toBe(false);

    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3]);
    expect(ticks.map((t) => t.galaxy.map((c) => c.command.type))).toEqual([
      [],
      [],
      [],
      ['delayed'],
    ]);
  });

  test('startTick lets the Scheduler resume gating at a non-zero tick', async () => {
    // Resume from a save: the Session restores sim state at tick K and
    // spins a fresh Scheduler with `startTick: K`. The first gate check
    // is for tick K, not 0.
    const [inner, remote] = createLoopbackPair('A', 'A-remote');
    const { adapter, ticks } = recordingSim();
    const scheduler = createScheduler({
      peers: [inner],
      sim: adapter,
      startTick: 100,
    });

    expect(scheduler.getNextTick()).toBe(100);

    // A tick-0 packet arrives (e.g. from a buggy producer). It is for an
    // already-committed tick; the Scheduler drops it.
    remote.send(encodePacket({ tick: 0, commands: [] }));
    await flushMicrotasks();
    expect(scheduler.tryAdvance()).toBe(false);

    remote.send(encodePacket({ tick: 100, commands: [] }));
    await flushMicrotasks();
    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks[0]!.tick).toBe(100);
  });

  test('packets for already-committed ticks are dropped', async () => {
    const { scheduler, remotes, ticks } = setupScheduler(['A']);

    remotes.A!.send(encodePacket({ tick: 0, commands: [mkGalaxyCmd('first')] }));
    await flushMicrotasks();
    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks[0]!.galaxy.map((c) => c.command.type)).toEqual(['first']);

    // Late-arriving tick-0 packet (peer or transport bug) — must not
    // re-fire tick 0 or pollute tick 1.
    remotes.A!.send(encodePacket({ tick: 0, commands: [mkGalaxyCmd('replay')] }));
    remotes.A!.send(encodePacket({ tick: 1, commands: [] }));
    await flushMicrotasks();

    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(2);
    expect(ticks[1]!.tick).toBe(1);
    expect(ticks[1]!.galaxy).toEqual([]);
  });

  test('dispose stops further packet ingestion and gate advances', async () => {
    const { scheduler, remotes, ticks } = setupScheduler(['A']);

    remotes.A!.send(encodePacket({ tick: 0, commands: [] }));
    await flushMicrotasks();
    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(1);

    scheduler.dispose();

    // Packets sent after dispose are ignored.
    remotes.A!.send(encodePacket({ tick: 1, commands: [mkGalaxyCmd('late')] }));
    await flushMicrotasks();
    expect(scheduler.tryAdvance()).toBe(false);
    expect(ticks).toHaveLength(1);

    // Idempotent.
    expect(() => {
      scheduler.dispose();
    }).not.toThrow();
  });

  test('throws on duplicate peer id at construction', () => {
    const [a1] = createLoopbackPair('A', 'A-remote-1');
    const [a2] = createLoopbackPair('A', 'A-remote-2');
    const { adapter } = recordingSim();
    expect(() => createScheduler({ peers: [a1, a2], sim: adapter })).toThrow(/duplicate peer id/);
  });

  // ---------------------------------------------------------------------------
  // PauseMenu soft-pause gate
  // ---------------------------------------------------------------------------

  test('softPausable: setPaused(true) holds the gate even with buffered packets', async () => {
    // SP topology (no remote peer). The escape-key menu opening calls
    // setPaused(true); the gate must freeze even though packets are
    // available, so galaxy + battle sims stop advancing.
    const [inner, remote] = createLoopbackPair('A', 'A-remote');
    const { adapter, ticks } = recordingSim();
    const scheduler = createScheduler({
      peers: [inner],
      sim: adapter,
      softPausable: true,
    });

    remote.send(encodePacket({ tick: 0, commands: [] }));
    remote.send(encodePacket({ tick: 1, commands: [] }));
    await flushMicrotasks();

    // Commit tick 0 normally.
    expect(scheduler.tryAdvance()).toBe(true);
    expect(scheduler.getNextTick()).toBe(1);

    // Pause: the gate freezes at tick 1 despite tick-1 packet being buffered.
    scheduler.setPaused(true);
    expect(scheduler.isPaused()).toBe(true);
    expect(scheduler.tryAdvance()).toBe(false);
    expect(scheduler.tryAdvance()).toBe(false);
    expect(ticks).toHaveLength(1);
    expect(scheduler.getNextTick()).toBe(1); // unchanged

    // Resume: the gate reopens at the SAME tick number it stopped at.
    scheduler.setPaused(false);
    expect(scheduler.isPaused()).toBe(false);
    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(2);
    expect(ticks[1]!.tick).toBe(1);
  });

  test('not softPausable (MP / default): setPaused is a no-op, gate keeps advancing', async () => {
    // Any session holding a remote peer is overlay-only: a setPaused call
    // from the UI must NOT freeze the gate (it would desync peers, and pause
    // never crosses the wire — galaxy-commands.md). Default omits
    // softPausable, modelling the MP topology.
    const { scheduler, remotes, ticks } = setupScheduler(['A']);

    remotes.A!.send(encodePacket({ tick: 0, commands: [] }));
    remotes.A!.send(encodePacket({ tick: 1, commands: [] }));
    await flushMicrotasks();

    scheduler.setPaused(true);
    expect(scheduler.isPaused()).toBe(false); // never engaged
    expect(scheduler.tryAdvance()).toBe(true);
    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(2);
  });

  test('setPaused after dispose is a no-op', async () => {
    const [inner, remote] = createLoopbackPair('A', 'A-remote');
    const { adapter } = recordingSim();
    const scheduler = createScheduler({
      peers: [inner],
      sim: adapter,
      softPausable: true,
    });
    remote.send(encodePacket({ tick: 0, commands: [] }));
    await flushMicrotasks();
    scheduler.dispose();
    expect(() => scheduler.setPaused(true)).not.toThrow();
    expect(scheduler.isPaused()).toBe(false);
  });

  test('does not advance more than one tick per tryAdvance call', async () => {
    // The clock fires `tryAdvance` once per heartbeat (and N times per
    // frame at speed multiplier N — see core/clock.ts). The Scheduler must
    // not bypass that pacing by draining the buffer in one call.
    const { scheduler, remotes, ticks } = setupScheduler(['A']);

    remotes.A!.send(encodePacket({ tick: 0, commands: [] }));
    remotes.A!.send(encodePacket({ tick: 1, commands: [] }));
    remotes.A!.send(encodePacket({ tick: 2, commands: [] }));
    await flushMicrotasks();

    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(1);
    expect(ticks[0]!.tick).toBe(0);

    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(2);

    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(3);

    expect(scheduler.tryAdvance()).toBe(false);
  });

  test('drops undecodable frames without killing the gate', async () => {
    // Transport-level frames (RTT probes, garbage) share the data channel
    // with command packets. A frame that fails to decode must be dropped —
    // never thrown out of the message handler — and real packets around it
    // must still gate normally.
    const { scheduler, remotes, ticks } = setupScheduler(['A']);

    remotes.A!.send(new TextEncoder().encode('{"rtt":"ping","seq":1}'));
    remotes.A!.send(new TextEncoder().encode('not json at all'));
    remotes.A!.send(encodePacket({ tick: 0, commands: [] }));
    remotes.A!.send(new TextEncoder().encode('{"tick":"NaN"}'));
    await flushMicrotasks();

    expect(scheduler.tryAdvance()).toBe(true);
    expect(ticks).toHaveLength(1);
    expect(ticks[0]!.tick).toBe(0);
  });
});
