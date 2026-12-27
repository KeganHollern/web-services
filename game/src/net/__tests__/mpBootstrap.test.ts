// 2-client multiplayer determinism integration test.
//
// Wires TWO independent `Session`s — each built through the production MP
// bootstrap (`bootstrapMultiplayerSession`) — into the MP topology of
// sessions.md, connected by a single `createLoopbackPair` standing in for the
// `WebRtcPeer` link. Both "clients" run the SAME fixed-RNG scenario, exchange
// one command packet per peer per tick through the Scheduler, and must produce
// IDENTICAL per-tick state hashes. A divergence is reported at the first tick it
// appears.
//
// Why a synthetic SimAdapter and not the real galaxy/battle reducers: this test
// isolates the SESSION / SCHEDULER MP wiring — that two independent gates fed
// over the wire deliver the identical `(tick → flattened commands)` stream to
// each client. Real galaxy/battle determinism is the replay canary's job
// (`tests/replay.canary.test.ts`) and the cross-browser run's; coupling this
// test to the galaxy reducer's evolving command shapes would make it a brittle
// re-test of that surface. The scenario sim folds the tick number, a per-tick
// fixed-RNG draw, and every routed galaxy command (peerId + type + payload +
// targetTick, in the Scheduler's `(peerId asc, cmd-idx asc)` flatten order) into
// an FNV-1a accumulator — so ANY pipeline desync (a dropped or duplicated
// packet, a flatten-order mismatch from disagreeing peer ids, or a gate-timing
// shift landing a command on a different tick on one side) surfaces as a hash
// divergence.
//
// 100 Hz test clock (dt = 10 ms, exact in IEEE-754) — same rationale as
// session.test.ts. Both clocks are stepped in lockstep with a microtask drain
// between frames so each tick's loopback packets land before the next gate scan.

import { describe, expect, test } from 'vitest';
import { createClock, type Clock } from '@core/clock';
import { RngStream } from '@core/rng';
import { Fnv1a64, type TickHash } from '@core/replay/hash';
import type { GalaxySnapshot } from '@core/types';
import { createAiPeer, type AiDriver } from '@session/aiPeer';
import { createLoopbackPair, createSelfLoopPeer } from '@session/loopback';
import type { Peer } from '@session/peer';
import type { RoutedCommands, SimAdapter } from '@session/scheduler';
import { DEFAULT_INPUT_DELAY, type LocalCommand } from '@session/session';
import type { LobbyResult } from '@lobby/types';
import { bootstrapMultiplayerSession, buildMultiplayerPeers } from '../mpBootstrap';

const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;
const flushMicrotasks = (): Promise<void> => Promise.resolve();

// The host-authoritative MP result (lobby.md). `mode: 'mp'` is what makes
// `bootstrapSession` leave the Scheduler non-soft-pausable (overlay-only menu).
const MP_RESULT: LobbyResult = {
  kind: 'new-game',
  era: 'armistice',
  hostFactionId: 'charter',
  guestFactionId: 'marshalate',
  mode: 'mp',
};

// Worker-assigned peer ids (signaling.md). Chosen so 'guest-…' sorts before
// 'host-…' — the flatten order is identical on both clients regardless, but
// distinct prefixes make the sort observable.
const HOST_ID = 'host-MP01';
const GUEST_ID = 'guest-MP01';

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
  };
}

// Deterministic scenario sim. `seed` drives the per-tick RNG draw (the
// "fixed-RNG scenario"); `divergeAtTick`, when set, folds one extra byte at
// exactly that committed tick — used to prove the comparator reports the FIRST
// diverging tick (and that the divergence then propagates, since the running
// accumulator carries it forward).
function createScenarioSim(
  seed: string,
  opts: { divergeAtTick?: number } = {},
): { adapter: SimAdapter; hashes: TickHash[] } {
  const rng = new RngStream(seed);
  let acc = `mp-scenario::${seed}`;
  const hashes: TickHash[] = [];
  const adapter: SimAdapter = {
    onTick(tick: number, routed: RoutedCommands): void {
      const h = new Fnv1a64();
      h.updateString(acc);
      h.updateInt(tick);
      // The scenario's only RNG draw — both clients draw the same sequence
      // because they commit the same ticks in lockstep.
      h.updateNumber(rng.next());
      // Fold every routed galaxy command in the Scheduler's flatten order. A
      // pipeline desync changes this stream and therefore the hash.
      for (const { peerId, command } of routed.galaxy) {
        h.updateString(peerId);
        h.updateString(command.type);
        h.updateString(JSON.stringify(command.payload ?? null));
        h.updateInt(command.targetTick);
      }
      if (opts.divergeAtTick !== undefined && tick === opts.divergeAtTick) {
        h.updateString('TAMPER');
      }
      acc = h.digestHex();
      hashes.push({
        tick,
        hash: acc,
        canonical: `tick=${tick} cmds=${routed.galaxy.length}`,
      });
    },
  };
  return { adapter, hashes };
}

