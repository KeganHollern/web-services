// @vitest-environment node
//
// Galaxy command set ⇄ wire round-trip + cross-client determinism.
//
// The galaxy command set is owned by docs/galaxy-commands.md (route-fleet,
// cancel-route, queue-build, cancel-build, deploy-garrison, scuttle-garrison,
// time-control) plus docs/fleets.md (split-fleet, merge-fleets, transfer-ships).
// The Command shape, the JSON wire codec, the Scheduler flatten rule, and the
// per-command reducers all already ship. This suite proves they compose
// end-to-end: that EVERY documented command type
//   1. survives `Session.submit` → JSON encode (session/encoding.ts) → peer wire
//      → decode → Scheduler flatten → galaxy reducer, and
//   2. lands a **bit-identical state mutation on both clients** of a 2-peer MP
//      session.
//
// What's NEW here vs the bootstrap test (`net/__tests__/mpBootstrap`): that test
// wires two production MP Sessions over the wire but folds a *synthetic* command
// stream into an FNV accumulator — it proves the Session/Scheduler plumbing
// delivers the same `(tick → flattened commands)` stream to both clients,
// deliberately decoupled from the evolving galaxy reducer. THIS suite closes the
// loop by wiring the REAL `galaxyTick` reducer behind the `SimAdapter` (the same
// seam main.ts uses) so the actual state mutation each command produces is
// compared bit-for-bit across the two clients. Real galaxy/battle replay
// determinism over a recorded fixture is the canary's job
// (tests/galaxy-replay.canary.test.ts, and across browsers
// tests/replay/galaxy-canary.browser.test.ts).
//
// Two transports are exercised for every check:
//   - `LoopbackPeer`     — the session-layer loopback pair (the stand-in).
//   - `WebRtcPeer`       — two real `createWebRtcPeer` instances (net/webrtcPeer)
//                          linked by a fake-but-faithful `RTCDataChannel` pair
//                          that ships bytes peer→peer on a microtask. It drives
//                          the actual WebRtcPeer wire path (send → ArrayBuffer
//                          framing → onmessage → Uint8Array) with no real
//                          ICE/WebRTC stack (same fake-cast posture as
//                          net/__tests__/peer.test.ts).
//
// The local human is always a self-loop peer (sessions.md); only the remote
// link's transport differs. Both transports deliver on a microtask, so the
// lockstep clock-stepping below (one microtask drain per frame) is identical for
// each — which is exactly the property "from the Session's point of view a
// WebRtcPeer is indistinguishable from a LoopbackPeer except latency".
//
// Determinism note on time-control: the headless harness drives ticks manually
// at a fixed cadence, so the adapter does NOT call `clock.setMultiplier` (the
// clock-pacing effect of 2×/4× is a production rAF concern). It only tracks the
// reducer-level multiplier and folds it into the per-tick hash, so a
// `time-control` command is observable cross-client without perturbing the manual
// stepping.

import { describe, expect, test } from 'vitest';

import { createClock, type Clock, type SpeedMultiplier } from '@core/clock';
import { fnv1a64Hex, type TickHash } from '@core/replay/hash';
import type {
  Faction,
  Fleet,
  FleetId,
  GalaxySnapshot,
  GalaxyState,
  Hyperlane,
  Planet,
  PlanetId,
  ShipInstance,
} from '@core/types';
import type { GalaxyCommand, IssuedGalaxyCommand, PeerId } from '@galaxy/commands';
import { galaxyTick } from '@galaxy/tick';
import { createLoopbackPair } from '@session/loopback';
import type { Peer } from '@session/peer';
import type { RoutedCommands, SimAdapter } from '@session/scheduler';
import { type LocalCommand } from '@session/session';
import type { LobbyResult } from '@lobby/types';
import { bootstrapMultiplayerSession } from '@net/mpBootstrap';
import { createWebRtcPeer } from '@net/webrtcPeer';

// -----------------------------------------------------------------------------
// Constants — peer ids + the host-authoritative MP lobby result.
// -----------------------------------------------------------------------------

// Worker-assigned peer ids (signaling.md). 'guest-…' sorts BEFORE 'host-…' in
// the Scheduler's `(peerId asc, …)` flatten order — load-bearing for the race
// test below, which asserts the lower-peer-id command is the documented winner.
const HOST_ID = 'host-MP01';
const GUEST_ID = 'guest-MP01';

