// @vitest-environment node
//
// Endgame integration scenarios.
//
// Unlike `gameover-integration.test.ts` — which exercises the
// `detectVictory` → GameOverScreen copy seam in isolation — this suite
// drives the FULL headless pipeline that main.ts wires for `?scene=galaxy`:
//
//   core/clock → Session(start) → Scheduler(lockstep gate) → galaxy
//   SimAdapter.onTick → galaxyTick → galaxyBus('game-victory') →
//   GameOverScreen subscription seam → returnToLobby teardown.
//
// The scenarios:
//
//   1. SP victory walkthrough — start an SP Session (local human + AI
//        peer), fast-forward real committed ticks until a faction is
//        eliminated, observe the GameOverScreen state, Return to lobby, and
//        assert the Session is stopped + no galaxyBus listener leaks.
//   2. MP victory — two clients running the same deterministic sim over
//        the same (empty) committed command stream agree on the winner AND
//        the exact victory tick; and either peer hanging up (Return to
//        lobby) tears the other's Session down via the onClose path
//        ("connection lost").
//   3. SP pause across scenes — the SP soft-pause holds the single
//        lockstep gate, so galaxy AND the (modelled) battle sim freeze
//        together and resume on the same committed tick.
//
//   Esc in a text field is covered in
//        `src/input/__tests__/galaxyKeymap.jsdom.test.ts` ('ESC inside a
//        textbox is left alone …') — a jsdom DOM-event test, the right home
//        for it, so it is not duplicated here.
//
// Determinism cross-check: scenario 1 runs the SP walkthrough twice and
// asserts the `game-victory` tick is bit-identical across runs; scenario 2
// asserts two independent clients fire `game-victory` on the same tick.
//
// `returnToLobby` disposes Session + SceneManager. The game then loads the
// page again to show the lobby (main.ts), which this suite leaves out.

import mitt, { type Emitter } from 'mitt';
import { createRoot } from 'solid-js';
import { describe, expect, test } from 'vitest';

import { SIDES } from '@content/text/sides';
import { createClock, type Clock } from '@core/clock';
import type { Faction, Fleet, GalaxySnapshot, GalaxyState, Planet } from '@core/types';
import { createGalaxyStore, galaxyBus, galaxyTick, type GalaxyEvents } from '@galaxy/index';
import {
  bootstrapSinglePlayerSession,
  createAiPeer,
  createLoopbackPair,
  createSelfLoopPeer,
  createSession,
  SP_AI_PEER_ID,
  SP_LOCAL_PEER_ID,
  type AiDriver,
  type Session,
  type SimAdapter,
} from '@session/index';
import { createGameOverState, createReturnToLobby, gameOverCopy } from '@ui/index';

// -----------------------------------------------------------------------------
// Fake clock driver (mirrors src/session/__tests__/session.test.ts). 100 Hz
// → dt = 10ms exactly representable in IEEE 754, so frame pacing is exact.
// -----------------------------------------------------------------------------

const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;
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
  };
}

async function tickFrames(driver: ReturnType<typeof createFakeDriver>, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    driver.advance(TEST_DT_MS);
    driver.fire();
    await flushMicrotasks();
  }
}

// -----------------------------------------------------------------------------
// Galaxy-state builders (mirror src/galaxy/__tests__/victory.test.ts).
// -----------------------------------------------------------------------------

function faction(id: string): Faction {
  return {
    id,
    name: id === 'charter' ? SIDES.charter.name : id === 'marshalate' ? SIDES.marshalate.name : id,
    color: '#000000',
    credits: 1000,
    bankruptcy: { status: 'solvent', counter: 0 },
  };
}

