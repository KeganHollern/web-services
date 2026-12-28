// BattleScene-driven `ReplayHost` for the determinism canary. Wraps a headless
// `BattleScene` (no renderer) under a fake clock + fake schedule(): the runner
// advances exactly one Session-committed tick per `tickOne()` call.
//
// Pattern adapted from `tests/battle-determinism.test.ts`'s `createFakeDriver`
// + `tickFrames` helpers. The replay canary and that suite check the same
// invariant from two angles: the canary is the CI gate, the suite the
// unit-level regression.
//
// The BattleScene's SimAdapter ignores `_routed.battle` (there are no
// battle-scoped commands), so this host's command-stream replay is effectively
// a no-op. It is wired so that a fixture with commands works without touching
// the host.
//
// Determinism contract:
//   - Fake clock starts at `now=0` ms and advances by exactly `1000 / tickHz`
//     per `tickOne` — `accumulator >= dtMs` fires exactly once per tick
//     regardless of `setMultiplier`.
//   - `tickHz` is set to 100 to match `tests/battle-determinism.test.ts`'s
//     pattern: 10 ms per tick is exactly representable in IEEE-754.
//   - The session uses the 1-peer self-loop topology (BattleScene's
//     `LOCAL_PEER_ID = 'battle-local'`); fixture commands are submitted
//     through `session.submit` ahead of the relevant tick so the loopback
//     microtask delivers the packet before the gate runs.

import { defaultBattleSystemContext } from '@core/balance';
import type { Clock } from '@core/clock';
import { createClock } from '@core/clock';
import type { ReplayFixture, ReplayHost } from '@core/replay';
import type { BattleConfig, BattleConfigFaction, EncounterId, FactionId } from '@core/types';

import { addShipEntity, hpForClass } from '../spawn';
import { createBattleScene, type BattleScene } from '../scene';

import { hashBattleWorld } from './canonicalize';

const REPLAY_TICK_HZ = 100;
const REPLAY_DT_MS = 1000 / REPLAY_TICK_HZ;

const flushMicrotasks = (): Promise<void> => Promise.resolve();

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

// Translate a fixture's battle section into an actual `BattleConfig` +
// optional explicit-spawn injection callback. The empty-participants
// pattern (factions with `ships: []`) mirrors `emptyParticipantsConfig`
// in `tests/battle-determinism.test.ts`: BattleScene's end-condition
// machinery derives `participantFactionIds` from `BattleConfig.factions`,
// so participants must be present even when no auto-spawn is wanted.
function buildBattleConfig(fixture: ReplayFixture): {
  config: BattleConfig;
  injector: ((scene: BattleScene) => void) | null;
} {
  const battle = fixture.battle;

  if (battle.spawn.kind === 'materialize') {
    const config: BattleConfig = {
      seed: battle.battleSeed,
      factions: battle.spawn.factions,
      systemContext: defaultBattleSystemContext,
    };
    return { config, injector: null };
  }

  // Explicit-spawn: BattleConfig participants get empty ship lists; we
  // inject ships at hand-picked positions after `materializeBattle` is
  // a no-op on each empty participant.
  const participantFactions: BattleConfigFaction[] = battle.participants.map((id: FactionId) => ({
    id,
    ships: [],
  }));
  const config: BattleConfig = {
    seed: battle.battleSeed,
    factions: participantFactions,
    systemContext: defaultBattleSystemContext,
  };

  const ships = battle.spawn.ships;
  const injector = (scene: BattleScene): void => {
    for (const s of ships) {
      const max = s.hp.max;
      const current = s.hp.current;
      addShipEntity(scene.world, {
        factionId: s.factionId,
        shipClass: s.shipClass,
        position: { ...s.position },
        heading: { ...s.heading },
        velocity: s.velocity ? { ...s.velocity } : { x: 0, y: 0, z: 0 },
        hp: {
          current,
          // Defensive: if a fixture supplies hp.max=0 (treat as default),
          // fall back to the per-class default. Avoids divide-by-zero in
          // any future damage normalisation. v0 fixtures supply
          // explicit max so this branch isn't hit.
          max: max > 0 ? max : hpForClass(s.shipClass),
        },
        initialCooldownTicks: s.initialCooldownTicks ?? 0,
        shipInstanceId: s.shipInstanceId,
        shipInstanceXp: s.shipInstanceXp ?? 0,
      });
    }
  };
  return { config, injector };
}

