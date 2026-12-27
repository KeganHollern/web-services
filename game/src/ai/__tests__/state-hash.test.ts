// @vitest-environment node
//
// State-hash golden test (ai.md).
//
// Drives a 2-peer LoopbackPeer-only Session for 600 sim ticks with the
// `sixSystem` fixture + a CommanderAiDriver on the marshalate's side. Hashes the
// final GalaxyState; asserts equality with a committed golden so any
// determinism regression on the AI hot path flips this gate before it
// reaches a real player.
//
// Topology (sessions.md, ai.md):
//   - LocalHumanPeer (`createSelfLoopPeer`) — scripted with two
//     `queue-build` commands so the human-side packet stream has
//     content; without scripted input the human peer would only ever
//     emit empty packets and we'd miss any regression that depends on
//     human-issued commands interleaving with AI commands at the
//     Scheduler's flatten step.
//   - AiPeer (`createCommanderAiPeer`) — CommanderAiDriver bound to
//     `marshalate`, cadenceK=30, perfectInfo=true, shared commander config.
//
// Driving the clock:
//   We use `clock.step()` + an explicit microtask flush between steps
//   rather than `clock.start()` + a fake-driver `setTimeout` loop. The
//   step path is the deterministic dev-panel single-tick hook from
//   `core/clock.ts` and bypasses every wall-clock pathway, which is the
//   cleanest way to advance exactly 600 ticks without timing slop.
//
// Why a custom `hashGalaxyState` lives here (and not in `@core/replay/`):
//   The battle-world canary owns its own canonicalizer in
//   `@battle/replay/canonicalize.ts` per the same layering rule that
//   keeps `core/` import-free of `galaxy/`. `@galaxy/replay/canonicalize.ts` has
//   the same recipe plus the time multiplier; this one is inlined to keep the
//   golden hash's input recipe co-located with the test that asserts it.

import { describe, expect, test } from 'vitest';

import { createClock, type Clock } from '@core/clock';
import { Fnv1a64 } from '@core/replay/hash';
import { RngStream } from '@core/rng';
import type { Fleet, GalaxySnapshot, GalaxyState, ShipInstance } from '@core/types';
import type { GalaxyCommand, IssuedGalaxyCommand } from '@galaxy/commands';
import { galaxyTick } from '@galaxy/tick';
import { createCommanderAiPeer } from '@ai/index';
import { SP_AI_PEER_ID, SP_LOCAL_PEER_ID, bootstrapSinglePlayerSession } from '@session/bootstrap';
import type { RoutedCommands, SimAdapter } from '@session/scheduler';

import { createSixSystemGalaxy } from '../__fixtures__/sixSystem';

// ai.md — fixed RNG seed for the session. The AI driver's RNG is forked
// from this stream with `ai-driver:${peerId}`, matching the
// production-bootstrap recipe in `main.ts`.
const SESSION_SEED = 0x5eed5;

// 600 sim ticks per ai.md = 20 simulated seconds at 30 Hz = ~20 AI
// evaluations (cadenceK=30). Enough for the AI to take its first dozen
// actions but small enough to keep the test under 5 s.
const TICK_COUNT = 600;

// Test clock runs at 100 Hz (dt=10ms exactly representable in IEEE 754)
// — same rationale as the session/bootstrap tests. The AI's cadenceK is
// expressed in sim ticks, not wall-clock seconds, so clock rate does
// not affect the AI's decision schedule.
const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;
const INPUT_DELAY = 2;

const flushMicrotasks = (): Promise<void> => Promise.resolve();

