// Headless driving rig for the cross-browser galaxy determinism canary.
//
// Shared by BOTH the Node-side test (tests/replay/galaxy-canary.browser.test.ts
// computes the Node hash list here) AND the browser harness
// (tests/replay/galaxy-canary-harness.ts runs the same code under Playwright).
// Living in one place is the whole point: the bytes that run in Node, Chromium,
// and Firefox are the same module, so a divergence can only come from the
// engine, never from two copies of the rig drifting apart.
//
// It runs ONE `GalaxyReplayFixture` through two session topologies:
//
//   runLoopbackAiVehicle — sessions.md single-player: [LocalHumanPeer
//     (self-loop), AiPeer(CommanderAiDriver)] via `bootstrapSinglePlayerSession`.
//     Charter is the local human (scripted); marshalate is the AI. This is the
//     AI-participation vehicle (ai.md).
//
//   runWebRtcVehicle — sessions.md multiplayer: two clients, each
//     [LocalHumanPeer(self-loop), WebRtcPeer(remote)], linked by a
//     fake-but-faithful RTCDataChannel pair. Charter = host human, marshalate =
//     guest human. Drives the real `createWebRtcPeer` wire path (send →
//     ArrayBuffer → onmessage → Uint8Array) with no ICE stack — same posture as
//     the round-trip test and net/__tests__/peer.test.ts.
//
// Both vehicles wire the REAL `galaxyTick` reducer behind the `SimAdapter` (the
// exact seam main.ts uses) and hash the committed GalaxyState every tick via
// `@galaxy/replay`'s `hashGalaxyState`. Each emits exactly `fixture.frames`
// per-tick `TickHash`es; the caller compares them across engines.
//
// Determinism: the loopback vehicle drives `clock.step()` (the dev-panel
// single-tick hook — no wall-clock); the WebRtc vehicle drives a fake clock
// (now=0, manual advance) exactly like tests/mp-galaxy-command-roundtrip.test.ts.
// Neither touches `clock.setMultiplier` — a `time-control` command only moves the
// reducer-level multiplier, which is threaded into the next `galaxyTick` and
// folded into the hash so the command is observable without perturbing the manual
// stepping.

import { createClock, type Clock, type SpeedMultiplier } from '@core/clock';
import { RngStream } from '@core/rng';
import type { TickHash } from '@core/replay/hash';
import type { FactionId, GalaxyState, GalaxySnapshot } from '@core/types';
import {
  GALAXY_REPLAY_INITIAL_MULTIPLIER,
  hashGalaxyState,
  validateGalaxyReplayFixture,
  type GalaxyReplayCommand,
  type GalaxyReplayFixture,
} from '@galaxy/replay';
import type { GalaxyCommand, IssuedGalaxyCommand, PeerId } from '@galaxy/commands';
import { galaxyTick } from '@galaxy/tick';
import { createCommanderAiPeer } from '@ai/index';
import { SP_AI_PEER_ID, SP_LOCAL_PEER_ID, bootstrapSinglePlayerSession } from '@session/bootstrap';
import { createSelfLoopPeer } from '@session/loopback';
import type { Peer } from '@session/peer';
import type { RoutedCommands, SimAdapter } from '@session/scheduler';
import { createSession, type LocalCommand } from '@session/session';
import { createWebRtcPeer } from '@net/webrtcPeer';

// Test clock at 100 Hz: 10 ms per tick is exactly representable in IEEE-754, so
// the accumulator fires exactly once per `advance(dtMs)`/`step()` with no
// timing slop (same as in the AI state-hash and command round-trip tests). The
// AI's cadence is in sim ticks, not wall-clock, so the rate is immaterial to
// it.
const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;

const flushMicrotasks = (): Promise<void> => Promise.resolve();

// ───────────────────────────────────────────────────────────────────────────
// Shared helpers
// ───────────────────────────────────────────────────────────────────────────

// Deep-clone the embedded initial state so each session (and each WebRtc
// client) owns its own mutable starting object. `structuredClone` is a Node 18+
// and browser global; the galaxy reducer is value-immutable so this is belt-
// and-braces against accidental cross-session aliasing.
function cloneInitialState(fixture: GalaxyReplayFixture): GalaxyState {
  return structuredClone(fixture.initialState) as GalaxyState;
}

