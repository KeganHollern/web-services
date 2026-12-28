// @vitest-environment node
//
// SceneManager unit tests. Two battles run at the same time as the galaxy:
// all three scenes advance their tick counters, and the music crossfades on
// view changes.
//
// What this test covers:
//   - `tick(simTick)` fans out to the galaxy + every spawned battle, in
//     `EncounterId`-ascending order, advancing each scene's tick counter.
//   - `view(target)` calls `setMusicScene` with the right music scene
//     (`'galaxy'` for the galaxy view, `'battle'` for any encounter view),
//     including the initial crossfade fired at construction.
//   - `endBattle` returns the battle's `BattleResult` (or null mid-fight),
//     disposes the underlying scene, and snaps view back to galaxy if the
//     ended battle was viewed.
//   - `dispose` reaps every running battle but leaves the galaxy alone
//     (host-owned per the module's contract).
//
// What this test does NOT cover:
//   - Encounter detection, reinforcement command routing,
//     `applyBattleResult` survivor fold-back, and real Three.js renderRoot
//     mounting against a live `WebGLRenderer` — that needs `jsdom` +
//     canvas.
//
// The test injects fake `galaxy` and `createBattle` adapters so the
// SceneManager surface is exercised without dragging Three.js scene graph
// allocation or `@audio/music`'s real Howler bus into a node-environment
// test. `viewedRoot` (a real `THREE.Group`) is still constructed — Three.js
// is node-runnable for the bits we touch (verified by the existing
// `render/__tests__/instancedShip.test.ts`).

import { describe, expect, test, vi } from 'vitest';

import type { MusicSceneId } from '@audio/music';
import { createClock } from '@core/clock';
import type { BattleConfig, BattleResult, EncounterId, FactionId } from '@core/types';
import type { LiveShipSample } from '@battle/types';

import {
  createSceneManager,
  type BattleSceneFactory,
  type ManagedBattleScene,
  type ManagedScene,
  type SceneManager,
} from '../sceneManager';

// Minimal `BattleConfig` shape. The SceneManager only reads `config.seed`
// (for the synthetic encounter id); none of the rest is touched.
function makeConfig(seed: number, factions: readonly FactionId[] = []): BattleConfig {
  return {
    seed,
    factions: factions.map((id) => ({ id, ships: [] })),
    systemContext: {
      hazards: [],
      bounds: {
        min: { x: -100, y: -100, z: -100 },
        max: { x: 100, y: 100, z: 100 },
      },
    },
  };
}

// Recording stub for `ManagedScene`. Counts tick / dispose calls and
// exposes the latest simTick observed so per-tick fan-out can be asserted.
type FakeScene = ManagedScene & {
  readonly tickCalls: number[];
  readonly disposeCount: { value: number };
  readonly renderUpdateCalls: { value: number };
};

function fakeScene(): FakeScene {
  const tickCalls: number[] = [];
  const dispose = { value: 0 };
  const renderUpdate = { value: 0 };
  return {
    tickCalls,
    disposeCount: dispose,
    renderUpdateCalls: renderUpdate,
    tick(simTick: number): void {
      tickCalls.push(simTick);
    },
    renderRoot: null,
    renderUpdate(): void {
      renderUpdate.value += 1;
    },
    getCurrentTick(): number {
      return tickCalls.length === 0 ? 0 : (tickCalls[tickCalls.length - 1] ?? 0) + 1;
    },
    dispose(): void {
      dispose.value += 1;
    },
  };
}

type FakeBattle = ManagedBattleScene & {
  readonly tickCalls: number[];
  readonly disposeCount: { value: number };
  resultRef: BattleResult | null;
  liveShipsRef: readonly LiveShipSample[];
};

function fakeBattleFactory(): {
  factory: BattleSceneFactory;
  created: Array<{ encounterId: EncounterId; battle: FakeBattle; config: BattleConfig }>;
} {
  const created: Array<{ encounterId: EncounterId; battle: FakeBattle; config: BattleConfig }> = [];
  const factory: BattleSceneFactory = (config, encounterId) => {
    const tickCalls: number[] = [];
    const dispose = { value: 0 };
    const battle: FakeBattle = {
      tickCalls,
      disposeCount: dispose,
      resultRef: null,
      liveShipsRef: [],
      tick(simTick: number): void {
        tickCalls.push(simTick);
      },
      renderRoot: null,
      getCurrentTick(): number {
        return tickCalls.length;
      },
      getResult(): BattleResult | null {
        return battle.resultRef;
      },
      sampleLiveShips(): readonly LiveShipSample[] {
        return battle.liveShipsRef;
      },
      addReinforcement(): void {
        // The SceneManager's contract doesn't drive addReinforcement on
        // its own; the reinforcement-handoff subscriber in
        // `src/galaxy/reinforcementHandoff.ts` does. Tests for that
        // flow live in
        // `src/galaxy/__tests__/reinforcementHandoff.test.ts`.
      },
      dispose(): void {
        dispose.value += 1;
      },
    };
    created.push({ encounterId, battle, config });
    return battle;
  };
  return { factory, created };
}

