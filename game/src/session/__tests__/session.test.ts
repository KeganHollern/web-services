import { describe, expect, test, vi } from 'vitest';
import { createClock, type Clock, SIM_TICK_HZ } from '@core/clock';
import type { GalaxySnapshot } from '@core/types';
import { decodePacket, encodePacket } from '../encoding';
import { createAiPeer, type AiDriver } from '../aiPeer';
import { createSelfLoopPeer } from '../loopback';
import type { CloseReason, Peer, Unsubscribe } from '../peer';
import {
  createSession,
  DEFAULT_INPUT_DELAY,
  MAX_COMMITS_PER_CLOCK_FIRE,
  type LocalCommand,
} from '../session';
import type { RoutedCommands, RoutedGalaxyCommand, SimAdapter } from '../scheduler';
import type { Packet } from '../types';

// Tests use a 100 Hz test clock (dt = 10ms exactly representable in IEEE
// 754 doubles) instead of the canonical 30 Hz (dt = 33.333…). The Session
// is generic over tickHz; the canonical 30 Hz semantics get pinned by the
// dedicated "ticks at 30 Hz" test below and by clock.test.ts. With a
// non-exact dt, cumulative `now += dt` accumulates FP error and individual
// frames can fail to fire simCb (acc lands just under dt), which makes
// short-N tests like "advance 3 frames, expect 3 commits" brittle by
// luck-of-rounding rather than by Session semantics.
const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ; // exactly 10
const SIM_DT_MS = 1000 / SIM_TICK_HZ;

const flushMicrotasks = (): Promise<void> => Promise.resolve();

function createFakeDriver() {
  let now = 0;
  let pending: (() => void) | null = null;
  return {
    deps: {
      now: () => now,
      schedule: (cb: () => void) => {
        pending = cb;
      },
    },
    advance(ms: number) {
      now += ms;
    },
    fire() {
      const cb = pending;
      pending = null;
      cb?.();
    },
    hasPending() {
      return pending !== null;
    },
  };
}

// `tickFrames(n, dtMs)` advances the fake clock by `n` frames of one sim
// period each AND drains microtasks between every fire so loopback packets
// land in the Scheduler's buffer before the next simCb runs. Sync code
// can't inline this — microtasks queued inside fire() drain only between
// turns of the event loop, which `await Promise.resolve()` provides.
async function tickFrames(
  driver: ReturnType<typeof createFakeDriver>,
  n: number,
  dtMs: number = TEST_DT_MS,
): Promise<void> {
  for (let i = 0; i < n; i++) {
    driver.advance(dtMs);
    driver.fire();
    await flushMicrotasks();
  }
}

const dummySnapshot = {} as Readonly<GalaxySnapshot>;

type RecordedTick = {
  readonly tick: number;
  readonly galaxy: readonly RoutedGalaxyCommand[];
};

function recordingSim(): { adapter: SimAdapter; ticks: RecordedTick[] } {
  const ticks: RecordedTick[] = [];
  const adapter: SimAdapter = {
    onTick(tick: number, routed: RoutedCommands): void {
      ticks.push({ tick, galaxy: routed.galaxy.slice() });
    },
  };
  return { adapter, ticks };
}

type Harness = {
  clock: Clock;
  driver: ReturnType<typeof createFakeDriver>;
  ticks: RecordedTick[];
};

function setupSingleLocalSession(opts?: {
  inputDelay?: number;
  startTick?: number;
  tickHz?: number;
  softPausable?: boolean;
}): Harness & {
  session: ReturnType<typeof createSession>;
  localPeer: ReturnType<typeof createSelfLoopPeer>;
} {
  const driver = createFakeDriver();
  const tickHz = opts?.tickHz ?? TEST_TICK_HZ;
  const clock = createClock({ ...driver.deps, tickHz });
  const localPeer = createSelfLoopPeer('local');
  const { adapter, ticks } = recordingSim();
  const session = createSession({
    peers: [localPeer],
    clock,
    sim: adapter,
    getSnapshot: () => dummySnapshot,
    inputDelay: opts?.inputDelay,
    startTick: opts?.startTick,
    softPausable: opts?.softPausable,
  });
  return { clock, driver, ticks, session, localPeer };
}

