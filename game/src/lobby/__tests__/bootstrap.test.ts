// Headless bootstrap tests (lobby.md, From the result to a game):
// `bootstrapSession` gets a fake peer list, and the Session ticks without the
// lobby on screen. Covers both branches: SP `new-game` (scenario factory) and
// `load-save` (persistence `loadGame`), plus the boundary-computed guest
// faction and the peer ↔ faction binding.
//
// 100 Hz tick rate (dt = 10ms, exactly representable) avoids the cumulative FP
// drift 30 Hz introduces over short runs — same rationale as session.test.ts.

import { describe, expect, test, vi } from 'vitest';
import { createClock } from '@core/clock';
import { RngStream } from '@core/rng';
import { seedArmistice } from '@core/scenarios/index';
import type { EraId, GalaxyState } from '@core/types';
import { createCommanderAiPeer } from '@ai/index';
import type { AiPeer } from '@session/aiPeer';
import { createSelfLoopPeer } from '@session/loopback';
import type { RoutedCommands, RoutedGalaxyCommand, SimAdapter } from '@session/scheduler';
import { loadGame, saveGame, type LoadResult, type SaveStore } from '@persistence/index';
import type { StoredRecord } from '@persistence/codec';
import {
  bootstrapSession,
  buildSinglePlayerPeers,
  computeGuestFaction,
  resolveFactionBinding,
  resolveLobbyGalaxy,
  SaveLoadError,
  SP_AI_PEER_ID,
  SP_LOCAL_PEER_ID,
} from '../bootstrap';
import type { LobbyResult } from '../types';

const TEST_TICK_HZ = 100;
const TEST_DT_MS = 1000 / TEST_TICK_HZ;
const TEST_INPUT_DELAY = 2;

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

function makeClock(driver: ReturnType<typeof createFakeDriver>) {
  return createClock({ ...driver.deps, tickHz: TEST_TICK_HZ });
}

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

// AI peer bound to the guest faction, with the SP id + the test's transport
// knobs. The driver enumerates candidates from the snapshot every cadence; a
// seeded galaxy gives it owned planets + credits so it always has work — which
// keeps the AI peer actively acking the gate (the whole point of asserting a
// 2-peer Session commits).
function makeAiPeer(guestFactionId: string): AiPeer {
  return createCommanderAiPeer({
    peerId: SP_AI_PEER_ID,
    factionId: guestFactionId,
    cadenceK: 1,
    rng: new RngStream('lobby-bootstrap-test'),
    perfectInfo: true,
    inputDelay: TEST_INPUT_DELAY,
  });
}

const SP_NEW_GAME: LobbyResult = {
  kind: 'new-game',
  era: 'armistice',
  hostFactionId: 'charter',
  guestFactionId: 'marshalate',
  mode: 'sp',
};

// -----------------------------------------------------------------------------
// Persistence seam — the lobby load path reads the REAL idb-backed engine.
// These tests inject an in-memory `SaveStore` (the seam `db.ts` exposes) seeded
// with real saves, so `resolveLobbyGalaxy` exercises the actual save→load
// round-trip headlessly.
// -----------------------------------------------------------------------------

function memStore(): SaveStore {
  const backing = new Map<string, StoredRecord>();
  return {
    get: (slot) => Promise.resolve(backing.get(slot)),
    list: () =>
      Promise.resolve([...backing.entries()].map(([slotId, record]) => ({ slotId, record }))),
    put: (slot, record) => {
      backing.set(slot, record);
      return Promise.resolve();
    },
    delete: (slot) => {
      backing.delete(slot);
      return Promise.resolve();
    },
  };
}

// A store holding the saves the load-save tests reference, plus a slot-scoped
// `loadGame` bound to it (the shape `resolveLobbyGalaxy`'s `deps.loadGame`
// expects):
//   - 'autosave'     charter host    · armistice
//   - 'first-stand'  marshalate host · armistice
//   - 'other-era'    charter host    · an era this build doesn't have
async function seededStore(): Promise<(slot: string) => Promise<LoadResult>> {
  const store = memStore();
  const charterHost = seedArmistice(0xb007, 'charter', 'marshalate');
  const marshalateHost = seedArmistice(0xb007, 'marshalate', 'charter');
  const otherEra: GalaxyState = { ...charterHost, era: 'other-era' as EraId };
  await saveGame('autosave', charterHost, [], 'charter', { store });
  await saveGame('first-stand', marshalateHost, [], 'marshalate', { store });
  await saveGame('other-era', otherEra, [], 'charter', { store });
  return (slot: string): Promise<LoadResult> => loadGame(slot, { store });
}

