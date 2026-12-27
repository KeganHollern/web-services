// @vitest-environment node
//
// Command-stream-identity test (ai.md).
//
// Runs the `sixSystem` fixture twice in the same Vitest process,
// captures every byte sequence emitted by the AiPeer's outer end during
// each run, and asserts the two byte streams are equal. Catches RNG-
// seeding bugs and other determinism breaks that the state-hash test
// could miss when the AI happens to converge on the same final state
// via different decision paths.
//
// Why a byte-level check rather than just decoded-command equality:
//   - The wire codec (session/encoding.ts) is `JSON.stringify` in v1;
//     two semantically-equal commands with reordered keys would
//     decode equal but encode to different bytes. Pinning byte
//     identity also pins the iteration order the AI uses when it
//     emits commands, which is part of the determinism contract
//     (determinism.md) — any reducer or driver that adds a field in a
//     different order than the doc would shift bytes and trip this gate
//     before reaching production.
//
// What we capture:
//   The AiPeer's outer end is the `Peer` interface the Session holds.
//   We subscribe via `aiPeer.onMessage(...)` BEFORE `session.start()`
//   so the warmup-window packets (the inputDelay prologue the AiPeer
//   emits at construction time) land in our capture buffer.
//
// Determinism contract reminders:
//   - The AI's only clock is `onTickCommitted`.
//   - All randomness flows through the RNG forked from the session
//     seed. If a driver implementation ever reaches for `Math.random`,
//     two intra-process runs will diverge on the first cadence fire
//     where cadence jitter consults the RNG — and this
//     test fails. That's the point.

import { describe, expect, test } from 'vitest';

import { createClock, type Clock } from '@core/clock';
import { RngStream } from '@core/rng';
import type { GalaxySnapshot, GalaxyState } from '@core/types';
import type { GalaxyCommand, IssuedGalaxyCommand } from '@galaxy/commands';
import { galaxyTick } from '@galaxy/tick';
import { createCommanderAiPeer } from '@ai/index';
import { SP_AI_PEER_ID, SP_LOCAL_PEER_ID, bootstrapSinglePlayerSession } from '@session/bootstrap';
import type { RoutedCommands, SimAdapter } from '@session/scheduler';

import { createSixSystemGalaxy } from '../__fixtures__/sixSystem';

const SESSION_SEED = 0x5eed5;
const TICK_COUNT = 600;
const TEST_TICK_HZ = 100;
const INPUT_DELAY = 2;

const flushMicrotasks = (): Promise<void> => Promise.resolve();

// Shared peer-to-faction map (matches state-hash.test.ts and main.ts).
const PEER_TO_FACTION = new Map<string, string>([
  [SP_LOCAL_PEER_ID, 'charter'],
  [SP_AI_PEER_ID, 'marshalate'],
]);

function createManualClock(): Clock {
  return createClock({
    now: () => 0,
    schedule: () => {},
    tickHz: TEST_TICK_HZ,
  });
}

// Returns one Uint8Array per packet emitted on the AiPeer's outer end,
// in emission order. The warmup-prologue packets (inputDelay empty
// packets at construction time) are part of this stream — they're part
// of the determinism surface, so including them here means a regression
// that shifts the warmup window also flips the gate.
async function captureAiOutputStream(): Promise<readonly Uint8Array[]> {
  const clock = createManualClock();
  let galaxy: GalaxyState = createSixSystemGalaxy();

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

  // Subscribe BEFORE start() so we capture the warmup prologue. The
  // AiPeer queues its warmup packets as microtasks at construction;
  // those microtasks resolve only after the first await below, so
  // there's no race — every packet emitted by `aiPeer.send` lands in
  // an `onMessage` listener registered before the microtask drains.
  //
  // ⚠ aiPeer.onMessage subscribes to the OUTER end (Session-facing).
  // For our AiPeer, that's where outbound packets re-enter as
  // `onMessage` events because the loopback pair mirrors the inner
  // end's `send` calls (driver → inner.send → outer.onMessage). That
  // is exactly the wire shape we want to fingerprint.
  const captured: Uint8Array[] = [];
  aiPeer.onMessage((bytes) => {
    // Defensive copy: the LoopbackPeer hands the same Uint8Array
    // reference to every subscriber, and a future encoder change that
    // reuses a backing buffer could let later writes mutate earlier
    // captures. A `slice()` decouples the captured snapshot.
    captured.push(bytes.slice());
  });

  const session = bootstrapSinglePlayerSession({
    clock,
    sim,
    getSnapshot: () => galaxy as GalaxySnapshot,
    aiPeer,
    inputDelay: INPUT_DELAY,
  });
  session.start();
  await flushMicrotasks();

  // No scripted human commands here — this test fingerprints ONLY the
  // AI's output stream. The human peer broadcasts empty packets every
  // tick (an empty packet is a valid gate ack per sessions.md); the
  // AiPeer's stream is independent of the human's content as long as
  // the snapshot stays bit-identical, which it will because the
  // empty-packet human leaves the galaxy reducer's input unchanged
  // across runs.
  for (let step = 0; step < TICK_COUNT; step++) {
    clock.step();
    await flushMicrotasks();
  }

  session.stop();
  return captured;
}

describe('AI determinism canary — command-stream identity', () => {
  test('two intra-process runs emit byte-identical AiPeer output streams', async () => {
    const runA = await captureAiOutputStream();
    const runB = await captureAiOutputStream();

    // Length mismatch first — actionable failure message ("we lost N
    // packets between runs") instead of an inscrutable index out-of-
    // bounds further down. This would catch e.g. a cadence-counter
    // regression where one run fires its last AI evaluation and the
    // other doesn't.
    expect(runA.length).toBe(runB.length);

    // Stream must be non-trivial. The AiPeer emits a warmup packet for
    // each of inputDelay ticks at construction (2 packets), then one
    // packet per committed tick (600). Floor of `inputDelay + 1` is
    // generous; the realistic count is well over inputDelay + TICK_COUNT.
    expect(runA.length).toBeGreaterThanOrEqual(INPUT_DELAY + 1);

    for (let i = 0; i < runA.length; i++) {
      const a = runA[i]!;
      const b = runB[i]!;
      // Use `.toEqual` (deep equality) so a mismatch surfaces the
      // diff between the two byte arrays in the failure output.
      // `Uint8Array.prototype.toEqual` is supported by vitest's
      // structural equality.
      expect(b, `packet #${i} differs between runs`).toEqual(a);
    }
  }, 30_000);
});