// Lift each peer-attributed wire `Command` to an `IssuedGalaxyCommand` carrying
// `factionId` (ownership precondition, galaxy-commands.md) and `peerId`
// (host-only `time-control` auth). Body matches main.ts's
// `liftToIssuedGalaxyCommands`; walking `routed.galaxy` in order preserves the
// Scheduler's `(peerId asc, cmd-idx asc)` flatten order the reducer requires.
function liftToIssued(
  routed: RoutedCommands,
  peerToFaction: ReadonlyMap<PeerId, FactionId>,
): IssuedGalaxyCommand[] {
  const issued: IssuedGalaxyCommand[] = [];
  for (const entry of routed.galaxy) {
    const factionId = peerToFaction.get(entry.peerId);
    if (factionId === undefined) continue;
    issued.push({
      factionId,
      peerId: entry.peerId,
      command: {
        type: entry.command.type,
        payload: entry.command.payload,
      } as GalaxyCommand,
    });
  }
  return issued;
}

const asLocalCommand = (cmd: GalaxyCommand): LocalCommand => ({
  scope: { kind: 'galaxy' },
  type: cmd.type,
  payload: cmd.payload,
});

// A galaxy SimAdapter that runs the real reducer, threads the reducer-level
// time multiplier, and records a per-tick hash. Returned alongside the live
// `getGalaxy` getter the Session's `getSnapshot` needs (the AI reads the
// post-commit snapshot through it).
function createHashingSim(
  initial: GalaxyState,
  hostPeerId: PeerId,
  peerToFaction: ReadonlyMap<PeerId, FactionId>,
  // Optional per-tick observer of the flattened command list, called before
  // the reducer runs. Used by the loopback vehicle to count AI-attributed
  // commands so "the AI actually participated" is verifiable, not assumed.
  tap?: (routed: RoutedCommands) => void,
): {
  readonly sim: SimAdapter;
  readonly hashes: TickHash[];
  getGalaxy(): GalaxyState;
} {
  let galaxy = initial;
  let multiplier: SpeedMultiplier = GALAXY_REPLAY_INITIAL_MULTIPLIER;
  const hashes: TickHash[] = [];

  const sim: SimAdapter = {
    onTick(tick: number, routed: RoutedCommands): void {
      tap?.(routed);
      const issued = liftToIssued(routed, peerToFaction);
      const result = galaxyTick(galaxy, issued, hostPeerId, multiplier);
      galaxy = result.next;
      if (result.appliedTimeMultiplier !== null) {
        multiplier = result.appliedTimeMultiplier;
      }
      hashes.push(
        hashGalaxyState(tick, galaxy, {
          multiplier,
          commandCount: routed.galaxy.length,
        }),
      );
    },
  };

  return { sim, hashes, getGalaxy: () => galaxy };
}

// Index a command stream by clock frame for O(1) per-frame lookup.
function indexByFrame(stream: readonly GalaxyReplayCommand[]): Map<number, GalaxyReplayCommand[]> {
  const byFrame = new Map<number, GalaxyReplayCommand[]>();
  for (const entry of stream) {
    let bucket = byFrame.get(entry.atFrame);
    if (bucket === undefined) {
      bucket = [];
      byFrame.set(entry.atFrame, bucket);
    }
    bucket.push(entry);
  }
  return byFrame;
}

// ───────────────────────────────────────────────────────────────────────────
// Vehicle 1 — LoopbackPeer-only single-player session with an AI peer.
// ───────────────────────────────────────────────────────────────────────────

export type LoopbackAiVehicleResult = {
  readonly hashes: readonly TickHash[];
  // How many galaxy commands the AI peer contributed across the run. The
  // cross-browser canary only needs `hashes`; the Node fast test asserts this
  // is > 0 so a regression that silences the AI can't make the AI-determinism
  // assertion pass on a degenerate (AI-did-nothing) run.
  readonly aiCommandCount: number;
};