// The first tick at which two per-tick hash streams disagree (or where one
// stream ran short), else null.
function firstDivergentTick(
  a: readonly TickHash[],
  b: readonly TickHash[],
): { tick: number; a: string; b: string } | null {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i]!.tick !== b[i]!.tick || a[i]!.hash !== b[i]!.hash) {
      return { tick: a[i]!.tick, a: a[i]!.hash, b: b[i]!.hash };
    }
  }
  if (a.length !== b.length) {
    const longer = a.length > b.length ? a : b;
    return { tick: longer[n]!.tick, a: a[n]?.hash ?? '(none)', b: b[n]?.hash ?? '(none)' };
  }
  return null;
}

const dummySnapshot = (): Readonly<GalaxySnapshot> => ({}) as Readonly<GalaxySnapshot>;

type Client = {
  clock: Clock;
  driver: ReturnType<typeof createFakeDriver>;
  session: ReturnType<typeof bootstrapMultiplayerSession>;
  hashes: TickHash[];
};

// Build both clients over one loopback pair (the WebRtcPeer stand-in) and their
// own internal self-loop peers. Returns started Sessions (bootstrap calls
// start()), ready for the warmup microtask drain + lockstep clock stepping.
function wireTwoClients(opts?: {
  inputDelay?: number;
  hostSeed?: string;
  guestSeed?: string;
  guestDivergeAtTick?: number;
}): { host: Client; guest: Client } {
  const hostSeed = opts?.hostSeed ?? 'mp-determinism';
  const guestSeed = opts?.guestSeed ?? 'mp-determinism';

  // createLoopbackPair(idA, idB) → [peerA(id=idA), peerB(id=idB)], a.send→b.
  // The host's remote slot must name the GUEST (its far end) and vice versa.
  const [hostRemote, guestRemote] = createLoopbackPair(GUEST_ID, HOST_ID);

  const hostDriver = createFakeDriver();
  const hostClock = createClock({ ...hostDriver.deps, tickHz: TEST_TICK_HZ });
  const hostSim = createScenarioSim(hostSeed);
  const hostSession = bootstrapMultiplayerSession(
    MP_RESULT,
    { localPeerId: HOST_ID, remotePeer: hostRemote },
    {
      clock: hostClock,
      sim: hostSim.adapter,
      getSnapshot: dummySnapshot,
      ...(opts?.inputDelay !== undefined ? { inputDelay: opts.inputDelay } : {}),
    },
  );

  const guestDriver = createFakeDriver();
  const guestClock = createClock({ ...guestDriver.deps, tickHz: TEST_TICK_HZ });
  const guestSim = createScenarioSim(guestSeed, {
    divergeAtTick: opts?.guestDivergeAtTick,
  });
  const guestSession = bootstrapMultiplayerSession(
    MP_RESULT,
    { localPeerId: GUEST_ID, remotePeer: guestRemote },
    {
      clock: guestClock,
      sim: guestSim.adapter,
      getSnapshot: dummySnapshot,
      ...(opts?.inputDelay !== undefined ? { inputDelay: opts.inputDelay } : {}),
    },
  );

  return {
    host: { clock: hostClock, driver: hostDriver, session: hostSession, hashes: hostSim.hashes },
    guest: {
      clock: guestClock,
      driver: guestDriver,
      session: guestSession,
      hashes: guestSim.hashes,
    },
  };
}

// Step both clocks in lockstep. `onFrame(i)` runs BEFORE frame i fires so a
// scheduled `submit` lands in that frame's broadcast.
async function runBoth(
  host: Client,
  guest: Client,
  frames: number,
  onFrame?: (frameIndex: number) => void,
): Promise<void> {
  for (let i = 0; i < frames; i++) {
    onFrame?.(i);
    host.driver.advance(TEST_DT_MS);
    host.driver.fire();
    guest.driver.advance(TEST_DT_MS);
    guest.driver.fire();
    await flushMicrotasks();
  }
}