// `mode: 'mp'` is what makes `bootstrapMultiplayerSession` leave the Scheduler
// non-soft-pausable (overlay-only menu, sessions.md). The faction fields are
// inert here: this suite constructs the `peerToFaction` binding the SimAdapter
// reads directly (below), independent of the lobby result.
const MP_RESULT: LobbyResult = {
  kind: 'new-game',
  era: 'armistice',
  hostFactionId: 'charter',
  guestFactionId: 'marshalate',
  mode: 'mp',
};

const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;
const flushMicrotasks = (): Promise<void> => Promise.resolve();

// The normal v1 MP binding: local human = host = charter, remote = guest =
// marshalate (lobby.md). Both clients hold the SAME map — only the
// local/remote split flips.
const NORMAL_BINDING: ReadonlyMap<PeerId, string> = new Map([
  [HOST_ID, 'charter'],
  [GUEST_ID, 'marshalate'],
]);

const dummySnapshot = (): Readonly<GalaxySnapshot> => ({}) as Readonly<GalaxySnapshot>;

const gcmd = (type: string, payload: unknown): LocalCommand => ({
  scope: { kind: 'galaxy' },
  type,
  payload,
});

// -----------------------------------------------------------------------------
// Fake WebRTC DataChannel pair — the WebRtcPeer "localhost loopback".
// -----------------------------------------------------------------------------
//
// Minimal faithful stand-in for an open, ordered+reliable `RTCDataChannel` pair.
// `send` ships the exact ArrayBuffer `createWebRtcPeer` hands it to the peer
// channel's `onmessage` on the next microtask — the same one-hop, async
// delivery a real channel (and the session loopback) has. We deliberately do
// NOT auto-propagate `close()` to the peer channel: each Session.stop() closes
// its own peers, and cross-propagation would just add ordering noise.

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

// Mirror of `createLoopbackPair(idA, idB)`: returns `[peerA(id=idA),
// peerB(id=idB)]` where `peerA.send` is delivered to `peerB`'s listeners. Both
// peers are real `createWebRtcPeer` wrappers, so the WebRtcPeer wire path is the
// thing under test, not a bypass.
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

// A transport is just "how the two clients' remote slots are linked". The
// host's remote slot names the GUEST (its far end) and vice versa — so both
// factories take `(guestId, hostId)` and return `[hostRemote, guestRemote]`.
type RemotePairFactory = (guestId: PeerId, hostId: PeerId) => readonly [Peer, Peer];

const TRANSPORTS: ReadonlyArray<{ readonly name: string; readonly makePair: RemotePairFactory }> = [
  { name: 'LoopbackPeer', makePair: (g, h) => createLoopbackPair(g, h) },
  { name: 'WebRtcPeer (fake DataChannel loopback)', makePair: (g, h) => createWebRtcPair(g, h) },
];

// -----------------------------------------------------------------------------
// Real-galaxy SimAdapter client — the seam main.ts uses, headless.
// -----------------------------------------------------------------------------

// Lift each peer-attributed wire `Command` to an `IssuedGalaxyCommand` carrying
// `factionId` (ownership precondition, galaxy-commands.md) and `peerId`
// (host-only `time-control` auth). This is the exact body of main.ts's
// `liftToIssuedGalaxyCommands`, inlined so the test stays free of main.ts's DOM
// side-effects. Walking `routed.galaxy` in order preserves the Scheduler's
// `(peerId asc, cmd-idx asc)` flatten order the reducer requires.
function liftToIssued(
  routed: RoutedCommands,
  peerToFaction: ReadonlyMap<PeerId, string>,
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

// Deterministic, key-order-independent serialization of a value (recursively
// sorts object keys). Used as the canonical-state oracle: two galaxy states are
// bit-identical iff their stable strings are equal, regardless of the property
// insertion order each client's reducers happened to produce.
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return '[' + value.map(stableStringify).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(obj)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k]))
      .join(',') +
    '}'
  );
}

type Client = {
  readonly clock: Clock;
  readonly driver: ReturnType<typeof createFakeDriver>;
  readonly session: ReturnType<typeof bootstrapMultiplayerSession>;
  readonly hashes: TickHash[];
  readonly getGalaxy: () => GalaxyState;
  readonly getMultiplier: () => SpeedMultiplier;
};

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