function makeManager(opts?: {
  setMusicScene?: (scene: MusicSceneId | null) => void;
  stayAfterEnd?: boolean;
}): {
  manager: SceneManager;
  galaxy: FakeScene;
  battles: ReturnType<typeof fakeBattleFactory>;
  setMusicScene: ReturnType<typeof vi.fn>;
} {
  const galaxy = fakeScene();
  const battles = fakeBattleFactory();
  const setMusicScene =
    opts?.setMusicScene !== undefined
      ? vi.fn(opts.setMusicScene)
      : vi.fn<(scene: MusicSceneId | null) => void>();
  // Real clock is fine — the SceneManager does not subscribe its simCb;
  // the clock is only forwarded to the (unused) BattleScene factory
  // dependency channel in this test.
  const clock = createClock({
    now: () => 0,
    schedule: () => {},
  });
  const manager = createSceneManager({
    clock,
    galaxy,
    createBattle: battles.factory,
    setMusicScene,
    stayAfterEnd: opts?.stayAfterEnd ?? false,
  });
  return { manager, galaxy, battles, setMusicScene };
}

describe('SceneManager — tick fan-out', () => {
  test('runs in Node with no DOM globals', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('spawn two battles concurrent with galaxy: all three advance their tick counters', () => {
    const { manager, galaxy, battles } = makeManager();
    const enc1 = manager.spawnBattle(makeConfig(0xa11));
    const enc2 = manager.spawnBattle(makeConfig(0xb22));

    // Drive five ticks.
    for (let t = 0; t < 5; t++) {
      manager.tick(t);
    }

    expect(galaxy.tickCalls).toEqual([0, 1, 2, 3, 4]);
    expect(battles.created).toHaveLength(2);
    const [b1, b2] = battles.created.map((entry) => entry.battle);
    expect(b1!.tickCalls).toEqual([0, 1, 2, 3, 4]);
    expect(b2!.tickCalls).toEqual([0, 1, 2, 3, 4]);
    expect(manager.getBattle(enc1)!.getCurrentTick()).toBe(5);
    expect(manager.getBattle(enc2)!.getCurrentTick()).toBe(5);
  });

  test('battles tick in EncounterId-ascending order (determinism)', () => {
    const order: string[] = [];
    const galaxy = fakeScene();
    const trackingFactory: BattleSceneFactory = (_config, encounterId) => {
      return {
        tick(): void {
          order.push(`battle:${encounterId}`);
        },
        renderRoot: null,
        getCurrentTick: () => 0,
        getResult: () => null,
        sampleLiveShips: () => [],
        addReinforcement: () => {},
        dispose: () => {},
      };
    };
    // Spawn in non-sorted-id order to prove iteration sort wins over insertion.
    const clock = createClock({ now: () => 0, schedule: () => {} });
    const manager = createSceneManager({
      clock,
      galaxy: {
        ...galaxy,
        tick: () => order.push('galaxy'),
      },
      createBattle: trackingFactory,
      setMusicScene: () => {},
    });
    manager.spawnBattle(makeConfig(1), 'zebra' as EncounterId);
    manager.spawnBattle(makeConfig(2), 'alpha' as EncounterId);
    manager.spawnBattle(makeConfig(3), 'mango' as EncounterId);

    manager.tick(0);
    expect(order).toEqual(['galaxy', 'battle:alpha', 'battle:mango', 'battle:zebra']);
  });

  test('endBattle stops a battle ticking and returns its result', () => {
    const { manager, battles } = makeManager();
    const enc1 = manager.spawnBattle(makeConfig(0xc33));
    const battle = battles.created[0]!.battle;
    const fakeResult: BattleResult = {
      encounterId: enc1,
      outcome: 'side-wiped',
      survivors: [],
      durationTicks: 0,
    };
    battle.resultRef = fakeResult;

    manager.tick(0);
    expect(battle.tickCalls).toEqual([0]);

    const returned = manager.endBattle(enc1);
    expect(returned).toBe(fakeResult);
    expect(battle.disposeCount.value).toBe(1);
    expect(manager.hasBattle(enc1)).toBe(false);

    // Subsequent ticks must not advance the disposed battle.
    manager.tick(1);
    manager.tick(2);
    expect(battle.tickCalls).toEqual([0]);
  });

  test('endBattle on a mid-fight battle returns null', () => {
    const { manager, battles } = makeManager();
    const enc = manager.spawnBattle(makeConfig(0xd44));
    battles.created[0]!.battle.resultRef = null;
    expect(manager.endBattle(enc)).toBeNull();
  });

  test('endBattle on an unknown encounter returns null without throwing', () => {
    const { manager } = makeManager();
    expect(manager.endBattle('ghost' as EncounterId)).toBeNull();
  });

  test('spawnBattle returns a synthetic, unique encounterId derived from seed', () => {
    const { manager } = makeManager();
    const a = manager.spawnBattle(makeConfig(42));
    const b = manager.spawnBattle(makeConfig(42));
    expect(a).not.toBe(b);
    expect(a.startsWith('enc-42-')).toBe(true);
    expect(b.startsWith('enc-42-')).toBe(true);
  });

  test('spawnBattle throws on a duplicate encounterId', () => {
    const { manager } = makeManager();
    manager.spawnBattle(makeConfig(1), 'dup' as EncounterId);
    expect(() => manager.spawnBattle(makeConfig(2), 'dup' as EncounterId)).toThrow(
      /already running/,
    );
  });

  test('listBattles returns ids in EncounterId-ascending order', () => {
    const { manager } = makeManager();
    manager.spawnBattle(makeConfig(1), 'zulu' as EncounterId);
    manager.spawnBattle(makeConfig(2), 'alpha' as EncounterId);
    manager.spawnBattle(makeConfig(3), 'mike' as EncounterId);
    expect(manager.listBattles()).toEqual(['alpha', 'mike', 'zulu']);
  });

  test('sampleLiveBattleShips merges every active battle keyed by ship id', () => {
    const { manager, battles } = makeManager();
    manager.spawnBattle(makeConfig(1), 'enc-a' as EncounterId);
    manager.spawnBattle(makeConfig(2), 'enc-b' as EncounterId);
    const [ba, bb] = battles.created.map((e) => e.battle);
    ba!.liveShipsRef = [{ id: 's-1', current: 30, max: 80 }];
    bb!.liveShipsRef = [{ id: 's-9', current: 70, max: 80 }];

    const out = manager.sampleLiveBattleShips();
    expect(out.encounterIds).toEqual(['enc-a', 'enc-b']);
    expect(out.ships.get('s-1')).toEqual({ current: 30, max: 80 });
    expect(out.ships.get('s-9')).toEqual({ current: 70, max: 80 });
    expect(out.ships.size).toBe(2);
  });

  test('sampleLiveBattleShips is empty when nothing is fighting', () => {
    const { manager } = makeManager();
    const out = manager.sampleLiveBattleShips();
    expect(out.encounterIds).toEqual([]);
    expect(out.ships.size).toBe(0);
  });
});

describe('SceneManager — music crossfade on view changes', () => {
  test('initial view fires setMusicScene once with the resolved music scene', () => {
    const setMusic = vi.fn<(scene: MusicSceneId | null) => void>();
    const { manager } = makeManager({ setMusicScene: setMusic });
    expect(setMusic).toHaveBeenCalledTimes(1);
    expect(setMusic).toHaveBeenCalledWith('galaxy');
    expect(manager.getViewed()).toBe('galaxy');
  });

  test('view(galaxy → battle) crossfades to battle music', () => {
    const { manager, setMusicScene } = makeManager();
    const enc = manager.spawnBattle(makeConfig(1));
    setMusicScene.mockClear();

    manager.view(enc);
    expect(setMusicScene).toHaveBeenCalledTimes(1);
    expect(setMusicScene).toHaveBeenCalledWith('battle');
    expect(manager.getViewed()).toBe(enc);
  });

  test('view(battle → galaxy) crossfades back to galaxy music', () => {
    const { manager, setMusicScene } = makeManager();
    const enc = manager.spawnBattle(makeConfig(1));
    manager.view(enc);
    setMusicScene.mockClear();

    manager.view('galaxy');
    expect(setMusicScene).toHaveBeenCalledTimes(1);
    expect(setMusicScene).toHaveBeenCalledWith('galaxy');
  });

  test('view(battle → other battle) is still "battle" music — no extra fade', () => {
    // setMusicScene itself no-ops same-target per audio/music.ts; the
    // SceneManager calls it unconditionally on view change. Both targets
    // resolve to 'battle', so the underlying adapter sees two calls but
    // the second is an internal no-op. We assert the SceneManager surface:
    // it calls setMusicScene per view change, with the right scene id.
    const { manager, setMusicScene } = makeManager();
    const enc1 = manager.spawnBattle(makeConfig(1));
    const enc2 = manager.spawnBattle(makeConfig(2));
    manager.view(enc1);
    setMusicScene.mockClear();

    manager.view(enc2);
    expect(setMusicScene).toHaveBeenCalledWith('battle');
  });

  test('same-target view is a no-op (no setMusicScene call)', () => {
    const { manager, setMusicScene } = makeManager();
    setMusicScene.mockClear();
    manager.view('galaxy'); // already viewing galaxy
    expect(setMusicScene).not.toHaveBeenCalled();
  });

  test('view on an unknown encounter throws', () => {
    const { manager } = makeManager();
    expect(() => manager.view('ghost' as EncounterId)).toThrow(/unknown encounter/);
  });

  test('endBattle on the viewed battle snaps back to galaxy and crossfades music', () => {
    const { manager, setMusicScene } = makeManager();
    const enc = manager.spawnBattle(makeConfig(1));
    manager.view(enc);
    setMusicScene.mockClear();

    manager.endBattle(enc);
    expect(manager.getViewed()).toBe('galaxy');
    expect(setMusicScene).toHaveBeenCalledWith('galaxy');
  });

  test('initialView option lets the caller boot directly into a future-spawned scope', () => {
    // The lobby boots into 'galaxy' by default; this option exists for
    // hosts that want a different initial music scene. With initialView
    // 'galaxy', the test confirms the option threads through.
    const setMusic = vi.fn<(scene: MusicSceneId | null) => void>();
    const galaxy = fakeScene();
    const clock = createClock({ now: () => 0, schedule: () => {} });
    const manager = createSceneManager({
      clock,
      galaxy,
      setMusicScene: setMusic,
      initialView: 'galaxy',
    });
    expect(setMusic).toHaveBeenCalledWith('galaxy');
    expect(manager.getViewed()).toBe('galaxy');
  });
});

describe('SceneManager — render-update fan-out', () => {
  test('renderUpdate forwards only to the currently-viewed scene', () => {
    const { manager, galaxy, battles } = makeManager();
    const enc = manager.spawnBattle(makeConfig(1));
    const battle = battles.created[0]!.battle;
    // Add a tracking renderUpdate to the battle stub.
    const battleRenderCount = { value: 0 };
    (battle as ManagedBattleScene).renderUpdate = (): void => {
      battleRenderCount.value += 1;
    };

    const fakeCamera = {} as never;
    galaxy.renderUpdateCalls.value = 0;

    // While viewing galaxy: only galaxy gets renderUpdate.
    manager.renderUpdate(fakeCamera);
    expect(galaxy.renderUpdateCalls.value).toBe(1);
    expect(battleRenderCount.value).toBe(0);

    // Switch to battle: now battle gets it.
    manager.view(enc);
    manager.renderUpdate(fakeCamera);
    expect(galaxy.renderUpdateCalls.value).toBe(1);
    expect(battleRenderCount.value).toBe(1);
  });
});

describe('SceneManager — stayAfterEnd', () => {
  const RESULT = {
    encounterId: 'enc-x' as EncounterId,
    survivors: [],
    outcome: 'mutual-destruction',
    durationTicks: 42,
  } as const satisfies BattleResult;

  function watchedToTheEnd() {
    const made = makeManager({ stayAfterEnd: true });
    const { manager, battles, setMusicScene } = made;
    const enc = manager.spawnBattle(makeConfig(1));
    const other = manager.spawnBattle(makeConfig(2));
    manager.view(enc);
    setMusicScene.mockClear();
    battles.created[0]!.battle.resultRef = RESULT;
    expect(manager.endBattle(enc)).toBe(RESULT);
    return { ...made, enc, other, battle: battles.created[0]!.battle };
  }

  test('the view stays, and the battle is over for everything else', () => {
    const { manager, enc, other, battle, setMusicScene } = watchedToTheEnd();
    expect(manager.getViewed()).toBe(enc);
    expect(manager.getViewedBattle()).toBe(battle);
    expect(setMusicScene).not.toHaveBeenCalled();
    expect(battle.disposeCount.value).toBe(0);
    expect(manager.hasBattle(enc)).toBe(false);
    expect(manager.getBattle(enc)).toBeNull();
    expect(manager.listBattles()).toEqual([other]);
    expect(manager.sampleLiveBattleShips().encounterIds).toEqual([other]);
    expect(manager.endBattle(enc)).toBeNull();
  });

  test('it is still told the time, after the running battles', () => {
    const { manager, battle, battles } = watchedToTheEnd();
    manager.tick(7);
    expect(battle.tickCalls).toEqual([7]);
    expect(battles.created[1]!.battle.tickCalls).toEqual([7]);
  });

  test('going back to the map, or to another battle, ends it for good', () => {
    for (const target of ['galaxy', 'other'] as const) {
      const { manager, battle, other, enc } = watchedToTheEnd();
      manager.view(target === 'other' ? other : 'galaxy');
      expect(battle.disposeCount.value).toBe(1);
      manager.tick(8);
      expect(battle.tickCalls).toEqual([]);
      expect(() => manager.view(enc)).toThrow(/unknown encounter/);
    }
  });

  test('dispose reaps it, once', () => {
    const { manager, battle } = watchedToTheEnd();
    manager.dispose();
    manager.dispose();
    expect(battle.disposeCount.value).toBe(1);
  });

  test('a new battle in its place sends the view to the map', () => {
    const { manager, battle, enc } = watchedToTheEnd();
    manager.spawnBattle(makeConfig(3), enc);
    expect(manager.getViewed()).toBe('galaxy');
    expect(battle.disposeCount.value).toBe(1);
    expect(manager.hasBattle(enc)).toBe(true);
  });

  test('a battle that nobody watches, or that is torn down mid-fight, is gone at once', () => {
    const { manager, battles } = makeManager({ stayAfterEnd: true });
    const unwatched = manager.spawnBattle(makeConfig(1));
    battles.created[0]!.battle.resultRef = RESULT;
    manager.endBattle(unwatched);
    expect(battles.created[0]!.battle.disposeCount.value).toBe(1);
    const midFight = manager.spawnBattle(makeConfig(2));
    manager.view(midFight);
    manager.endBattle(midFight);
    expect(battles.created[1]!.battle.disposeCount.value).toBe(1);
    expect(manager.getViewed()).toBe('galaxy');
  });
});

describe('SceneManager — dispose', () => {
  test('dispose reaps every running battle but leaves the galaxy alone', () => {
    const { manager, galaxy, battles } = makeManager();
    manager.spawnBattle(makeConfig(1));
    manager.spawnBattle(makeConfig(2));
    manager.dispose();
    expect(galaxy.disposeCount.value).toBe(0);
    for (const { battle } of battles.created) {
      expect(battle.disposeCount.value).toBe(1);
    }
  });

  test('dispose is idempotent', () => {
    const { manager, battles } = makeManager();
    manager.spawnBattle(makeConfig(1));
    manager.dispose();
    manager.dispose();
    expect(battles.created[0]!.battle.disposeCount.value).toBe(1);
  });

  test('tick after dispose is a no-op', () => {
    const { manager, galaxy } = makeManager();
    manager.dispose();
    manager.tick(0);
    expect(galaxy.tickCalls).toEqual([]);
  });

  test('spawnBattle / view after dispose throws', () => {
    const { manager } = makeManager();
    manager.dispose();
    expect(() => manager.spawnBattle(makeConfig(1))).toThrow(/disposed/);
    expect(() => manager.view('galaxy')).toThrow(/disposed/);
  });
});

describe('SceneManager — viewedRoot scene-graph mounting', () => {
  test('viewedRoot exists and is named for debuggability', () => {
    const { manager } = makeManager();
    expect(manager.viewedRoot.name).toBe('SceneManagerViewedRoot');
  });

  test('viewedRoot starts empty when galaxy has no renderRoot (headless scene)', () => {
    // Galaxy stub has `renderRoot: null` — viewedRoot stays empty.
    const { manager } = makeManager();
    expect(manager.viewedRoot.children).toHaveLength(0);
  });
});