describe('computeGuestFaction (lobby.md — guest computed at the boundary)', () => {
  test('charter ⇒ marshalate and marshalate ⇒ charter', () => {
    expect(computeGuestFaction('armistice', 'charter')).toBe('marshalate');
    expect(computeGuestFaction('armistice', 'marshalate')).toBe('charter');
  });

  test('throws on an unknown era', () => {
    expect(() => computeGuestFaction('not-an-era' as never, 'charter')).toThrow(
      /not in the current build/,
    );
  });
});

describe('resolveFactionBinding (lobby.md)', () => {
  test('SP new-game binds local = host, AI = guest, host owns the gate', () => {
    const binding = resolveFactionBinding(SP_NEW_GAME);
    expect(binding.era).toBe('armistice');
    expect(binding.hostFactionId).toBe('charter');
    expect(binding.guestFactionId).toBe('marshalate');
    expect(binding.localFactionId).toBe('charter');
    expect(binding.localPeerId).toBe(SP_LOCAL_PEER_ID);
    // SP host is the local peer (galaxy-commands.md host-owns-time).
    expect(binding.hostPeerId).toBe(SP_LOCAL_PEER_ID);
    expect(binding.peerToFaction.get(SP_LOCAL_PEER_ID)).toBe('charter');
    expect(binding.peerToFaction.get(SP_AI_PEER_ID)).toBe('marshalate');
  });

  test("load-save requires the loaded era (it isn't on the result)", () => {
    const load: LobbyResult = {
      kind: 'load-save',
      slot: 'autosave',
      hostFactionId: 'charter',
      mode: 'sp',
    };
    expect(() => resolveFactionBinding(load)).toThrow(/era is required/);
    // With the loaded era supplied it binds the same way as new-game.
    const binding = resolveFactionBinding(load, { era: 'armistice' });
    expect(binding.localFactionId).toBe('charter');
    expect(binding.guestFactionId).toBe('marshalate');
  });

  // MP role-aware binding. The lockstep invariant (sessions.md): both clients
  // MUST hold the identical `{hostPeerId, guestPeerId}` pair + the same
  // `hostPeerId` (the Scheduler sorts commands by peer id), differing ONLY in
  // which side is local.
  describe('MP binding (host/guest agree on the peer pair)', () => {
    const MP_NEW_GAME: LobbyResult = {
      kind: 'new-game',
      era: 'armistice',
      hostFactionId: 'charter',
      guestFactionId: 'marshalate',
      mode: 'mp',
    };
    const HOST = 'host-ROOM01';
    const GUEST = 'guest-ROOM01';

    test('host: local = host faction, host owns time controls', () => {
      const b = resolveFactionBinding(MP_NEW_GAME, {
        mp: { role: 'host', localPeerId: HOST, remotePeerId: GUEST },
      });
      expect(b.localFactionId).toBe('charter');
      expect(b.localPeerId).toBe(HOST);
      expect(b.hostPeerId).toBe(HOST);
      expect(b.peerToFaction.get(HOST)).toBe('charter');
      expect(b.peerToFaction.get(GUEST)).toBe('marshalate');
    });

    test('guest: local = guest faction, host (remote) still owns time controls', () => {
      const b = resolveFactionBinding(MP_NEW_GAME, {
        mp: { role: 'guest', localPeerId: GUEST, remotePeerId: HOST },
      });
      expect(b.localFactionId).toBe('marshalate');
      expect(b.localPeerId).toBe(GUEST);
      // hostPeerId is the REMOTE host, so the guest's time-control bar disables.
      expect(b.hostPeerId).toBe(HOST);
      expect(b.peerToFaction.get(HOST)).toBe('charter');
      expect(b.peerToFaction.get(GUEST)).toBe('marshalate');
    });

    test('both clients derive the byte-identical peer pair + hostPeerId', () => {
      const host = resolveFactionBinding(MP_NEW_GAME, {
        mp: { role: 'host', localPeerId: HOST, remotePeerId: GUEST },
      });
      const guest = resolveFactionBinding(MP_NEW_GAME, {
        mp: { role: 'guest', localPeerId: GUEST, remotePeerId: HOST },
      });
      // The lockstep precondition: identical hostPeerId + identical peer→faction
      // map on both sides (only local* differs).
      expect(guest.hostPeerId).toBe(host.hostPeerId);
      const asObj = (m: ReadonlyMap<string, string>): Record<string, string> =>
        Object.fromEntries([...m.entries()].sort());
      expect(asObj(guest.peerToFaction)).toEqual(asObj(host.peerToFaction));
    });

    test('throws if the MP local/remote peer ids collide', () => {
      expect(() =>
        resolveFactionBinding(MP_NEW_GAME, {
          mp: { role: 'host', localPeerId: HOST, remotePeerId: HOST },
        }),
      ).toThrow(/collide/);
    });
  });
});