/**
 * Construct a BattleScene-backed `ReplayHost`. Returns a Promise so
 * future hosts (galaxy + battle, or save-file load) can do async
 * bootstrap without changing the runner's API.
 */
export async function createBattleReplayHost(fixture: ReplayFixture): Promise<ReplayHost> {
  const { config, injector } = buildBattleConfig(fixture);
  const driver = createFakeDriver();
  const clock: Clock = createClock({ ...driver.deps, tickHz: REPLAY_TICK_HZ });

  const encounterId: EncounterId = fixture.battle.encounterId as EncounterId;
  const scene: BattleScene = createBattleScene({
    config,
    clock,
    encounterId,
    startedAtTick: 0,
  });
  injector?.(scene);

  // Pre-build a per-tick command index so we can submit fixture commands
  // in the right window for the gate to commit at their target tick.
  // Session warmup uses `inputDelay = 3` (DEFAULT_INPUT_DELAY): submitting
  // a command before tick T's clock fire stamps it for delivery at tick
  // T + 3. To target tick K, submit before clock fire `K - inputDelay`. No
  // fixture carries battle commands, so this is dormant bookkeeping.
  const inputDelay = 3;
  const commandsByClockTick = new Map<number, ReplayFixture['commandStream'][number][]>();
  for (const entry of fixture.commandStream) {
    if (entry.command.scope.kind === 'battle') {
      // A battle-scoped command targets the BattleScene's session; submit
      // pre-clock-fire at `tick - inputDelay`. Negative results are
      // illegal (no warmup window for that target tick) — fail loud.
      const submitAt = entry.tick - inputDelay;
      if (submitAt < 0) {
        throw new Error(
          `createBattleReplayHost: fixture "${fixture.name}" command targets tick ${entry.tick} ` +
            `which is inside the inputDelay window (${inputDelay}); earliest reachable tick is ${inputDelay}.`,
        );
      }
      let bucket = commandsByClockTick.get(submitAt);
      if (bucket === undefined) {
        bucket = [];
        commandsByClockTick.set(submitAt, bucket);
      }
      bucket.push(entry);
    }
    // Galaxy-scoped commands have no effect: the BattleScene's session
    // has no galaxy reducer.
  }

  scene.start();
  await flushMicrotasks();

  let clockTick = 0;
  let started = false;

  const tickOne = async (): Promise<void> => {
    // The Session subscribed `onClock` to the clock. We need to:
    //   1. Submit any fixture commands scheduled for this clock tick
    //      (before the clock fire so the broadcast window catches them).
    //   2. Advance the fake clock by one dtMs and fire.
    //   3. Drain microtasks so loopback delivery + scheduler.tryAdvance
    //      complete before we read the world state.
    if (!started) {
      // start() above already subscribed simCb and broadcast warmup
      // packets; first call here just begins driving.
      started = true;
    }
    const pending = commandsByClockTick.get(clockTick);
    if (pending !== undefined) {
      for (const entry of pending) {
        scene.session.submit({
          scope: entry.command.scope,
          type: entry.command.type,
          payload: entry.command.payload,
        });
      }
    }
    driver.advance(REPLAY_DT_MS);
    driver.fire();
    await flushMicrotasks();
    clockTick++;
  };

  const hashAfterTick = (canaryIndex: number): ReturnType<typeof hashBattleWorld> => {
    return hashBattleWorld(canaryIndex, scene.world);
  };

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    scene.dispose();
    clock.stop();
  };

  return { tickOne, hashAfterTick, dispose };
}

/**
 * Convenience: load + run a fixture in one call. The Node-side canary
 * test uses this; the browser-side harness can also use it once the
 * fixture has been fetched.
 */
export async function runBattleReplay(
  fixture: ReplayFixture,
): Promise<ReturnType<typeof hashBattleWorld>[]> {
  const host = await createBattleReplayHost(fixture);
  try {
    const out: ReturnType<typeof hashBattleWorld>[] = [];
    for (let t = 0; t < fixture.ticks; t++) {
      await host.tickOne();
      out.push(host.hashAfterTick(t));
    }
    return out;
  } finally {
    host.dispose();
  }
}