export async function runLoopbackAiVehicleDetailed(
  fixture: GalaxyReplayFixture,
): Promise<LoopbackAiVehicleResult> {
  validateGalaxyReplayFixture(fixture);
  if (fixture.localHuman.peerId !== SP_LOCAL_PEER_ID) {
    throw new Error(
      `runLoopbackAiVehicle: fixture localHuman.peerId must be '${SP_LOCAL_PEER_ID}' ` +
        `(got '${fixture.localHuman.peerId}') — the SP bootstrap pins it.`,
    );
  }
  if (fixture.ai.peerId !== SP_AI_PEER_ID) {
    throw new Error(
      `runLoopbackAiVehicle: fixture ai.peerId must be '${SP_AI_PEER_ID}' ` +
        `(got '${fixture.ai.peerId}') — the SP bootstrap pins it.`,
    );
  }

  const inputDelay = fixture.inputDelay;
  const peerToFaction = new Map<PeerId, FactionId>([
    [fixture.localHuman.peerId, fixture.localHuman.factionId],
    [fixture.ai.peerId, fixture.ai.factionId],
  ]);

  // `clock.step()` injects exactly one tick out-of-band (core/clock.ts). The
  // stub `now`/`schedule` keep the rAF loop dormant — we drive every tick by
  // hand, identical to the state-hash test.
  const clock: Clock = createClock({
    now: () => 0,
    schedule: () => {},
    tickHz: TEST_TICK_HZ,
  });

  let aiCommandCount = 0;
  const { sim, hashes, getGalaxy } = createHashingSim(
    cloneInitialState(fixture),
    // SP host is the local human (galaxy-commands.md time-control auth).
    fixture.localHuman.peerId,
    peerToFaction,
    (routed) => {
      for (const rc of routed.galaxy) {
        if (rc.peerId === fixture.ai.peerId) aiCommandCount++;
      }
    },
  );

  const sessionRng = new RngStream(`session::0x${fixture.sessionSeed.toString(16)}`);
  const aiPeer = createCommanderAiPeer({
    peerId: fixture.ai.peerId,
    factionId: fixture.ai.factionId,
    cadenceK: fixture.ai.cadenceK,
    rng: sessionRng.fork(`ai-driver:${fixture.ai.peerId}`),
    perfectInfo: fixture.ai.perfectInfo,
    inputDelay,
  });

  const session = bootstrapSinglePlayerSession({
    clock,
    sim,
    getSnapshot: () => getGalaxy() as GalaxySnapshot,
    aiPeer,
    inputDelay,
  });
  session.start();
  // Drain warmup loopback microtasks so the Scheduler buffer holds every
  // peer's tick 0..inputDelay-1 packets before the first step.
  await flushMicrotasks();

  const charterByFrame = indexByFrame(fixture.charterCommands);

  for (let frame = 0; frame < fixture.frames; frame++) {
    for (const entry of charterByFrame.get(frame) ?? []) {
      session.submit(asLocalCommand(entry.command));
    }
    clock.step();
    await flushMicrotasks();
  }

  session.stop();
  return { hashes, aiCommandCount };
}

/** Thin wrapper returning just the per-tick hash list (the harness's need). */
export async function runLoopbackAiVehicle(
  fixture: GalaxyReplayFixture,
): Promise<readonly TickHash[]> {
  const { hashes } = await runLoopbackAiVehicleDetailed(fixture);
  return hashes;
}

// ───────────────────────────────────────────────────────────────────────────
// Vehicle 2 — WebRtcPeer-driven 2-client multiplayer session (fake DataChannel
// loopback). Returns BOTH clients' hash lists; the caller asserts host ≡ guest
// (intra-engine lockstep) and compares host across engines.
// ───────────────────────────────────────────────────────────────────────────

// Minimal faithful stand-in for an open, ordered+reliable RTCDataChannel pair.
// `send` ships the exact ArrayBuffer `createWebRtcPeer` hands it to the peer
// channel's `onmessage` on the next microtask — the same one-hop async delivery
// a real channel (and the session loopback) has. Mirrors the FakeDataChannel in
// tests/mp-galaxy-command-roundtrip.test.ts.
class FakeDataChannel {
  readyState = 'open';
  binaryType = 'blob';
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  peer: FakeDataChannel | null = null;

  send(data: ArrayBuffer): void {
    const peer = this.peer;
    queueMicrotask(() => {
      if (peer && peer.readyState === 'open') peer.onmessage?.({ data });
    });
  }

  close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    const cb = this.onclose;
    queueMicrotask(() => cb?.());
  }
}

class FakeConnection {
  connectionState = 'connected';
  onconnectionstatechange: (() => void) | null = null;
  close(): void {
    this.connectionState = 'closed';
  }
}

// Returns `[peerA(id=idA), peerB(id=idB)]` where peerA.send is delivered to
// peerB's listeners. Both ends are real `createWebRtcPeer` wrappers, so the
// WebRtcPeer wire path is the thing under test, not a bypass.
function createWebRtcPair(idA: PeerId, idB: PeerId): readonly [Peer, Peer] {
  const chA = new FakeDataChannel();
  const chB = new FakeDataChannel();
  chA.peer = chB;
  chB.peer = chA;
  const peerA = createWebRtcPeer(idA, {
    connection: new FakeConnection() as unknown as RTCPeerConnection,
    channel: chA as unknown as RTCDataChannel,
  });
  const peerB = createWebRtcPeer(idB, {
    connection: new FakeConnection() as unknown as RTCPeerConnection,
    channel: chB as unknown as RTCDataChannel,
  });
  return [peerA, peerB];
}