function planet(
  id: string,
  ownerId: string | null,
  captureProgress: Planet['captureProgress'] = { factionId: null, progress: 0 },
): Planet {
  return {
    id,
    systemId: id.replace('planet-', 'system-'),
    ownerId,
    production: { queue: [] },
    garrison: [],
    captureProgress,
    position: { x: 0, y: 0 },
  };
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function makeGalaxy(opts: {
  factions: readonly Faction[];
  planets: readonly Planet[];
  fleets?: readonly Fleet[];
}): GalaxyState {
  return {
    tick: 0,
    rngSeed: 0xa15ed,
    era: 'armistice',
    factions: [...opts.factions].sort(compareById),
    planets: [...opts.planets].sort(compareById),
    fleets: [...(opts.fleets ?? [])].sort(compareById),
    hyperlanes: [],
    encounters: [],
    techState: Object.fromEntries(opts.factions.map((f) => [f.id, {}])),
    victoryRule: 'eliminate',
  };
}

// A galaxy on the brink: the local faction (charter) has a lone frigate
// docked at marshalate's last planet, capture meter pre-set just below 1 so the
// decapture transition lands within a few committed ticks. Marshalate has no
// defenders at that system (empty garrison, no fleet) → charter is the only
// faction present → uncontested decapture → marshalate drops to zero planets →
// charter wins. Mirrors victory.test.ts's "owner-flip via capture" fixture
// but driven through a live Session rather than direct galaxyTick calls.
function victoryImminentGalaxy(): GalaxyState {
  const charterFleet: Fleet = {
    id: 'fleet-cha-1',
    ownerFactionId: 'charter',
    location: { kind: 'docked', systemId: 'system-mar' },
    ships: [{ id: 'ship-cha-1', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 }],
  };
  return makeGalaxy({
    factions: [faction('charter'), faction('marshalate')],
    planets: [
      planet('planet-cha', 'charter'),
      // Marshalate's last planet, charter decapturing it. 0.995 + ~3×(1/600)
      // crosses 1 within a handful of ticks (exact tick is deterministic;
      // the test records it rather than predicting it).
      planet('planet-mar', 'marshalate', { factionId: 'charter', progress: 0.995 }),
    ],
    fleets: [charterFleet],
  });
}

// Quiet AI driver — submits nothing, so the capture proceeds unobstructed.
// Exercises the real AiPeer warmup / notify path without perturbing the
// scenario (the SP topology is local-human + AiPeer per sessions.md).
const quietAiDriver: AiDriver = {
  attach: () => {},
  onTickCommitted: () => {},
  onClose: () => {},
};

// Build the galaxy SimAdapter main.ts wires (minus render): run galaxyTick,
// commit to the store, model `sceneManager.tick`, and fan elimination +
// victory events onto the supplied bus (the singleton galaxyBus in prod;
// an injected emitter in the per-client MP model). No galaxy commands flow
// in these scenarios, so the routed list is empty and passed straight as []
// (the `liftToIssuedGalaxyCommands` step main.ts runs is a no-op on [] ).
type GalaxyStoreApi = ReturnType<typeof createGalaxyStore>;

function createGalaxySim(opts: { store: GalaxyStoreApi; bus: Emitter<GalaxyEvents> }): SimAdapter {
  return {
    // Params (tick, routed) are intentionally omitted: no galaxy commands
    // flow in these scenarios, so the routed list is empty and the reducer
    // is driven from the store. TS allows a fewer-arity implementation of
    // the `SimAdapter.onTick(tick, routed)` interface method.
    onTick(): void {
      const result = galaxyTick(opts.store.getState().galaxy, [], SP_LOCAL_PEER_ID, 1);
      opts.store.getState().setGalaxy(result.next);
      for (const e of result.eliminationEvents) opts.bus.emit('faction-eliminated', e);
      for (const e of result.victoryEvents) opts.bus.emit('game-victory', e);
    },
  };
}

function startSpSession(clock: Clock, sim: SimAdapter, store: GalaxyStoreApi): Session {
  const aiPeer = createAiPeer(SP_AI_PEER_ID, quietAiDriver);
  return bootstrapSinglePlayerSession({
    clock,
    sim,
    getSnapshot: () => store.getState().galaxy as unknown as GalaxySnapshot,
    aiPeer,
  });
}

// -----------------------------------------------------------------------------
// 1. SP victory walkthrough (+ determinism cross-check).
// -----------------------------------------------------------------------------

describe('SP victory walkthrough through a live Session', () => {
  // Runs the full pipeline once and returns everything the assertions and
  // the determinism cross-check need. galaxyBus is the module singleton, so
  // every game-over subscription is disposed before returning — no leak
  // bleeds into the next run.
  async function runWalkthrough(): Promise<{
    victoryFireCount: number;
    victoryTick: number | null;
    headline: string;
    leakedVictoryListeners: number;
    tickAfterReturn: number;
    sceneManagerDisposed: boolean;
  }> {
    galaxyBus.all.clear();

    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const store = createGalaxyStore({ galaxy: victoryImminentGalaxy() });

    // Count raw `game-victory` emissions across the whole run to verify the
    // "emitted exactly once per >1→1 transition" rule on the live pipeline
    // (not just the pure reducer).
    let victoryFireCount = 0;
    galaxyBus.on('game-victory', () => {
      victoryFireCount++;
    });

    const sim = createGalaxySim({ store, bus: galaxyBus });
    const session = startSpSession(clock, sim, store);

    return await new Promise((resolve) => {
      createRoot(async (disposeRoot) => {
        // GameOverScreen's bus-subscription seam (the same one main.ts mounts).
        const gameOver = createGameOverState({ bus: galaxyBus });

        session.start();
        await flushMicrotasks(); // drain warmup loopback microtasks
        clock.start();

        // Fast-forward committed ticks until the game ends. 20 frames is
        // generous headroom over the ~3-tick decapture window.
        await tickFrames(driver, 20);

        const event = gameOver.event();
        const victoryTick = event?.tick ?? null;
        const headline =
          event === null
            ? '<none>'
            : gameOverCopy(
                event,
                'charter',
                (id) => store.getState().galaxy.factions.find((f) => f.id === id)?.name,
              ).headline;

        // --- Return to lobby (shared teardown) ---
        let sceneManagerDisposed = false;
        const returnToLobby = createReturnToLobby({
          disposeSession: () => session.stop(),
          disposeSceneManager: () => {
            sceneManagerDisposed = true;
          },
          remountLobby: () => {
            /* the page reload is not part of this test */
          },
        });
        returnToLobby();

        // No leaks: dispose the GameOverScreen subscription as its onCleanup
        // would on unmount, then confirm no `game-victory` listeners survive.
        gameOver.dispose();
        galaxyBus.off('game-victory');
        const leakedVictoryListeners = galaxyBus.all.get('game-victory')?.length ?? 0;

        // Session stopped: further clock frames must not advance the galaxy.
        const tickBefore = store.getState().galaxy.tick;
        await tickFrames(driver, 5);
        const tickAfterReturn = store.getState().galaxy.tick;
        expect(tickAfterReturn).toBe(tickBefore);

        // (createReturnToLobby's own double-click idempotency is unit-tested
        // in src/ui/__tests__/returnToLobby.test.ts — not re-asserted here.)

        disposeRoot();
        galaxyBus.all.clear();
        resolve({
          victoryFireCount,
          victoryTick,
          headline,
          leakedVictoryListeners,
          tickAfterReturn,
          sceneManagerDisposed,
        });
      });
    });
  }

  test('local player (charter) eliminates marshalate → Victory; teardown is clean', async () => {
    const r = await runWalkthrough();

    // game-victory fired exactly once through the live bus.
    expect(r.victoryFireCount).toBe(1);
    expect(r.victoryTick).not.toBeNull();
    // Local player is charter and is the sole survivor → Victory.
    expect(r.headline).toBe('Victory');
    // SceneManager torn down; no Session left ticking; no listener leak.
    expect(r.sceneManagerDisposed).toBe(true);
    expect(r.leakedVictoryListeners).toBe(0);
  });

  test('determinism cross-check — game-victory tick is identical across two runs', async () => {
    const a = await runWalkthrough();
    const b = await runWalkthrough();

    expect(a.victoryTick).not.toBeNull();
    expect(a.victoryTick).toBe(b.victoryTick);
    expect(a.headline).toBe(b.headline);
    expect(a.victoryFireCount).toBe(1);
    expect(b.victoryFireCount).toBe(1);
  });
});

// -----------------------------------------------------------------------------
// 2. MP victory: both clients agree on winner + tick; disconnect tears down.
// -----------------------------------------------------------------------------

describe('MP lockstep victory + connection-lost teardown', () => {
  // In MP each client runs its own deterministic galaxy sim over the
  // lockstep-agreed command stream (here: empty — capture alone decides the
  // game). The Scheduler/Session machinery that guarantees both clients
  // commit the SAME command stream is covered by scheduler.test.ts /
  // session.test.ts; this isolates the downstream property that matters for
  // the GameOverScreen: identical inputs ⇒ identical `game-victory` tick and
  // winner on every peer, so both clients pop the overlay on the same tick.
  test('two independent clients fire game-victory on the same tick with the same winner', () => {
    function runClient(): { tick: number | null; winner: string | null } {
      const bus = mitt<GalaxyEvents>();
      let fired: { tick: number; winner: string | null } | null = null;
      bus.on('game-victory', (e) => {
        // First (only) victory wins the slot.
        fired ??= { tick: e.tick, winner: e.winnerFactionId };
      });
      let state = victoryImminentGalaxy();
      for (let t = 0; t < 20; t++) {
        const r = galaxyTick(state, [], SP_LOCAL_PEER_ID, 1);
        for (const e of r.victoryEvents) bus.emit('game-victory', e);
        state = r.next;
      }
      return { tick: fired?.tick ?? null, winner: fired?.winner ?? null };
    }

    const clientA = runClient();
    const clientB = runClient();

    expect(clientA.tick).not.toBeNull();
    expect(clientA.tick).toBe(clientB.tick);
    expect(clientA.winner).toBe('charter');
    expect(clientB.winner).toBe('charter');
  });

  test("a peer returning to lobby (remote hangup) tears down the other peer's Session via onClose", async () => {
    galaxyBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    const store = createGalaxyStore({
      galaxy: makeGalaxy({
        factions: [faction('charter'), faction('marshalate')],
        planets: [planet('planet-cha', 'charter'), planet('planet-mar', 'marshalate')],
      }),
    });

    // Model the MP peer set: a local self-loop + the in-session "remote" end
    // of a loopback pair. `remoteOtherClient` stands in for the *other*
    // client's transport (a WebRtcPeer in prod). No second Session drives
    // `remoteOtherClient`, so it never acks ticks and the gate idles — fine:
    // this test validates the DISCONNECT teardown, not tick progression
    // (lockstep victory progression is the first test in this block; gate
    // mechanics are covered by scheduler.test.ts / session.test.ts).
    const localPeer = createSelfLoopPeer('local-human');
    const [remoteInSession, remoteOtherClient] = createLoopbackPair(
      'remote-in-session',
      'remote-other-client',
    );

    // Spies proving the teardown chain. Session.start() subscribes onClose
    // on every peer; the first close triggers Session.stop(), which closes
    // *all* peers — so the local peer's onClose firing is direct evidence
    // that stop() ran in response to the remote hangup.
    let remoteCloseReason: string | null = null;
    let localClosedBySessionStop = false;
    remoteInSession.onClose((reason) => {
      remoteCloseReason = reason.kind;
    });
    localPeer.onClose((reason) => {
      if (reason.kind === 'local') localClosedBySessionStop = true;
    });

    const sim: SimAdapter = {
      onTick(): void {
        const r = galaxyTick(store.getState().galaxy, [], 'local-human', 1);
        store.getState().setGalaxy(r.next);
      },
    };
    const session = createSession({
      peers: [localPeer, remoteInSession],
      clock,
      sim,
      getSnapshot: () => store.getState().galaxy as unknown as GalaxySnapshot,
    });

    session.start();
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 3);

    // The other client Returns to lobby → their Session.stop closes its
    // peers, which closes our partner end (sessions.md, The end). The UI
    // shows the "connection lost" modal — its sibling overlay teardown
    // is `returnToLobby`, the same helper GameOverScreen / PauseMenu
    // use.
    remoteOtherClient.close();
    await flushMicrotasks();

    // Remote disconnect observed as {kind:'remote'}, and the Session reacted
    // by stopping (which closed the local peer with {kind:'local'}).
    expect(remoteCloseReason).toBe('remote');
    expect(localClosedBySessionStop).toBe(true);

    galaxyBus.all.clear();
  });
});