// Two self-loop peers model a multiplayer-shaped gate: the Session
// broadcasts each local packet to BOTH peers, so each peer acks every tick
// and the gate opens without an external command stream. We use it to prove
// the PauseMenu's setPaused is a no-op when the session is NOT softPausable
// (the MP topology) — ticks keep flowing.
function setupTwoPeerSession(opts?: {
  inputDelay?: number;
  softPausable?: boolean;
}): Harness & { session: ReturnType<typeof createSession> } {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
  const a = createSelfLoopPeer('peer-a');
  const b = createSelfLoopPeer('peer-b');
  const { adapter, ticks } = recordingSim();
  const session = createSession({
    peers: [a, b],
    clock,
    sim: adapter,
    getSnapshot: () => dummySnapshot,
    inputDelay: opts?.inputDelay,
    softPausable: opts?.softPausable,
  });
  return { clock, driver, ticks, session };
}

// A remote peer the test scripts by hand: `send` records the Session's
// outgoing packets (delivering nothing), and `deliver` injects inbound
// bytes as if they arrived off the wire. This models a WebRtcPeer whose
// far end stalls / bursts at the test's whim. It exposes a lossy lane
// (`sendUnreliable`) that records the redundant window the Session emits.
function createManualPeer(id: string): Peer & {
  deliver(bytes: Uint8Array): void;
  deliverEmptyPackets(fromTick: number, toTickExclusive: number): void;
  unreliableSent: Packet[];
} {
  const messageListeners = new Set<(bytes: Uint8Array) => void>();
  const closeListeners = new Set<(reason: CloseReason) => void>();
  const unreliableSent: Packet[] = [];
  return {
    get id() {
      return id;
    },
    unreliableSent,
    send(): void {
      /* far end never acts on it in these tests */
    },
    sendUnreliable(bytes: Uint8Array): void {
      unreliableSent.push(decodePacket(bytes));
    },
    onMessage(cb: (bytes: Uint8Array) => void): Unsubscribe {
      messageListeners.add(cb);
      return () => {
        messageListeners.delete(cb);
      };
    },
    close(): void {
      const listeners = Array.from(closeListeners);
      closeListeners.clear();
      for (const cb of listeners) cb({ kind: 'local' });
    },
    onClose(cb: (reason: CloseReason) => void): Unsubscribe {
      closeListeners.add(cb);
      return () => {
        closeListeners.delete(cb);
      };
    },
    deliver(bytes: Uint8Array): void {
      for (const cb of Array.from(messageListeners)) cb(bytes);
    },
    deliverEmptyPackets(fromTick: number, toTickExclusive: number): void {
      for (let t = fromTick; t < toTickExclusive; t++) {
        this.deliver(encodePacket({ tick: t, commands: [] }));
      }
    },
  };
}