describe('resolveLobbyGalaxy — new-game (scenario factory, lobby.md)', () => {
  test('seeds a fresh tick-0 galaxy with the era stamped', async () => {
    const { galaxy, binding, activeBattles } = await resolveLobbyGalaxy(SP_NEW_GAME);
    expect(galaxy.tick).toBe(0);
    expect(galaxy.era).toBe('armistice');
    // A fresh galaxy has no battles in flight.
    expect(activeBattles).toEqual([]);
    // Both factions present; ownership seeded.
    expect(galaxy.factions.map((f) => f.id).sort()).toEqual(['charter', 'marshalate']);
    expect(galaxy.planets.length).toBeGreaterThan(0);
    expect(binding.guestFactionId).toBe('marshalate');
  });

  test('same seed ⇒ bit-identical galaxy (determinism)', async () => {
    const a = await resolveLobbyGalaxy(SP_NEW_GAME, { rngSeed: 123 });
    const b = await resolveLobbyGalaxy(SP_NEW_GAME, { rngSeed: 123 });
    expect(a.galaxy).toEqual(b.galaxy);
  });

  test('rejects an era this build does not have', async () => {
    const otherEra: LobbyResult = {
      kind: 'new-game',
      era: 'other-era' as EraId,
      hostFactionId: 'charter',
      guestFactionId: 'marshalate',
      mode: 'sp',
    };
    await expect(resolveLobbyGalaxy(otherEra)).rejects.toThrow(/not in this build/);
  });
});