const galaxyCmd = (type: string, payload: unknown): LocalCommand => ({
  scope: { kind: 'galaxy' },
  type,
  payload,
});

describe('buildMultiplayerPeers (lobby.md — [LocalHumanPeer, WebRtcPeer])', () => {
  test('builds a fresh self-loop local peer + the given remote, in order', () => {
    // host's remote slot names the GUEST (its far end): id = GUEST_ID.
    const [hostRemote] = createLoopbackPair(GUEST_ID, HOST_ID);
    const peers = buildMultiplayerPeers({ localPeerId: HOST_ID, remotePeer: hostRemote });
    expect(peers).toHaveLength(2);
    expect(peers[0]!.id).toBe(HOST_ID); // freshly-built self-loop local human
    expect(peers[1]).toBe(hostRemote); // remote passed through unchanged
    expect(peers[1]!.id).toBe(GUEST_ID);
  });

  test('rejects a remote whose id collides with the local peer id', () => {
    const remote = createSelfLoopPeer(HOST_ID);
    expect(() => buildMultiplayerPeers({ localPeerId: HOST_ID, remotePeer: remote })).toThrow(
      /collides with the local peer id/,
    );
  });

  test('rejects an AiPeer in the remote slot (MP remote is a real transport)', () => {
    const noopDriver: AiDriver = {
      attach: () => {},
      onTickCommitted: () => {},
      onClose: () => {},
    };
    const aiPeer = createAiPeer('ai-remote', noopDriver);
    expect(() =>
      buildMultiplayerPeers({ localPeerId: HOST_ID, remotePeer: aiPeer as Peer }),
    ).toThrow(/not an AiPeer/);
  });
});

describe('bootstrapMultiplayerSession', () => {
  test("rejects a non-'mp' LobbyResult (softPausable would stall a live peer)", () => {
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const [remote] = createLoopbackPair(GUEST_ID, HOST_ID);
    const sim = createScenarioSim('sp-guard');
    expect(() =>
      bootstrapMultiplayerSession(
        { ...MP_RESULT, mode: 'sp' },
        { localPeerId: HOST_ID, remotePeer: remote },
        { clock, sim: sim.adapter, getSnapshot: dummySnapshot },
      ),
    ).toThrow(/mode must be 'mp'/);
  });
});

describe('firstDivergentTick (the divergence reporter)', () => {
  const mk = (...hs: { tick: number; hash: string }[]): TickHash[] =>
    hs.map((h) => ({ ...h, canonical: '' }));

  test('returns null for identical streams', () => {
    const a = mk({ tick: 0, hash: 'aa' }, { tick: 1, hash: 'bb' }, { tick: 2, hash: 'cc' });
    const b = mk({ tick: 0, hash: 'aa' }, { tick: 1, hash: 'bb' }, { tick: 2, hash: 'cc' });
    expect(firstDivergentTick(a, b)).toBeNull();
  });

  test('points at the first diverging tick', () => {
    const a = mk({ tick: 0, hash: 'aa' }, { tick: 1, hash: 'bb' }, { tick: 2, hash: 'cc' });
    const b = mk({ tick: 0, hash: 'aa' }, { tick: 1, hash: 'XX' }, { tick: 2, hash: 'cc' });
    expect(firstDivergentTick(a, b)?.tick).toBe(1);
  });

  test('flags a short stream (one client committed fewer ticks)', () => {
    const a = mk({ tick: 0, hash: 'aa' }, { tick: 1, hash: 'bb' });
    const b = mk({ tick: 0, hash: 'aa' });
    expect(firstDivergentTick(a, b)?.tick).toBe(1);
  });
});