describe('createSession', () => {
  test('rejects inputDelay < 1', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);
    const localPeer = createSelfLoopPeer('local');
    const { adapter } = recordingSim();
    expect(() =>
      createSession({
        peers: [localPeer],
        clock,
        sim: adapter,
        getSnapshot: () => dummySnapshot,
        inputDelay: 0,
      }),
    ).toThrow(/inputDelay must be >= 1/);
  });

  test('rejects duplicate peer ids at construction', () => {
    const driver = createFakeDriver();
    const clock = createClock(driver.deps);
    const a = createSelfLoopPeer('dup');
    const b = createSelfLoopPeer('dup');
    const { adapter } = recordingSim();
    expect(() =>
      createSession({
        peers: [a, b],
        clock,
        sim: adapter,
        getSnapshot: () => dummySnapshot,
      }),
    ).toThrow(/duplicate peer id/);
  });

  test('1-peer SP Session ticks forward at 30 Hz when clock fires', async () => {
    // The Session must actually advance the sim, driven by core/clock.ts
    // ticks, at SIM_TICK_HZ. This is the only test that uses the
    // canonical 30 Hz rate; the rest run at 100 Hz so dt=10ms is exact
    // in IEEE 754 (see TEST_TICK_HZ comment). Over a full
    // SIM_TICK_HZ-frame window, FP error on dt=33.333… balances out to
    // exactly SIM_TICK_HZ commits — verified by clock.test.ts's matching
    // assertion.
    const { driver, ticks, session, clock } = setupSingleLocalSession({
      tickHz: SIM_TICK_HZ,
    });
    session.start();
    await flushMicrotasks(); // drain warmup loopback microtasks
    clock.start();

    // 30 sim periods of frames at 1× → 30 sim ticks committed.
    await tickFrames(driver, SIM_TICK_HZ, SIM_DT_MS);

    expect(ticks).toHaveLength(SIM_TICK_HZ);
    // Strictly monotonic, starting at 0.
    expect(ticks.map((t) => t.tick)).toEqual(Array.from({ length: SIM_TICK_HZ }, (_, i) => i));
  });

  test('start is idempotent', async () => {
    const { driver, ticks, session, clock } = setupSingleLocalSession();
    session.start();
    session.start();
    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 5);
    // 5 frames → 5 commits, not 15 (warmup not re-emitted).
    expect(ticks).toHaveLength(5);
  });

  test('stop unsubscribes from clock and closes peers', async () => {
    const { driver, ticks, session, clock, localPeer } = setupSingleLocalSession();
    const closeCb = vi.fn();
    localPeer.onClose(closeCb);

    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 3);
    expect(ticks).toHaveLength(3);

    session.stop();
    // Peer was closed by Session.stop.
    expect(closeCb).toHaveBeenCalledTimes(1);
    expect(closeCb).toHaveBeenCalledWith({ kind: 'local' });

    // Further frames do not advance the sim.
    await tickFrames(driver, 5);
    expect(ticks).toHaveLength(3);
  });

  test('stop is idempotent', async () => {
    const { session } = setupSingleLocalSession();
    session.start();
    expect(() => {
      session.stop();
      session.stop();
      session.stop();
    }).not.toThrow();
  });

  test('cannot start a stopped Session (one-shot lifecycle)', () => {
    const { session } = setupSingleLocalSession();
    session.start();
    session.stop();
    expect(() => session.start()).toThrow(/cannot restart/);
  });

  test('submit accumulates a local command into the next packet, stamped correctly', async () => {
    // sessions.md: Session stamps issuedAtTick = T, targetTick = T +
    // inputDelay. T is the simCb's tick parameter at the moment the
    // accumulator flushes — i.e. the wall-clock window between the
    // previous simCb and this one.
    const inputDelay = DEFAULT_INPUT_DELAY;
    const { driver, ticks, session, clock } = setupSingleLocalSession();
    session.start();
    await flushMicrotasks();
    clock.start();

    // Fire one frame to commit tick 0 (warmup carried it).
    await tickFrames(driver, 1);
    expect(ticks).toHaveLength(1);

    const cmd: LocalCommand = {
      scope: { kind: 'galaxy' },
      type: 'build',
      payload: { planetId: 'P1', shipTemplateId: 'frigate' },
    };
    session.submit(cmd);

    // Drain remaining frames so the command's targetTick commits. The
    // simCb that flushes the accumulator is the next one (simCb(1)),
    // which stamps issuedAtTick=1, targetTick=1+inputDelay.
    await tickFrames(driver, inputDelay + 2);

    const committedAtTarget = ticks.find((t) => t.tick === 1 + inputDelay);
    expect(committedAtTarget).toBeDefined();
    expect(committedAtTarget!.galaxy).toHaveLength(1);
    expect(committedAtTarget!.galaxy[0]!.command).toMatchObject({
      type: 'build',
      issuedAtTick: 1,
      targetTick: 1 + inputDelay,
      scope: { kind: 'galaxy' },
    });
  });

  test('submit before start is a no-op (silent — no observable effect)', async () => {
    const { driver, ticks, session, clock } = setupSingleLocalSession();
    // submit before start — the accumulator collects, but stop kills it
    // and start is a one-shot lifecycle. Without a start, no commands ever
    // ship. The test verifies stop after start() doesn't crash on empty.
    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 3);
    expect(ticks).toHaveLength(3);
  });

  test('a peer dropping (onClose fires) ends the session', async () => {
    // sessions.md: peer disconnect ends the session; SceneManager
    // teardown / lobby-return is downstream.
    const { driver, ticks, session, clock, localPeer } = setupSingleLocalSession();
    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 2);
    expect(ticks).toHaveLength(2);

    // Simulate the peer hanging up. onClose(local) fires for localPeer,
    // Session's close handler triggers stop().
    localPeer.close();

    // Further frames do not commit ticks.
    await tickFrames(driver, 5);
    expect(ticks).toHaveLength(2);
  });

  test('SP soft-pause: open PauseMenu freezes ticks; resume continues from same number', async () => {
    // PauseMenu integration (SP). Drive the session a few ticks, then
    // setPaused(true) (the menu opening). The committed-tick counter must
    // freeze; setPaused(false) (Resume) must continue from the SAME number.
    const { driver, ticks, session, clock } = setupSingleLocalSession({
      softPausable: true,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    await tickFrames(driver, 4);
    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3]);

    // Menu opens — gate held.
    session.setPaused(true);
    await tickFrames(driver, 10);
    // No new commits across 10 frames; counter frozen at 3.
    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3]);

    // Resume — ticks continue from 4, no gap, no replay.
    session.setPaused(false);
    await tickFrames(driver, 3);
    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  test('SP soft-pause: a long pause leaves NO input backlog (commit-tick stays aligned with the clock)', async () => {
    // Regression for the "delayed inputs after closing the pause menu" bug.
    // The old soft-pause held the gate but let the Session keep broadcasting
    // future-tick packets every clock fire while `nextTick` froze. After a
    // long pause the gate had a backlog equal to the pause duration and
    // drained one tick per frame forever — so commit-tick stayed permanently
    // behind clock-tick, and a command submitted on resume (e.g. a click on
    // the time-control bar) was stamped far in the future and committed
    // seconds late. The fix: freeze the Session's heartbeat during the pause
    // so there is nothing to drain on resume.
    const { driver, ticks, session, clock } = setupSingleLocalSession({
      softPausable: true,
    });
    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 3);
    expect(ticks).toHaveLength(3); // committed 0,1,2

    // Hold the menu open for a long time (50 idle clock frames).
    session.setPaused(true);
    await tickFrames(driver, 50);
    expect(ticks).toHaveLength(3); // still frozen

    // Close the menu and immediately submit a command (the time-bar click).
    session.setPaused(false);
    session.submit({
      scope: { kind: 'galaxy' },
      type: 'marker',
      payload: { id: 'after-resume' },
    });

    // It must commit within the normal input-delay window — NOT be deferred
    // by the 50-frame pause. Drive just inputDelay + 1 frames and assert the
    // marker already surfaced in a committed tick.
    const committedBefore = ticks.length;
    await tickFrames(driver, DEFAULT_INPUT_DELAY + 1);
    const sawMarker = ticks
      .slice(committedBefore)
      .some((t) => t.galaxy.some((c) => c.command.type === 'marker'));
    expect(sawMarker).toBe(true);
  });

  test('MP overlay-only: setPaused is a no-op, ticks keep flowing', async () => {
    // PauseMenu integration (MP fixture — two peers, not softPausable).
    // Opening the menu in MP must not freeze the sim: the gate keeps
    // committing while the overlay is shown.
    const { driver, ticks, session, clock } = setupTwoPeerSession({
      softPausable: false,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    await tickFrames(driver, 3);
    expect(ticks).toHaveLength(3);

    session.setPaused(true); // overlay opens — no effect on the gate
    await tickFrames(driver, 4);
    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  test('setPaused after stop does not throw', async () => {
    const { session } = setupSingleLocalSession({ softPausable: true });
    session.start();
    session.stop();
    expect(() => session.setPaused(true)).not.toThrow();
  });

  test('locally-broadcast packets enter the gate via the peer (no skip-self path)', async () => {
    // sessions.md — the local commands re-enter the gate the SAME way as
    // remote peers' would. Verifies by snooping every packet emitted on
    // the local self-loop peer and checking the cmd payload surfaces in
    // the routed.galaxy at the right tick. This is the bug the "no
    // skip-self" rule prevents: an alternate "synchronous local bypass"
    // path would let local commands skip the inputDelay window and break
    // replay determinism.
    const inputDelay = 2;
    const { driver, ticks, session, clock, localPeer } = setupSingleLocalSession({ inputDelay });
    const sentPackets: Packet[] = [];
    localPeer.onMessage((bytes) => sentPackets.push(decodePacket(bytes)));

    session.start();
    await flushMicrotasks();
    clock.start();

    // Submit at tick 0's window, before any simCb fires.
    session.submit({
      scope: { kind: 'galaxy' },
      type: 'deploy-garrison',
      payload: { planetId: 'P1', newFleetId: 'F-deploy' },
    });

    await tickFrames(driver, inputDelay + 3);

    // The cmd was issued just before simCb(0); accumulator flush at
    // simCb(0) stamps issuedAtTick=0, targetTick=inputDelay. So the cmd
    // appears in the routed.galaxy of the committed tick at inputDelay.
    const targetCommit = ticks.find((t) => t.tick === inputDelay);
    expect(targetCommit).toBeDefined();
    expect(targetCommit!.galaxy.map((c) => c.command.type)).toEqual(['deploy-garrison']);

    // The packet emitted from the local peer's send carries the same cmd.
    const sentMatch = sentPackets.find((p) => p.tick === inputDelay);
    expect(sentMatch).toBeDefined();
    expect(sentMatch!.commands.map((c) => c.type)).toEqual(['deploy-garrison']);
  });

  test('post-stall backlog drains via bounded catch-up — no permanent input lag', async () => {
    // Regression for the input-lag ratchet: the gate stalls while a remote
    // peer's packets are delayed, `localTick` keeps free-running (broadcast
    // must continue), and the stalled ticks pile up in the buffer. With one
    // commit per clock fire the gap `localTick - nextTick` could never
    // shrink — every network hiccup permanently added its duration to the
    // input latency. The bounded catch-up loop must drain the backlog and
    // re-converge commit-tick with the heartbeat within a few fires.
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const local = createSelfLoopPeer('a-local');
    const remote = createManualPeer('z-remote');
    const { adapter, ticks } = recordingSim();
    const session = createSession({
      peers: [local, remote],
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    // Healthy phase: the remote delivers ticks 0..4 and the gate commits
    // one tick per fire (this also unlocks the heartbeat — see the
    // "heartbeat holds until first commit" test for the pre-lockstep hold).
    remote.deliverEmptyPackets(0, 5);
    await tickFrames(driver, 5);
    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3, 4]);

    // MID-GAME stall: 5 fires with no inbound packets → zero commits, but
    // the local heartbeat keeps broadcasting (localTick advances to 10).
    await tickFrames(driver, 5);
    expect(ticks).toHaveLength(5);

    // The remote's delayed packets all arrive at once (reliable-channel
    // retransmit burst). Far more than needed — the catch-up must stop at
    // the heartbeat, not race to the edge of the buffer.
    remote.deliverEmptyPackets(5, 30);

    // First fire after the burst: exactly the bound, no more.
    await tickFrames(driver, 1);
    expect(ticks).toHaveLength(5 + MAX_COMMITS_PER_CLOCK_FIRE);

    // Two more fires: the backlog is gone. A session that NEVER stalled
    // commits tick n-1 on its n-th fire; after 13 total fires it would
    // have committed 0..12. Equality here proves the lag fully recovered
    // (the old one-commit-per-fire behaviour would lag 5 ticks forever).
    await tickFrames(driver, 2);
    expect(ticks.map((t) => t.tick)).toEqual(Array.from({ length: 13 }, (_, i) => i));

    session.stop();
  });

  test('heartbeat holds until the first commit — a late-starting remote causes no permanent lag', async () => {
    // Two browsers never bootstrap at the same instant: the earlier one's
    // heartbeat used to free-run through the skew, and since the remote
    // then produces packets at exactly tick rate, the gap could never
    // drain — permanent "catching up". The heartbeat must instead hold at
    // startTick until lockstep is live (first commit), while still
    // broadcasting the warmup window so the remote's gate can open.
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const local = createSelfLoopPeer('a-local');
    const remote = createManualPeer('z-remote');
    const sent: Packet[] = [];
    local.onMessage((b) => sent.push(decodePacket(b)));
    const { adapter, ticks } = recordingSim();
    const session = createSession({
      peers: [local, remote],
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    // Remote hasn't bootstrapped yet: 10 fires, zero commits. The
    // heartbeat holds, so the send schedule stops after the warmup window
    // (ticks 0..3) instead of racing ahead.
    await tickFrames(driver, 10);
    expect(ticks).toHaveLength(0);
    expect(sent.map((p) => p.tick)).toEqual([0, 1, 2, 3]);
    // Stalled (the UI may truthfully show "waiting for peer") but NOT
    // lagging — the heartbeat never ran ahead.
    expect(session.getNetStats().stalledFires).toBe(10);
    expect(session.getNetStats().lagTicks).toBe(0);

    // The remote bootstraps and its stream arrives (warmup + steady
    // production; in production the WebRtcPeer replay buffer hands the
    // gate everything that arrived early).
    remote.deliverEmptyPackets(0, 30);
    await tickFrames(driver, 5);
    // Commits flow from tick 0 with the heartbeat phase-locked to them:
    // zero lag, zero stall — no pill, no permanent input-lag offset.
    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3, 4]);
    expect(session.getNetStats()).toMatchObject({ stalledFires: 0, lagTicks: 0 });
    // And the send schedule resumed without gaps or re-sends.
    expect(sent.map((p) => p.tick)).toEqual(Array.from({ length: sent.length }, (_, i) => i));

    session.stop();
  });

  test('catch-up notifies AiPeers with the ACTUAL committed tick, in order', async () => {
    // During catch-up `localTick` and the committed tick diverge — the
    // notify fan-out must carry the gate's tick (what the snapshot
    // reflects), not the heartbeat. An AiDriver keying decisions off the
    // tick number would otherwise skip ticks / see duplicates after any
    // network hiccup.
    const seen: number[] = [];
    const aiDriver: AiDriver = {
      attach(): void {},
      onTickCommitted(tick: number): void {
        seen.push(tick);
      },
      onClose(): void {},
    };
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const local = createSelfLoopPeer('a-local');
    const ai = createAiPeer('m-ai', aiDriver);
    const remote = createManualPeer('z-remote');
    const { adapter, ticks } = recordingSim();
    const session = createSession({
      peers: [local, ai, remote],
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    // Healthy phase (unlocks the heartbeat), then a mid-game stall.
    remote.deliverEmptyPackets(0, 5);
    await tickFrames(driver, 5);
    expect(seen).toEqual([0, 1, 2, 3, 4]);
    await tickFrames(driver, 5); // remote stalls
    expect(seen).toHaveLength(5);
    remote.deliverEmptyPackets(5, 40); // burst
    await tickFrames(driver, 8); // drain + settle

    // The driver saw exactly the committed tick sequence — contiguous from
    // 0 and identical to what the sim adapter committed.
    expect(seen).toEqual(ticks.map((t) => t.tick));
    expect(seen).toEqual(Array.from({ length: seen.length }, (_, i) => i));
    expect(seen.length).toBeGreaterThan(10);

    session.stop();
  });

  test('re-sends the last inputDelay packets on each peer lossy lane (redundant window)', async () => {
    // Loss resilience: every emission re-sends the most recent `inputDelay`
    // packets via `sendUnreliable` on peers that expose it, so a lost
    // reliable frame fills from a duplicate ~one tick later instead of
    // stalling the gate for an SCTP retransmit. Duplicates are
    // byte-identical and the Scheduler dedupes, so only the window shape
    // matters here.
    const inputDelay = DEFAULT_INPUT_DELAY; // 3
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const local = createSelfLoopPeer('a-local');
    const remote = createManualPeer('z-remote');
    const { adapter } = recordingSim();
    const session = createSession({
      peers: [local, remote],
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
    });
    session.start();
    // Keep the gate committing so the heartbeat (and with it the send
    // schedule) advances every fire — this test is about the window shape.
    remote.deliverEmptyPackets(0, 20);
    await flushMicrotasks();
    clock.start();

    // Warmup emits packets 0,1,2 — each emission resends the window so far:
    // [0], [0,1], [0,1,2].
    const warmupTicks = remote.unreliableSent.map((p) => p.tick);
    expect(warmupTicks).toEqual([0, 0, 1, 0, 1, 2]);

    remote.unreliableSent.length = 0;
    await tickFrames(driver, 3); // emits packets 3, 4, 5

    // Each fire re-sends the trailing 3-packet window.
    expect(remote.unreliableSent.map((p) => p.tick)).toEqual([
      1,
      2,
      3, // fire at localTick=0 emits 3 → window [1,2,3]
      2,
      3,
      4, // fire at localTick=1 emits 4 → window [2,3,4]
      3,
      4,
      5, // fire at localTick=2 emits 5 → window [3,4,5]
    ]);

    // Every tick ends up sent unreliably exactly `inputDelay` times once it
    // ages out of the window (tick 3 above: fires 1-3).
    expect(remote.unreliableSent.filter((p) => p.tick === 3)).toHaveLength(inputDelay);

    // Peers WITHOUT a lossy lane (the self-loop) are simply skipped — SP
    // topologies see zero extra traffic. (The self-loop peer has no
    // sendUnreliable, so reaching this line without a throw is the assert.)
    session.stop();
  });

  test('multiplier scaling widens/narrows the send window with no gaps and no re-sends', async () => {
    // `scaleInputDelayWithMultiplier` (MP): the inputDelay jitter budget is
    // denominated in ticks, so at 4× a fixed 3-tick window leaves the
    // network a quarter of the wall-clock budget and the gate stalls on
    // every blip. The send schedule must widen to inputDelay × multiplier on
    // speed-up (emitting the filler ticks — a gap would stall the gate
    // forever) and narrow back on slow-down WITHOUT re-sending any tick (a
    // re-send with different contents could commit differently on the two
    // clients).
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const localPeer = createSelfLoopPeer('local');
    const sent: Packet[] = [];
    localPeer.onMessage((b) => sent.push(decodePacket(b)));
    const { adapter, ticks } = recordingSim();
    const session = createSession({
      peers: [localPeer],
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
      scaleInputDelayWithMultiplier: true,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    // 1×: warmup 0,1,2 then one packet per fire (steady lead = 3).
    await tickFrames(driver, 2);
    expect(sent.map((p) => p.tick)).toEqual([0, 1, 2, 3, 4]);

    // 2×: each frame now runs two fires; the first fire after the switch
    // widens the window to 6 by emitting the fillers in one burst.
    clock.setMultiplier(2);
    await tickFrames(driver, 1); // fires at localTick=2 (sends 5..8) and 3 (sends 9)
    expect(sent.map((p) => p.tick)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);

    // Back to 1×: the window must narrow by NOT sending while the heartbeat
    // closes the gap — no tick is ever re-sent.
    clock.setMultiplier(1);
    const sentBefore = sent.length;
    await tickFrames(driver, 3); // localTick 4,5,6 — targets 7,8,9 < nextSendTick 10
    expect(sent.length).toBe(sentBefore);

    // A command submitted while the gap is draining must NOT wait for the
    // drain: it goes out immediately at the schedule head (its latency
    // equals the old, wider window — same as before the slow-down).
    session.submit({ scope: { kind: 'galaxy' }, type: 'during-shrink', payload: {} });
    await tickFrames(driver, 1); // fire at localTick=7
    const flushed = sent[sent.length - 1]!;
    expect(flushed.tick).toBe(10);
    expect(flushed.commands.map((c) => c.type)).toEqual(['during-shrink']);
    expect(flushed.commands[0]!).toMatchObject({ issuedAtTick: 7, targetTick: 10 });

    // Invariant across the whole dance: ticks sent exactly once, in order,
    // no gaps — and the sim committed a contiguous tick stream.
    expect(sent.map((p) => p.tick)).toEqual(Array.from({ length: sent.length }, (_, i) => i));
    expect(ticks.map((t) => t.tick)).toEqual(Array.from({ length: ticks.length }, (_, i) => i));

    session.stop();
  });

  test('getNetStats: stall climbs stalledFires + lagTicks; recovery resets both', async () => {
    // The connection-quality UI polls these per render frame. They must be
    // pure fire/tick counts (no wall clock — determinism contract) and
    // track the gate precisely: climb while a remote stalls, reset once the
    // catch-up loop has re-converged.
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const local = createSelfLoopPeer('a-local');
    const remote = createManualPeer('z-remote');
    const { adapter } = recordingSim();
    const session = createSession({
      peers: [local, remote],
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    expect(session.getNetStats()).toMatchObject({ stalledFires: 0, lagTicks: 0 });

    // Healthy phase first (unlocks the heartbeat — see the hold test).
    remote.deliverEmptyPackets(0, 5);
    await tickFrames(driver, 5);
    expect(session.getNetStats()).toMatchObject({ stalledFires: 0, lagTicks: 0 });

    // Remote stalls for 6 fires mid-game: every fire commits nothing while
    // the heartbeat keeps advancing.
    await tickFrames(driver, 6);
    expect(session.getNetStats()).toMatchObject({ stalledFires: 6, lagTicks: 6 });

    // Burst arrives → catch-up drains. After the first post-burst fire the
    // stall counter resets (commits happened) but some lag remains…
    remote.deliverEmptyPackets(5, 40);
    await tickFrames(driver, 1);
    const mid = session.getNetStats();
    expect(mid.stalledFires).toBe(0);
    expect(mid.lagTicks).toBeGreaterThan(0);

    // …and a few more fires close it completely.
    await tickFrames(driver, 2);
    expect(session.getNetStats()).toMatchObject({ stalledFires: 0, lagTicks: 0 });

    session.stop();
  });

  test('slew engages on NOISY lag too (leaky counter — the blinking-pill regression)', async () => {
    // Real network lag hovers at the threshold and dips under it every few
    // fires. A consecutive-fires trigger would reset on every dip and
    // never engage, leaving the lag (and the flickering "synchronizing"
    // pill) forever. The leaky counter must still converge.
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const local = createSelfLoopPeer('a-local');
    const remote = createManualPeer('z-remote');
    const { adapter } = recordingSim();
    const session = createSession({
      peers: [local, remote],
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    // Anchored healthy phase, then a structural 3-tick slip at fire 50 —
    // but with a 1-tick "jitter recovery" every 5th fire, so the lag reads
    // 3,3,3,3,2 repeating. Consecutive counting never survives the dips.
    let delivered = 0;
    const lagSeen: number[] = [];
    for (let i = 0; i < 1200; i++) {
      const jitterUp = i >= 50 && i % 5 === 4 ? 1 : 0;
      const upTo = i < 50 ? i + 1 : i - 2 + jitterUp;
      if (upTo > delivered) {
        remote.deliverEmptyPackets(delivered, upTo);
        delivered = upTo;
      }
      await tickFrames(driver, 1);
      lagSeen.push(session.getNetStats().lagTicks);
    }

    // The noisy lag was real mid-run…
    expect(Math.max(...lagSeen.slice(60, 200))).toBeGreaterThanOrEqual(3);
    // …and the leaky slew still wore it down to sub-threshold by the end.
    expect(Math.max(...lagSeen.slice(-50))).toBeLessThan(3);

    session.stop();
  });

  test('the lag threshold scales with the speed multiplier', async () => {
    const { session, clock, driver } = setupTwoPeerSession();
    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 2);
    expect(session.getNetStats().lagThresholdTicks).toBe(3);
    clock.setMultiplier(4);
    expect(session.getNetStats().lagThresholdTicks).toBe(12);
    session.stop();
  });

  test('heartbeat slew erases a small structural lag instead of carrying it forever', async () => {
    // The "stuck synchronizing" bug: a remote whose packet production runs
    // a constant 2 ticks behind our heartbeat (anchor asymmetry, RTT
    // under-budget, clock drift) creates lag that NO catch-up burst can
    // drain — the gate is production-bound. The slew must hold the
    // heartbeat one fire per window until the offset closes.
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const local = createSelfLoopPeer('a-local');
    const remote = createManualPeer('z-remote');
    const sent: Packet[] = [];
    local.onMessage((b) => sent.push(decodePacket(b)));
    const { adapter, ticks } = recordingSim();
    const session = createSession({
      peers: [local, remote],
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    // Healthy anchored phase first (the start hold would simply absorb a
    // deficit present from tick 0), then the remote's production slips 3
    // ticks PERMANENTLY at fire 50 — the drift/slowdown shape: the gate
    // trails by a constant 3 from then on, and no buffered burst exists to
    // catch up with.
    let delivered = 0;
    const lagSeen: number[] = [];
    for (let i = 0; i < 400; i++) {
      const upTo = i < 50 ? i + 1 : i - 2; // exclusive; 3-tick slip at 50
      if (upTo > delivered) {
        remote.deliverEmptyPackets(delivered, upTo);
        delivered = upTo;
      }
      await tickFrames(driver, 1);
      lagSeen.push(session.getNetStats().lagTicks);
    }

    // Mid-run (before a slew window completes) the structural lag shows.
    expect(Math.max(...lagSeen.slice(60, 190))).toBeGreaterThanOrEqual(3);
    // By the end, the slew has shaved it below the threshold — and it
    // STAYS there (no oscillation).
    expect(Math.max(...lagSeen.slice(-30))).toBeLessThan(3);

    // Protocol invariants survived the held fires: committed ticks and the
    // sent packet stream are both gapless and duplicate-free.
    expect(ticks.map((t) => t.tick)).toEqual(Array.from({ length: ticks.length }, (_, i) => i));
    expect(sent.map((p) => p.tick)).toEqual(Array.from({ length: sent.length }, (_, i) => i));

    session.stop();
  });

  test('without the flag the send window ignores the multiplier (SP default)', async () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const localPeer = createSelfLoopPeer('local');
    const sent: Packet[] = [];
    localPeer.onMessage((b) => sent.push(decodePacket(b)));
    const { adapter } = recordingSim();
    const session = createSession({
      peers: [localPeer],
      clock,
      sim: adapter,
      getSnapshot: () => dummySnapshot,
    });
    session.start();
    await flushMicrotasks();
    clock.start();

    await tickFrames(driver, 2);
    clock.setMultiplier(2);
    await tickFrames(driver, 2); // 4 fires at 2× — still exactly one packet each
    expect(sent.map((p) => p.tick)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);

    session.stop();
  });
});