function makeClient(
  localPeerId: PeerId,
  remotePeer: Peer,
  peerToFaction: ReadonlyMap<PeerId, string>,
  initialGalaxy: GalaxyState,
): Client {
  const driver = createFakeDriver();
  const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });

  let galaxy = initialGalaxy;
  // Host owns time controls (galaxy-commands.md); both clients thread the same
  // hostPeerId so a non-host `time-control` would be dropped identically.
  const hostPeerId = HOST_ID;
  let multiplier: SpeedMultiplier = 1;
  const hashes: TickHash[] = [];

  const sim: SimAdapter = {
    onTick(tick: number, routed: RoutedCommands): void {
      const issued = liftToIssued(routed, peerToFaction);
      const result = galaxyTick(galaxy, issued, hostPeerId, multiplier);
      galaxy = result.next;
      // Reducer-level multiplier (clock untouched — see file header). Threaded
      // into the NEXT tick and folded into the hash so a `time-control` command
      // is cross-client observable.
      if (result.appliedTimeMultiplier !== null) {
        multiplier = result.appliedTimeMultiplier;
      }
      const canonical = stableStringify({ galaxy, multiplier });
      hashes.push({
        tick,
        hash: fnv1a64Hex(canonical),
        canonical: `commit=${tick} galaxyTick=${galaxy.tick} m=${multiplier} cmds=${routed.galaxy.length}`,
      });
    },
  };

  const session = bootstrapMultiplayerSession(
    MP_RESULT,
    { localPeerId, remotePeer },
    { clock, sim, getSnapshot: dummySnapshot },
  );

  return {
    clock,
    driver,
    session,
    hashes,
    getGalaxy: () => galaxy,
    getMultiplier: () => multiplier,
  };
}

// Build both clients over one remote-pair (the chosen transport) and start
// them. `bootstrapMultiplayerSession` calls `session.start()` internally; the
// caller drains warmup microtasks then starts the clocks.
function wireTwoClients(
  makePair: RemotePairFactory,
  peerToFaction: ReadonlyMap<PeerId, string>,
  makeGalaxy: () => GalaxyState,
): { host: Client; guest: Client } {
  const [hostRemote, guestRemote] = makePair(GUEST_ID, HOST_ID);
  const host = makeClient(HOST_ID, hostRemote, peerToFaction, makeGalaxy());
  const guest = makeClient(GUEST_ID, guestRemote, peerToFaction, makeGalaxy());
  return { host, guest };
}

// Step both clocks in lockstep. `drive(i)` runs BEFORE frame i fires, so a
// `submit` scheduled at frame i lands in that frame's broadcast.
async function runBoth(
  host: Client,
  guest: Client,
  frames: number,
  drive?: (frameIndex: number) => void,
): Promise<void> {
  await flushMicrotasks(); // drain both clients' warmup loopback packets
  host.clock.start();
  guest.clock.start();
  for (let i = 0; i < frames; i++) {
    drive?.(i);
    host.driver.advance(TEST_DT_MS);
    host.driver.fire();
    guest.driver.advance(TEST_DT_MS);
    guest.driver.fire();
    await flushMicrotasks();
  }
  host.session.stop();
  guest.session.stop();
}

// Assert the two clients committed identical per-tick state hashes. Reports the
// first divergent commit index with both canonical strings so a failure points
// at the diverging tick.
function expectClientsIdentical(host: Client, guest: Client): void {
  const a = host.hashes;
  const b = guest.hashes;
  expect(a.length).toBeGreaterThan(0);
  expect(b.length).toBe(a.length);
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.hash !== b[i]!.hash) {
      throw new Error(
        `clients diverged at commit index ${i}:\n` +
          `  host : ${a[i]!.canonical} (${a[i]!.hash})\n` +
          `  guest: ${b[i]!.canonical} (${b[i]!.hash})`,
      );
    }
  }
}

// -----------------------------------------------------------------------------
// Galaxy fixture — hand-built so every command type has a valid target and a
// checkable mutation. (Mirrors the builder style in
// galaxy/__tests__/reducerOrder.test.ts.)
// -----------------------------------------------------------------------------

function ship(id: string): ShipInstance {
  return { id, shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 };
}