describe('2-client MP determinism over the wire', () => {
  test('both clients commit identical per-tick hashes for a command-exchanging scenario (default input delay)', async () => {
    // No inputDelay override — MP uses the SP default
    // (DEFAULT_INPUT_DELAY).
    const { host, guest } = wireTwoClients();
    await flushMicrotasks(); // drain both clients' warmup loopback packets
    host.clock.start();
    guest.clock.start();

    const FRAMES = 20;
    await runBoth(host, guest, FRAMES, (i) => {
      // A fixed command-exchange script: the host issues on its own ticks,
      // the guest on others. Each is broadcast to BOTH gates and must commit
      // at the same target tick on both clients.
      if (i === 2) host.session.submit(galaxyCmd('build', { planetId: 'P-cha-1', n: 1 }));
      if (i === 4) guest.session.submit(galaxyCmd('route', { fleetId: 'F-mar-1', to: 'S-3' }));
      if (i === 7) host.session.submit(galaxyCmd('deploy-garrison', { planetId: 'P-cha-2' }));
      if (i === 9) guest.session.submit(galaxyCmd('build', { planetId: 'P-mar-1', n: 2 }));
    });

    host.session.stop();
    guest.session.stop();

    // Each client committed ticks 0..(FRAMES-1) — proves the gate opened every
    // frame (both peers acked every tick over the wire).
    expect(host.hashes.map((h) => h.tick)).toEqual(Array.from({ length: FRAMES }, (_, i) => i));
    expect(guest.hashes.length).toBe(host.hashes.length);

    // The crux: bit-identical state hashes, tick for tick.
    const divergence = firstDivergentTick(host.hashes, guest.hashes);
    expect(
      divergence,
      divergence
        ? `clients diverged at tick ${divergence.tick}: host=${divergence.a} guest=${divergence.b}`
        : '',
    ).toBeNull();

    // At least one committed tick actually carried exchanged commands — the
    // hashes aren't matching only because the streams were empty.
    expect(host.hashes.some((h) => h.canonical.endsWith('cmds=1'))).toBe(true);
  });

  test('exchanged commands land on the same target tick on both clients', async () => {
    // Tighter assertion on the command-exchange path: record the per-tick
    // command-count summaries on each client and require them equal. A
    // gate-timing or routing desync would shift a command to a different tick
    // on one side and trip this even if the RNG fold happened to collide.
    const { host, guest } = wireTwoClients();
    await flushMicrotasks();
    host.clock.start();
    guest.clock.start();

    await runBoth(host, guest, 16, (i) => {
      if (i === 3) host.session.submit(galaxyCmd('build', { planetId: 'P-cha-1' }));
      if (i === 3) guest.session.submit(galaxyCmd('build', { planetId: 'P-mar-1' }));
      if (i === 8) host.session.submit(galaxyCmd('time-control', { mode: '2x' }));
    });
    host.session.stop();
    guest.session.stop();

    expect(host.hashes.map((h) => h.canonical)).toEqual(guest.hashes.map((h) => h.canonical));
    // The tick where both clients submitted (issue tick 3 → commit 3 + delay)
    // must carry BOTH commands (cmds=2) on each client.
    const bothCmds = host.hashes.find((h) => h.canonical.endsWith('cmds=2'));
    expect(bothCmds).toBeDefined();
    expect(bothCmds!.tick).toBe(3 + DEFAULT_INPUT_DELAY);
  });

  test('a non-deterministic client is caught at the exact diverging tick', async () => {
    // End-to-end proof that a failure points at the diverging tick: both
    // clients run the wired pipeline identically EXCEPT the guest's sim folds
    // an extra byte at tick 6 (a stand-in for any non-deterministic sim read).
    // The command streams they exchange are identical, so the FIRST divergence
    // is exactly tick 6 — and it then propagates via the running accumulator,
    // which is why the report keys on the first mismatch.
    const DIVERGE_AT = 6;
    const { host, guest } = wireTwoClients({ guestDivergeAtTick: DIVERGE_AT });
    await flushMicrotasks();
    host.clock.start();
    guest.clock.start();

    await runBoth(host, guest, 12, (i) => {
      if (i === 1) host.session.submit(galaxyCmd('build', { planetId: 'P-cha-1' }));
    });
    host.session.stop();
    guest.session.stop();

    const divergence = firstDivergentTick(host.hashes, guest.hashes);
    expect(divergence).not.toBeNull();
    expect(divergence!.tick).toBe(DIVERGE_AT);
    // Ticks before the tamper still matched (the wire delivered them identically).
    expect(
      firstDivergentTick(host.hashes.slice(0, DIVERGE_AT), guest.hashes.slice(0, DIVERGE_AT)),
    ).toBeNull();
  });
});