// Scripted human commands. Two `queue-build` orders at the charter's two
// home planets, spaced to land before / after the AI's first cadence
// fire. Picked because:
//   1. `queue-build` doesn't depend on a fleet existing at a specific
//      system, so the script is robust against AI re-routing the charter's
//      starting fleets (it can't — the script targets charter-owned
//      planets).
//   2. Two commands instead of one exercises the per-peer packet
//      ordering rule (galaxy-commands.md) inside a single packet —
//      same-tick two commands from one peer must apply in submission
//      order. A single command would skip this surface.
const SCRIPTED_HUMAN_SCRIPT: ReadonlyArray<{
  readonly atCommittedTick: number;
  readonly command: GalaxyCommand;
}> = [
  {
    atCommittedTick: 5,
    command: {
      type: 'queue-build',
      payload: {
        planetId: 'planet-00',
        shipTemplateId: 'frigate',
        quantity: 1,
        newOrderIds: ['human-build-00'],
      },
    },
  },
  {
    atCommittedTick: 5,
    command: {
      type: 'queue-build',
      payload: {
        planetId: 'planet-01',
        shipTemplateId: 'frigate',
        quantity: 1,
        newOrderIds: ['human-build-01'],
      },
    },
  },
];

// ai.md — the human's faction is charter; the AI plays marshalate.
// `peerToFaction` is the same shape main.ts uses; the SimAdapter below
// lifts wire `Command`s into `IssuedGalaxyCommand` so the galaxy reducer
// can enforce ownership preconditions.
const PEER_TO_FACTION = new Map<string, string>([
  [SP_LOCAL_PEER_ID, 'charter'],
  [SP_AI_PEER_ID, 'marshalate'],
]);

// ───────────────────────────────────────────────────────────────────────
// Hash helper — bit-stable FNV-1a 64 over the canonical GalaxyState
// surface. The recipe pins:
//   - tick / rngSeed / era / victoryRule (galaxy header)
//   - each Faction: id, credits, bankruptcy.{status, counter}
//   - each Planet: id, systemId, ownerId, captureProgress, garrison,
//                  production.queue
//   - each Fleet: id, ownerFactionId, location, ships
//   - each Hyperlane: id + endpoints (defensive — the fixture pins them
//                     but a reducer that ever rewrote them would diverge)
//   - encounters (empty in this fixture; included so a future regression
//     that spawns an encounter is caught)
// Iteration over every collection is `id`-ascending (the fixture emits
// them sorted; sorting again here is defense-in-depth against any
// reducer that ever rebuilds a collection without re-sorting).
// ───────────────────────────────────────────────────────────────────────

function hashGalaxyState(snapshot: Readonly<GalaxySnapshot>): string {
  const h = new Fnv1a64();

  h.updateInt(snapshot.tick);
  // rngSeed may be a non-integer-fitting value; route through updateNumber
  // (8-byte IEEE-754) for full-precision capture.
  h.updateNumber(snapshot.rngSeed);
  h.updateString(snapshot.era);
  h.updateString(snapshot.victoryRule);

  for (const f of sortById(snapshot.factions)) {
    h.updateByte(0x10);
    h.updateString(f.id);
    h.updateInt(f.credits);
    h.updateString(f.bankruptcy.status);
    h.updateInt(f.bankruptcy.counter);
  }

  for (const p of sortById(snapshot.planets)) {
    h.updateByte(0x20);
    h.updateString(p.id);
    h.updateString(p.systemId);
    h.updateString(p.ownerId ?? '<null>');
    h.updateNumber(p.captureProgress.progress);
    h.updateString(p.captureProgress.factionId ?? '<null>');
    h.updateInt(p.production.queue.length);
    for (const order of p.production.queue) {
      h.updateString(order.id);
      h.updateString(order.shipClass);
      h.updateInt(order.creditsPaid);
      h.updateInt(order.ticksRemaining);
      h.updateInt(order.enqueuedAtTick);
    }
    h.updateInt(p.garrison.length);
    for (const ship of sortById(p.garrison)) {
      hashShip(h, ship);
    }
  }

  for (const fleet of sortById(snapshot.fleets)) {
    h.updateByte(0x30);
    h.updateString(fleet.id);
    h.updateString(fleet.ownerFactionId);
    hashFleetLocation(h, fleet);
    h.updateInt(fleet.ships.length);
    for (const ship of sortById(fleet.ships)) {
      hashShip(h, ship);
    }
  }

  for (const lane of sortById(snapshot.hyperlanes)) {
    h.updateByte(0x40);
    h.updateString(lane.id);
    h.updateString(lane.endpointASystemId);
    h.updateString(lane.endpointBSystemId);
  }

  h.updateInt(snapshot.encounters.length);
  for (const enc of sortById(snapshot.encounters)) {
    h.updateByte(0x50);
    h.updateString(enc.id);
    h.updateString(enc.systemId);
    h.updateInt(enc.startedAtTick);
    h.updateInt(enc.battleSeed);
    h.updateInt(enc.participants.length);
    for (const p of [...enc.participants].sort()) {
      h.updateString(p);
    }
  }

  return h.digestHex();
}