function faction(id: string, credits = 100_000): Faction {
  return {
    id,
    name: id,
    color: '#000000',
    credits,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(
  id: PlanetId,
  systemId: string,
  ownerId: string | null,
  position: { x: number; y: number },
  garrison: readonly ShipInstance[] = [],
): Planet {
  return {
    id,
    systemId,
    ownerId,
    production: { queue: [] },
    garrison,
    captureProgress: { factionId: null, progress: 0 },
    position,
  };
}

function dockedFleet(
  id: FleetId,
  ownerFactionId: string,
  systemId: string,
  shipIds: readonly string[],
): Fleet {
  return {
    id,
    ownerFactionId,
    location: { kind: 'docked', systemId },
    ships: shipIds.map(ship),
  };
}

function lane(aSys: string, bSys: string): Hyperlane {
  const lo = aSys < bSys ? aSys : bSys;
  const hi = aSys < bSys ? bSys : aSys;
  return { id: `lane-${lo}-${hi}`, endpointASystemId: lo, endpointBSystemId: hi };
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// One rich fixture covering every command type. Charter (host) holds the bulk of
// the entities; the marshalate (guest) entities prove the guest→wire direction.
// Systems are spaced far apart so transits last ~400 ticks — far longer than any
// test runs, so a routed fleet stays in transit (no arrival/capture noise).
function makeFixture(): GalaxyState {
  const planets: Planet[] = [
    // Charter home — queue-build / cancel-build / deploy-garrison.
    planet('planet-cha', 'system-cha', 'charter', { x: 0, y: 0 }, [
      ship('g-cha-1'),
      ship('g-cha-2'),
    ]),
    // A second charter planet so scuttle-garrison doesn't fight deploy-garrison.
    planet('planet-cha2', 'system-cha2', 'charter', { x: 0, y: 300 }, [ship('g2-cha-1')]),
    // Unowned route destinations reachable from system-cha.
    planet('planet-dest', 'system-dest', null, { x: 200, y: 0 }),
    planet('planet-dest3', 'system-dest3', null, { x: 0, y: 200 }),
    // Marshalate home + its route destination (guest commands).
    planet('planet-mar', 'system-mar', 'marshalate', { x: 1000, y: 0 }),
    planet('planet-dest2', 'system-dest2', null, { x: 1000, y: 200 }),
  ];

  const fleets: Fleet[] = [
    dockedFleet('fleet-route', 'charter', 'system-cha', ['rt1', 'rt2', 'rt3']),
    dockedFleet('fleet-split', 'charter', 'system-cha', ['sp1', 'sp2', 'sp3']),
    dockedFleet('fleet-merge-a', 'charter', 'system-cha', ['ma1']),
    dockedFleet('fleet-merge-b', 'charter', 'system-cha', ['mb1']),
    dockedFleet('fleet-xfer-a', 'charter', 'system-cha', ['xa1', 'xa2']),
    dockedFleet('fleet-xfer-b', 'charter', 'system-cha', ['xb1']),
    dockedFleet('fleet-mar', 'marshalate', 'system-mar', ['rb1', 'rb2']),
  ];

  const hyperlanes: Hyperlane[] = [
    lane('system-cha', 'system-dest'),
    lane('system-cha', 'system-dest3'),
    lane('system-mar', 'system-dest2'),
  ];

  return {
    tick: 0,
    rngSeed: 0,
    era: 'armistice',
    factions: [faction('charter'), faction('marshalate')].sort(compareById),
    planets: [...planets].sort(compareById),
    fleets: [...fleets].sort(compareById),
    hyperlanes: [...hyperlanes].sort(compareById),
    encounters: [],
    techState: { charter: {}, marshalate: {} },
    victoryRule: 'eliminate',
  };
}

// Convenience lookups against a post-run galaxy.
const findFleet = (g: GalaxyState, id: FleetId): Fleet | undefined =>
  g.fleets.find((f) => f.id === id);
const findPlanet = (g: GalaxyState, id: PlanetId): Planet | undefined =>
  g.planets.find((p) => p.id === id);
const shipIds = (f: Fleet | undefined): string[] => (f ? f.ships.map((s) => s.id) : []);

// -----------------------------------------------------------------------------
// Per-command round-trip cases. Each issues exactly one logical command (a few
// need a one-command prerequisite), then asserts the resulting mutation.
// `assert` runs against BOTH clients' final galaxies — combined with the
// per-tick hash-equality check, this proves the mutation is real AND identical.
// -----------------------------------------------------------------------------

type CommandCase = {
  readonly name: string;
  readonly frames: number;
  readonly drive: (i: number, host: Client, guest: Client) => void;
  readonly assert: (client: Client) => void;
};

const COMMAND_CASES: readonly CommandCase[] = [
  {
    name: 'route-fleet (host/charter)',
    frames: 12,
    drive: (i, host) => {
      if (i === 2)
        host.session.submit(
          gcmd('route-fleet', { fleetIds: ['fleet-route'], destinationPlanetId: 'planet-dest' }),
        );
    },
    assert: (c) => {
      const f = findFleet(c.getGalaxy(), 'fleet-route');
      expect(f?.location.kind).toBe('transit');
      if (f?.location.kind === 'transit') expect(f.location.toSystemId).toBe('system-dest');
    },
  },
  {
    name: 'route-fleet (guest/marshalate) — proves the guest→wire direction',
    frames: 12,
    drive: (i, _host, guest) => {
      if (i === 2)
        guest.session.submit(
          gcmd('route-fleet', { fleetIds: ['fleet-mar'], destinationPlanetId: 'planet-dest2' }),
        );
    },
    assert: (c) => {
      const f = findFleet(c.getGalaxy(), 'fleet-mar');
      expect(f?.location.kind).toBe('transit');
      if (f?.location.kind === 'transit') expect(f.location.toSystemId).toBe('system-dest2');
    },
  },
  {
    name: 'cancel-route (host/charter) — route, then reverse',
    frames: 20,
    drive: (i, host) => {
      if (i === 2)
        host.session.submit(
          gcmd('route-fleet', { fleetIds: ['fleet-route'], destinationPlanetId: 'planet-dest' }),
        );
      if (i === 10) host.session.submit(gcmd('cancel-route', { fleetIds: ['fleet-route'] }));
    },
    assert: (c) => {
      const f = findFleet(c.getGalaxy(), 'fleet-route');
      expect(f?.location.kind).toBe('transit');
      // Reversed: now heading back to the original source system.
      if (f?.location.kind === 'transit') expect(f.location.toSystemId).toBe('system-cha');
    },
  },
  {
    name: 'queue-build (host/charter)',
    frames: 12,
    drive: (i, host) => {
      if (i === 2)
        host.session.submit(
          gcmd('queue-build', {
            planetId: 'planet-cha',
            shipTemplateId: 'frigate',
            quantity: 1,
            newOrderIds: ['O1'],
          }),
        );
    },
    assert: (c) => {
      const p = findPlanet(c.getGalaxy(), 'planet-cha');
      expect(p?.production.queue.map((o) => o.id)).toEqual(['O1']);
    },
  },
  {
    name: 'cancel-build (host/charter) — build two, cancel the non-head',
    frames: 20,
    drive: (i, host) => {
      if (i === 2)
        host.session.submit(
          gcmd('queue-build', {
            planetId: 'planet-cha',
            shipTemplateId: 'frigate',
            quantity: 2,
            newOrderIds: ['O1', 'O2'],
          }),
        );
      if (i === 10)
        host.session.submit(gcmd('cancel-build', { planetId: 'planet-cha', orderId: 'O2' }));
    },
    assert: (c) => {
      const p = findPlanet(c.getGalaxy(), 'planet-cha');
      // O1 (head) survives; O2 cancelled.
      expect(p?.production.queue.map((o) => o.id)).toEqual(['O1']);
    },
  },
  {
    name: 'deploy-garrison (host/charter)',
    frames: 12,
    drive: (i, host) => {
      if (i === 2)
        host.session.submit(
          gcmd('deploy-garrison', { planetId: 'planet-cha', newFleetId: 'fleet-cha-deploy' }),
        );
    },
    assert: (c) => {
      const g = c.getGalaxy();
      expect(findPlanet(g, 'planet-cha')?.garrison.length).toBe(0);
      const deployed = findFleet(g, 'fleet-cha-deploy');
      expect(deployed).toBeDefined();
      expect(deployed?.ownerFactionId).toBe('charter');
      expect(deployed?.location).toEqual({ kind: 'docked', systemId: 'system-cha' });
      expect(shipIds(deployed)).toEqual(['g-cha-1', 'g-cha-2']);
    },
  },
  {
    name: 'scuttle-garrison (host/charter)',
    frames: 12,
    drive: (i, host) => {
      if (i === 2) host.session.submit(gcmd('scuttle-garrison', { planetId: 'planet-cha2' }));
    },
    assert: (c) => {
      const g = c.getGalaxy();
      expect(findPlanet(g, 'planet-cha2')?.garrison.length).toBe(0);
      // Scuttle deletes ships outright — unlike deploy, it forms no fleet.
      expect(
        g.fleets.some((f) => f.location.kind === 'docked' && f.location.systemId === 'system-cha2'),
      ).toBe(false);
    },
  },
  {
    name: 'split-fleet (host/charter)',
    frames: 12,
    drive: (i, host) => {
      if (i === 2)
        host.session.submit(
          gcmd('split-fleet', {
            fleetId: 'fleet-split',
            takeShipIds: ['sp1'],
            newFleetId: 'fleet-cha-split',
          }),
        );
    },
    assert: (c) => {
      const g = c.getGalaxy();
      expect(shipIds(findFleet(g, 'fleet-cha-split'))).toEqual(['sp1']);
      expect(shipIds(findFleet(g, 'fleet-split'))).toEqual(['sp2', 'sp3']);
    },
  },
  {
    name: 'merge-fleets (host/charter)',
    frames: 12,
    drive: (i, host) => {
      if (i === 2)
        host.session.submit(gcmd('merge-fleets', { fleetIds: ['fleet-merge-a', 'fleet-merge-b'] }));
    },
    assert: (c) => {
      const g = c.getGalaxy();
      // Result keeps min(fleetIds) = 'fleet-merge-a'; 'fleet-merge-b' removed.
      expect(findFleet(g, 'fleet-merge-b')).toBeUndefined();
      expect(shipIds(findFleet(g, 'fleet-merge-a'))).toEqual(['ma1', 'mb1']);
    },
  },
  {
    name: 'transfer-ships (host/charter)',
    frames: 12,
    drive: (i, host) => {
      if (i === 2)
        host.session.submit(
          gcmd('transfer-ships', {
            fromFleetId: 'fleet-xfer-a',
            toFleetId: 'fleet-xfer-b',
            shipIds: ['xa1'],
          }),
        );
    },
    assert: (c) => {
      const g = c.getGalaxy();
      expect(shipIds(findFleet(g, 'fleet-xfer-a'))).toEqual(['xa2']);
      expect(shipIds(findFleet(g, 'fleet-xfer-b'))).toEqual(['xa1', 'xb1']);
    },
  },
  {
    name: 'time-control (host) — host-authorized multiplier change',
    frames: 12,
    drive: (i, host) => {
      if (i === 2) host.session.submit(gcmd('time-control', { mode: '2x' }));
    },
    assert: (c) => {
      // Galaxy state is unchanged by a pure time-control; the observable is the
      // reducer-level multiplier, which must land at 2 on BOTH clients.
      expect(c.getMultiplier()).toBe(2);
    },
  },
];

// =============================================================================
// Suite — run every check on both transports.
// =============================================================================

describe.each(TRANSPORTS)('MP galaxy-command wire round-trip over $name', ({ makePair }) => {
  describe('per-command round-trip — bit-identical mutation on both clients', () => {
    test.each(COMMAND_CASES)('$name', async ({ frames, drive, assert }) => {
      const { host, guest } = wireTwoClients(makePair, NORMAL_BINDING, makeFixture);
      await runBoth(host, guest, frames, (i) => drive(i, host, guest));

      // Both clients committed the same number of ticks and the same per-tick
      // state hash.
      expectClientsIdentical(host, guest);
      // …and the command actually mutated state — on each client independently.
      assert(host);
      assert(guest);
    });
  });

  test('smoke fixture — one of every command type from one peer; per-tick hashes match', async () => {
    const { host, guest } = wireTwoClients(makePair, NORMAL_BINDING, makeFixture);

    // The host issues at least one of every documented command type, each on a
    // dedicated entity at a distinct frame so they all apply cleanly. The guest
    // contributes a marshalate route to exercise the reverse wire direction.
    await runBoth(host, guest, 30, (i) => {
      if (i === 1)
        host.session.submit(
          gcmd('queue-build', {
            planetId: 'planet-cha',
            shipTemplateId: 'frigate',
            quantity: 2,
            newOrderIds: ['SO1', 'SO2'],
          }),
        );
      if (i === 2)
        host.session.submit(gcmd('cancel-build', { planetId: 'planet-cha', orderId: 'SO2' }));
      if (i === 3)
        host.session.submit(
          gcmd('route-fleet', { fleetIds: ['fleet-route'], destinationPlanetId: 'planet-dest' }),
        );
      if (i === 4) host.session.submit(gcmd('cancel-route', { fleetIds: ['fleet-route'] }));
      if (i === 5)
        host.session.submit(
          gcmd('deploy-garrison', { planetId: 'planet-cha', newFleetId: 'fleet-smoke-deploy' }),
        );
      if (i === 6) host.session.submit(gcmd('scuttle-garrison', { planetId: 'planet-cha2' }));
      if (i === 7)
        host.session.submit(
          gcmd('split-fleet', {
            fleetId: 'fleet-split',
            takeShipIds: ['sp1'],
            newFleetId: 'fleet-smoke-split',
          }),
        );
      if (i === 8)
        host.session.submit(gcmd('merge-fleets', { fleetIds: ['fleet-merge-a', 'fleet-merge-b'] }));
      if (i === 9)
        host.session.submit(
          gcmd('transfer-ships', {
            fromFleetId: 'fleet-xfer-a',
            toFleetId: 'fleet-xfer-b',
            shipIds: ['xa1'],
          }),
        );
      if (i === 10) host.session.submit(gcmd('time-control', { mode: '2x' }));
      if (i === 4)
        guest.session.submit(
          gcmd('route-fleet', { fleetIds: ['fleet-mar'], destinationPlanetId: 'planet-dest2' }),
        );
    });

    expectClientsIdentical(host, guest);

    // Sanity that the smoke actually exercised the pipeline, not empty packets:
    // at least one committed tick carried commands, and the mutations landed.
    expect(host.hashes.some((h) => /cmds=[1-9]/.test(h.canonical))).toBe(true);
    const g = host.getGalaxy();
    expect(findPlanet(g, 'planet-cha')?.production.queue.map((o) => o.id)).toEqual(['SO1']);
    expect(findFleet(g, 'fleet-smoke-deploy')).toBeDefined();
    expect(findFleet(g, 'fleet-smoke-split')).toBeDefined();
    expect(findFleet(g, 'fleet-merge-b')).toBeUndefined();
    expect(host.getMultiplier()).toBe(2);
  });

  test('flatten-and-sort race — (peerId asc, cmd-idx asc): last writer wins the heading', async () => {
    // Dueling routes on the same fleet, exercised over the real wire +
    // Scheduler. To make a CROSS-peer race observable we bind BOTH peers to
    // charter for this test: v1's normal binding gates each peer to its own
    // faction, so disjoint-entity commands are commutative and the ordering
    // rule isn't observable. With both peers owning `fleet-route`, both routes
    // pass the ownership check and the Scheduler's flatten order is the sole
    // tiebreak — exactly what's under test.
    const bothCharter: ReadonlyMap<PeerId, string> = new Map([
      [HOST_ID, 'charter'],
      [GUEST_ID, 'charter'],
    ]);
    const { host, guest } = wireTwoClients(makePair, bothCharter, makeFixture);

    // Both submit at the same frame ⇒ same target tick. Host routes to
    // system-dest; guest routes to system-dest3.
    await runBoth(host, guest, 12, (i) => {
      if (i === 3) {
        host.session.submit(
          gcmd('route-fleet', { fleetIds: ['fleet-route'], destinationPlanetId: 'planet-dest' }),
        );
        guest.session.submit(
          gcmd('route-fleet', { fleetIds: ['fleet-route'], destinationPlanetId: 'planet-dest3' }),
        );
      }
    });

    expectClientsIdentical(host, guest);

    // Documented winner: commands apply in (peerId asc) order. The LOWER peer
    // id launches the docked fleet first; the HIGHER peer id's command then
    // runs against the just-launched fleet. Because the route reducer runs
    // before the transit-advance pass, that fleet is still at transitProgress 0
    // (it hasn't left system-cha), so the second command re-plans the first leg
    // from the origin — the LAST writer in sort order wins the heading
    // (galaxy-commands.md, Order). GUEST_ID < HOST_ID, so HOST applies last and
    // the fleet heads to the host's destination (system-dest). Both
    // destinations are a single direct hop from system-cha.
    const winnerPeer = [HOST_ID, GUEST_ID].sort()[1];
    const expectedSystem = winnerPeer === GUEST_ID ? 'system-dest3' : 'system-dest';
    for (const c of [host, guest]) {
      const f = findFleet(c.getGalaxy(), 'fleet-route');
      expect(f?.location.kind).toBe('transit');
      if (f?.location.kind === 'transit') expect(f.location.toSystemId).toBe(expectedSystem);
    }
  });
});