describe('resolveLobbyGalaxy — load-save (persistence, lobby.md)', () => {
  test('forwards saved Hard difficulty to campaign bootstrap', async () => {
    const loadFn = await seededStore();
    const result: LobbyResult = {
      kind: 'load-save',
      slot: 'autosave',
      hostFactionId: 'charter',
      mode: 'sp',
    };
    const resolved = await resolveLobbyGalaxy(result, {
      loadGame: async (slot) => {
        const loaded = await loadFn(slot);
        return loaded.ok ? { ...loaded, save: { ...loaded.save, spDifficulty: 'hard' } } : loaded;
      },
    });
    expect(resolved.spDifficulty).toBe('hard');
  });
  test('goes through loadGame and substitutes nothing in the saved galaxy', async () => {
    const loadFn = await seededStore();
    const result: LobbyResult = {
      kind: 'load-save',
      slot: 'autosave',
      hostFactionId: 'charter',
      mode: 'sp',
    };
    // Spy wrapping the real (store-backed) loadGame — proves the slot is
    // forwarded AND that the galaxy comes from persistence, not the factory.
    const spy = vi.fn(loadFn);
    const { galaxy, binding } = await resolveLobbyGalaxy(result, { loadGame: spy });

    expect(spy).toHaveBeenCalledWith('autosave');
    const fromPersistence = await loadFn('autosave');
    expect(fromPersistence.ok).toBe(true);
    if (fromPersistence.ok) {
      // Substitutes nothing: the resolved galaxy is exactly the saved payload.
      expect(galaxy).toEqual(fromPersistence.save.payload);
    }
    expect(binding.era).toBe('armistice');
  });

  test('host faction OVERRIDE rebinds peers but leaves the galaxy untouched', async () => {
    // 'autosave' was saved by a charter host; this host picks marshalate. The
    // saved galaxy is unchanged — only the binding flips (lobby.md).
    const loadFn = await seededStore();
    const result: LobbyResult = {
      kind: 'load-save',
      slot: 'autosave',
      hostFactionId: 'marshalate',
      mode: 'sp',
    };
    const { galaxy, binding } = await resolveLobbyGalaxy(result, { loadGame: loadFn });
    const saved = await loadFn('autosave');
    expect(saved.ok).toBe(true);
    if (saved.ok) expect(galaxy).toEqual(saved.save.payload);
    expect(binding.localFactionId).toBe('marshalate');
    expect(binding.guestFactionId).toBe('charter');
    expect(binding.peerToFaction.get(SP_AI_PEER_ID)).toBe('charter');
  });

  test('threads saved active battles through for the host to resume', async () => {
    // A save written mid-fight carries its battle worlds in `activeBattles`;
    // `resolveLobbyGalaxy` must hand them back so `runGalaxyHost` can rehydrate
    // each into a running BattleScene (the fix for "circle on the map but no
    // live battle"). The SavedBattle's `battleSeed` must match its encounter
    // row or the loader rejects the save as corrupt.
    const store = memStore();
    const base = seedArmistice(0xb007, 'charter', 'marshalate');
    const galaxy: GalaxyState = {
      ...base,
      encounters: [
        {
          id: 'enc-1',
          systemId: 'system-00',
          participants: ['charter', 'marshalate'],
          startedAtTick: 4,
          battleSeed: 4242,
        },
      ],
    };
    const activeBattles = [
      { encounterId: 'enc-1', battleSeed: 4242, currentTick: 12, entities: [], nextEntityId: 0 },
    ];
    await saveGame('mid-battle', galaxy, activeBattles, 'charter', { store });

    const result: LobbyResult = {
      kind: 'load-save',
      slot: 'mid-battle',
      hostFactionId: 'charter',
      mode: 'sp',
    };
    const resolved = await resolveLobbyGalaxy(result, {
      loadGame: (slot) => loadGame(slot, { store }),
    });
    expect(resolved.activeBattles).toEqual(activeBattles);
  });

  test('throws on an unsupported-era save (defensive backstop)', async () => {
    const loadFn = await seededStore();
    const result: LobbyResult = {
      kind: 'load-save',
      slot: 'other-era',
      hostFactionId: 'charter',
      mode: 'sp',
    };
    await expect(resolveLobbyGalaxy(result, { loadGame: loadFn })).rejects.toThrow(
      /unsupported-era/,
    );
  });

  test('throws a SaveLoadError with the reason for a save from an older version', async () => {
    const result: LobbyResult = {
      kind: 'load-save',
      slot: 'autosave',
      hostFactionId: 'charter',
      mode: 'sp',
    };
    const failure = await resolveLobbyGalaxy(result, {
      loadGame: () => Promise.resolve({ ok: false, error: { kind: 'version-too-old' } }),
    }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(SaveLoadError);
    expect((failure as SaveLoadError).loadError.kind).toBe('version-too-old');
  });

  test('throws on a missing/corrupt slot', async () => {
    const loadFn = await seededStore();
    const result: LobbyResult = {
      kind: 'load-save',
      slot: 'does-not-exist',
      hostFactionId: 'charter',
      mode: 'sp',
    };
    await expect(resolveLobbyGalaxy(result, { loadGame: loadFn })).rejects.toThrow(/corrupt/);
  });
});

describe('buildSinglePlayerPeers (lobby.md — [LocalHumanPeer, AiPeer])', () => {
  test('produces the local self-loop peer + the AI peer, in order', () => {
    const binding = resolveFactionBinding(SP_NEW_GAME);
    const aiPeer = makeAiPeer(binding.guestFactionId);
    const peers = buildSinglePlayerPeers(binding, aiPeer);
    expect(peers).toHaveLength(2);
    expect(peers[0]!.id).toBe(SP_LOCAL_PEER_ID);
    expect(peers[1]!.id).toBe(SP_AI_PEER_ID);
    expect(peers[1]).toBe(aiPeer);
  });

  test('rejects a non-AI peer in the AI slot', () => {
    const binding = resolveFactionBinding(SP_NEW_GAME);
    const notAi = createSelfLoopPeer(SP_AI_PEER_ID);
    expect(() => buildSinglePlayerPeers(binding, notAi as never)).toThrow(/must be an AiPeer/);
  });

  test('rejects an AI peer whose id collides with the local peer', () => {
    const binding = resolveFactionBinding(SP_NEW_GAME);
    const collided = createCommanderAiPeer({
      peerId: SP_LOCAL_PEER_ID,
      factionId: 'marshalate',
      cadenceK: 1,
      rng: new RngStream('collide'),
      perfectInfo: true,
      inputDelay: TEST_INPUT_DELAY,
    });
    expect(() => buildSinglePlayerPeers(binding, collided)).toThrow(/collides with the local peer/);
  });

  test('rejects an AI peer whose id is not in the binding', () => {
    const binding = resolveFactionBinding(SP_NEW_GAME);
    const stray = createCommanderAiPeer({
      peerId: 'not-the-ai-id',
      factionId: 'marshalate',
      cadenceK: 1,
      rng: new RngStream('stray'),
      perfectInfo: true,
      inputDelay: TEST_INPUT_DELAY,
    });
    expect(() => buildSinglePlayerPeers(binding, stray)).toThrow(/not in the faction binding/);
  });
});

describe('bootstrapSession — full SP round-trip (lobby.md)', () => {
  test('new-game: 2-peer Session with AI ticks forward', async () => {
    const driver = createFakeDriver();
    const clock = makeClock(driver);

    const { galaxy, binding } = await resolveLobbyGalaxy(SP_NEW_GAME);
    const aiPeer = makeAiPeer(binding.guestFactionId);
    const peers = buildSinglePlayerPeers(binding, aiPeer);
    expect(peers).toHaveLength(2);

    const { adapter, ticks } = recordingSim();
    const session = bootstrapSession(SP_NEW_GAME, peers, {
      clock,
      sim: adapter,
      getSnapshot: () => galaxy,
      inputDelay: TEST_INPUT_DELAY,
    });

    // bootstrapSession already called start(); just drain warmup + run.
    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 8);

    // The gate only commits a tick when BOTH peers (local human + AI) have
    // acked it — so a clean 0..7 sequence proves the AI peer is participating.
    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    session.stop();
  });

  test('load-save: Session ticks over the loaded galaxy', async () => {
    const driver = createFakeDriver();
    const clock = makeClock(driver);

    const loadFn = await seededStore();
    const result: LobbyResult = {
      kind: 'load-save',
      slot: 'first-stand', // saved by a marshalate host
      hostFactionId: 'marshalate',
      mode: 'sp',
    };
    const { galaxy, binding } = await resolveLobbyGalaxy(result, { loadGame: loadFn });
    expect(binding.localFactionId).toBe('marshalate');

    const aiPeer = makeAiPeer(binding.guestFactionId);
    const peers = buildSinglePlayerPeers(binding, aiPeer);
    const { adapter, ticks } = recordingSim();
    const session = bootstrapSession(result, peers, {
      clock,
      sim: adapter,
      getSnapshot: () => galaxy,
      inputDelay: TEST_INPUT_DELAY,
      startTick: galaxy.tick,
    });

    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 5);

    expect(ticks.map((t) => t.tick)).toEqual([0, 1, 2, 3, 4]);
    session.stop();
  });

  test('SP session is soft-pausable (freezes the gate, then resumes)', async () => {
    const driver = createFakeDriver();
    const clock = makeClock(driver);
    const { galaxy, binding } = await resolveLobbyGalaxy(SP_NEW_GAME);
    const peers = buildSinglePlayerPeers(binding, makeAiPeer(binding.guestFactionId));
    const { adapter, ticks } = recordingSim();
    const session = bootstrapSession(SP_NEW_GAME, peers, {
      clock,
      sim: adapter,
      getSnapshot: () => galaxy,
      inputDelay: TEST_INPUT_DELAY,
    });

    await flushMicrotasks();
    clock.start();
    await tickFrames(driver, 3);
    const committedBeforePause = ticks.length;
    expect(committedBeforePause).toBeGreaterThan(0);

    // mode 'sp' ⇒ softPausable: holding the gate freezes the sim.
    session.setPaused(true);
    await tickFrames(driver, 4);
    expect(ticks.length).toBe(committedBeforePause);

    session.setPaused(false);
    await tickFrames(driver, 3);
    expect(ticks.length).toBeGreaterThan(committedBeforePause);
    session.stop();
  });
});