function hashShip(h: Fnv1a64, ship: ShipInstance): void {
  h.updateString(ship.id);
  h.updateString(ship.shipClass);
  h.updateInt(ship.hp.current);
  h.updateInt(ship.hp.max);
  h.updateInt(ship.xp);
}

function hashFleetLocation(h: Fnv1a64, fleet: Fleet): void {
  if (fleet.location.kind === 'docked') {
    h.updateByte(0x01);
    h.updateString(fleet.location.systemId);
  } else {
    h.updateByte(0x02);
    h.updateString(fleet.location.fromSystemId);
    h.updateString(fleet.location.toSystemId);
    h.updateInt(fleet.location.transitProgress);
  }
}

function sortById<T extends { readonly id: string }>(xs: readonly T[]): T[] {
  return [...xs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ───────────────────────────────────────────────────────────────────────
// Manual clock driver. `clock.step()` fires the simCb exactly once and
// increments the tick counter; between steps we flush microtasks so any
// loopback packet broadcast inside the simCb has reached the Scheduler
// before the next step's `tryAdvance` runs.
// ───────────────────────────────────────────────────────────────────────

function createManualClock(): Clock {
  // `now` and `schedule` aren't read by `step()`, but the Clock factory
  // requires them. A stub `now` (returning 0) and a no-op `schedule`
  // keep the deps shape valid without enabling the rAF loop.
  return createClock({
    now: () => 0,
    schedule: () => {},
    tickHz: TEST_TICK_HZ,
  });
}

type RunResult = {
  readonly finalGalaxy: GalaxyState;
  readonly committedTicks: number;
};

async function runScenario(): Promise<RunResult> {
  // Suppress unused-var warnings for the dt constant — kept above so the
  // 100 Hz / 10ms rationale stays co-located with TEST_TICK_HZ.
  void TEST_DT_MS;

  const clock = createManualClock();
  let galaxy = createSixSystemGalaxy();

  const sim: SimAdapter = {
    onTick(_tick, routed: RoutedCommands): void {
      const issued: IssuedGalaxyCommand[] = [];
      for (const rc of routed.galaxy) {
        const factionId = PEER_TO_FACTION.get(rc.peerId);
        if (factionId === undefined) continue;
        issued.push({
          factionId,
          peerId: rc.peerId,
          command: {
            type: rc.command.type,
            payload: rc.command.payload,
          } as GalaxyCommand,
        });
      }
      const result = galaxyTick(galaxy, issued, SP_LOCAL_PEER_ID, 1);
      galaxy = result.next;
    },
  };

  const sessionRng = new RngStream(`session::0x${SESSION_SEED.toString(16)}`);
  const aiPeer = createCommanderAiPeer({
    peerId: SP_AI_PEER_ID,
    factionId: 'marshalate',
    cadenceK: 30,
    rng: sessionRng.fork(`ai-driver:${SP_AI_PEER_ID}`),
    perfectInfo: true,
    inputDelay: INPUT_DELAY,
  });

  const session = bootstrapSinglePlayerSession({
    clock,
    sim,
    getSnapshot: () => galaxy as GalaxySnapshot,
    aiPeer,
    inputDelay: INPUT_DELAY,
  });
  session.start();
  // Drain warmup loopback microtasks so the Scheduler buffer contains
  // every peer's tick 0..inputDelay-1 packets before the first step.
  await flushMicrotasks();

  // Track which scripted entries are still pending; submit them when the
  // most recently committed tick reaches their `atCommittedTick`. We
  // can't submit at clock-tick `T` and expect the command to commit at
  // `T` — the stamping shifts by inputDelay — but submitting before the
  // next step and having it land inside the inputDelay window is fine
  // for the canary's purposes (the script is just to keep the human
  // peer's stream non-empty).
  let scriptIdx = 0;

  let committed = 0;
  // Each `clock.step()` fires the simCb once; after the warmup drain
  // the Scheduler commits exactly one tick per step (the previous
  // step's broadcast has already become a microtask-delivered packet
  // in the Scheduler buffer by the time tryAdvance runs in this step).
  // So TICK_COUNT steps = TICK_COUNT commits. The scripted human
  // commands all target `atCommittedTick=5`, far enough ahead of
  // TICK_COUNT that the inputDelay-shift lands them on the gate well
  // before the final hash.
  for (let step = 0; step < TICK_COUNT; step++) {
    // Submit any scripted commands whose `atCommittedTick` ≤ the most
    // recently committed tick. The galaxy reducer sees them on a
    // later tick (after the inputDelay window) — but the hashing
    // assertion only depends on the final state, not the exact tick.
    while (
      scriptIdx < SCRIPTED_HUMAN_SCRIPT.length &&
      SCRIPTED_HUMAN_SCRIPT[scriptIdx]!.atCommittedTick <= committed
    ) {
      session.submit({
        scope: { kind: 'galaxy' },
        type: SCRIPTED_HUMAN_SCRIPT[scriptIdx]!.command.type,
        payload: SCRIPTED_HUMAN_SCRIPT[scriptIdx]!.command.payload,
      });
      scriptIdx++;
    }

    const before = galaxy.tick;
    clock.step();
    await flushMicrotasks();
    // Every successful step advances `galaxy.tick` by 1 (the reducer
    // increments it). If we ever fail to commit (gate stall), the
    // counter stays put — we surface that as a test failure below.
    if (galaxy.tick !== before) {
      committed = galaxy.tick;
    }
  }

  session.stop();
  return { finalGalaxy: galaxy, committedTicks: committed };
}

// ───────────────────────────────────────────────────────────────────────
// Golden hash. Captured on the first green run and committed below.
// Regenerating the golden is a load-bearing decision (docs/determinism.md): when balance / AI weights / scenario shape
// legitimately change, this constant updates in the same PR and the
// reason goes in the PR description.
//
// To regenerate: set `GOLDEN_HASH = ''` locally, run the test, copy the
// printed hash from the failure message into the constant, commit.
// ───────────────────────────────────────────────────────────────────────

// Side and era ids are part of the hash (docs/determinism.md).
const GOLDEN_HASH: string = '369bc96762ed3e67';

describe('AI determinism canary — state-hash golden', () => {
  test('600-tick sixSystem run with CommanderAiDriver matches golden hash', async () => {
    const { finalGalaxy, committedTicks } = await runScenario();

    // Sanity-floor: the gate must have actually committed every tick.
    // A short tick count would mean the Session stalled (warmup
    // misaligned, peer mid-flight, etc.) and the hash check below
    // could pass vacuously on a half-run.
    expect(committedTicks).toBe(TICK_COUNT);
    expect(finalGalaxy.tick).toBe(TICK_COUNT);

    const hash = hashGalaxyState(finalGalaxy);
    if (GOLDEN_HASH === '__CAPTURE_ON_FIRST_RUN__') {
      throw new Error(
        `state-hash golden not yet committed.\n` +
          `Captured: ${hash}\n` +
          `Replace GOLDEN_HASH in state-hash.test.ts with this value.`,
      );
    }
    expect(hash).toBe(GOLDEN_HASH);
  }, 30_000);

  test('two runs of the same scenario produce identical state hashes', async () => {
    // Negative-control complement to the golden assertion: pins that
    // two intra-process runs of the same fixture produce the same
    // hash, independent of whether the golden constant has been
    // captured yet. Catches a non-deterministic AI driver even when
    // the golden hasn't been refreshed for a recent intentional
    // balance change.
    const a = await runScenario();
    const b = await runScenario();
    expect(hashGalaxyState(a.finalGalaxy)).toBe(hashGalaxyState(b.finalGalaxy));
    expect(a.committedTicks).toBe(b.committedTicks);
  }, 30_000);
});