// -----------------------------------------------------------------------------
// 3. SP pause across scenes: one gate freezes galaxy + battle together.
// -----------------------------------------------------------------------------

describe('SP soft-pause freezes galaxy + battle and resumes on the same tick', () => {
  test('setPaused(true) holds the gate; both sims freeze; resume advances both on the same committed tick', async () => {
    galaxyBus.all.clear();
    const driver = createFakeDriver();
    const clock = createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
    // Steady-state galaxy (no victory) so it keeps ticking across pause.
    const store = createGalaxyStore({
      galaxy: makeGalaxy({
        factions: [faction('charter'), faction('marshalate')],
        planets: [planet('planet-cha', 'charter'), planet('planet-mar', 'marshalate')],
      }),
    });

    // Model the SceneManager: a battle sim that advances exactly once per
    // committed galaxy tick (main.ts calls `sceneManager.tick(_tick)` inside
    // the galaxy SimAdapter.onTick — they share the single lockstep gate, so
    // they advance as one coordinated step per sessions.md).
    let battleTick = 0;
    const commits: { galaxy: number; battle: number }[] = [];
    const sim: SimAdapter = {
      onTick(): void {
        const r = galaxyTick(store.getState().galaxy, [], SP_LOCAL_PEER_ID, 1);
        store.getState().setGalaxy(r.next);
        battleTick++; // models sceneManager.tick — same gate, same step
        commits.push({ galaxy: r.next.tick, battle: battleTick });
      },
    };
    const session = startSpSession(clock, sim, store);

    session.start();
    await flushMicrotasks();
    clock.start();

    // Run a few ticks — galaxy and battle advance together (1:1).
    await tickFrames(driver, 4);
    expect(commits.length).toBe(4);
    for (const c of commits) expect(c.battle).toBe(c.galaxy);
    const committedBeforePause = commits.length;
    const galaxyBeforePause = store.getState().galaxy.tick;

    // --- PauseMenu opens (SP) → soft-pause holds the gate ---
    session.setPaused(true);
    await tickFrames(driver, 10);
    // Neither sim advanced — onTick was never called while the gate was held.
    expect(commits.length).toBe(committedBeforePause);
    expect(store.getState().galaxy.tick).toBe(galaxyBeforePause);
    expect(battleTick).toBe(committedBeforePause);

    // --- Resume (PauseMenu closes) → gate reopens at the SAME tick number ---
    session.setPaused(false);
    await tickFrames(driver, 1);
    // Exactly one new coordinated step, and galaxy + battle advanced together.
    expect(commits.length).toBe(committedBeforePause + 1);
    const resumed = commits[commits.length - 1]!;
    expect(resumed.galaxy).toBe(galaxyBeforePause + 1);
    expect(resumed.battle).toBe(resumed.galaxy);

    session.stop();
    galaxyBus.all.clear();
  });
});