type FakeDriver = {
  readonly deps: { now: () => number; schedule: (cb: () => void) => void };
  advance(ms: number): void;
  fire(): void;
};

function createFakeDriver(): FakeDriver {
  let now = 0;
  let pending: (() => void) | null = null;
  return {
    deps: {
      now: () => now,
      schedule: (cb): void => {
        pending = cb;
      },
    },
    advance(ms: number): void {
      now += ms;
    },
    fire(): void {
      const cb = pending;
      pending = null;
      cb?.();
    },
  };
}

type WebRtcClient = {
  readonly clock: Clock;
  readonly driver: FakeDriver;
  readonly session: ReturnType<typeof createSession>;
  readonly hashes: TickHash[];
};

function makeWebRtcClient(
  localPeerId: PeerId,
  remotePeer: Peer,
  fixture: GalaxyReplayFixture,
  peerToFaction: ReadonlyMap<PeerId, FactionId>,
): WebRtcClient {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
  const { sim, hashes } = createHashingSim(
    cloneInitialState(fixture),
    fixture.webrtc.hostPeerId,
    peerToFaction,
  );
  const localPeer = createSelfLoopPeer(localPeerId);
  const session = createSession({
    peers: [localPeer, remotePeer],
    clock,
    sim,
    getSnapshot: () => ({}) as GalaxySnapshot, // MP has no AI peer → never read
    inputDelay: fixture.inputDelay,
    // MP topology is never soft-pausable (a held gate would desync the wire).
    softPausable: false,
  });
  return { clock, driver, session, hashes };
}

export type WebRtcVehicleResult = {
  readonly host: readonly TickHash[];
  readonly guest: readonly TickHash[];
};

export async function runWebRtcVehicle(fixture: GalaxyReplayFixture): Promise<WebRtcVehicleResult> {
  validateGalaxyReplayFixture(fixture);

  const { hostPeerId, guestPeerId } = fixture.webrtc;
  const peerToFaction = new Map<PeerId, FactionId>([
    [hostPeerId, fixture.localHuman.factionId], // charter
    [guestPeerId, fixture.ai.factionId], // marshalate (the guest human plays it here)
  ]);

  // host's remote names the guest; guest's remote names the host.
  const [hostRemote, guestRemote] = createWebRtcPair(guestPeerId, hostPeerId);
  const host = makeWebRtcClient(hostPeerId, hostRemote, fixture, peerToFaction);
  const guest = makeWebRtcClient(guestPeerId, guestRemote, fixture, peerToFaction);

  host.session.start();
  guest.session.start();
  await flushMicrotasks(); // drain both clients' warmup loopback packets

  host.clock.start();
  guest.clock.start();

  const charterByFrame = indexByFrame(fixture.charterCommands); // host
  const marshalateByFrame = indexByFrame(fixture.marshalateCommands); // guest

  for (let frame = 0; frame < fixture.frames; frame++) {
    for (const entry of charterByFrame.get(frame) ?? []) {
      host.session.submit(asLocalCommand(entry.command));
    }
    for (const entry of marshalateByFrame.get(frame) ?? []) {
      guest.session.submit(asLocalCommand(entry.command));
    }
    host.driver.advance(TEST_DT_MS);
    host.driver.fire();
    guest.driver.advance(TEST_DT_MS);
    guest.driver.fire();
    await flushMicrotasks();
  }

  host.session.stop();
  guest.session.stop();
  return { host: host.hashes, guest: guest.hashes };
}

// ───────────────────────────────────────────────────────────────────────────
// Convenience — run every vehicle once and bundle the hash lists.
// ───────────────────────────────────────────────────────────────────────────

export type AllVehicleHashes = {
  readonly loopbackAi: readonly TickHash[];
  readonly webrtcHost: readonly TickHash[];
  readonly webrtcGuest: readonly TickHash[];
};

export async function runAllVehicles(fixture: GalaxyReplayFixture): Promise<AllVehicleHashes> {
  const loopbackAi = await runLoopbackAiVehicle(fixture);
  const webrtc = await runWebRtcVehicle(fixture);
  return {
    loopbackAi,
    webrtcHost: webrtc.host,
    webrtcGuest: webrtc.guest,
  };
}
