// `SceneManager` — single owner of the live `GalaxyScene` and the
// zero-or-more concurrent `BattleScene` instances spawned by encounters. A
// battle never pauses the galaxy (`docs/architecture.md`, Between the map
// and a battle), and a change of view crossfades the music
// (`docs/audio.md`).
//
// What this module owns
// ---------------------
//   - A `Map<EncounterId, ManagedBattleScene>` of currently-running
//     battles. Battles spawn via `spawnBattle(config)` and live until
//     `endBattle(encounterId)` is called or the SceneManager disposes.
//   - The single "viewed scene" pointer. `view(target)` flips the pointer,
//     swaps the attached subtree under `viewedRoot`, and crossfades music
//     (galaxy ↔ battle) via the injected `setMusicScene` adapter.
//   - A `THREE.Group` (`viewedRoot`) the host adds to its top-level
//     Three.js scene exactly once. The SceneManager attaches whichever
//     managed scene's `renderRoot` is currently viewed under this group;
//     non-viewed scenes are NOT attached, so `renderer.render(scene,
//     camera)` only walks the viewed scene's subtree.
//
// What this module does NOT own
// -----------------------------
//   - The `Clock`. Per sessions.md the `Scheduler` inside `Session` owns
//     the lockstep gate and clock subscription. The host wires
//     `Session.SimAdapter.onTick → sceneManager.tick(simTick)`; the
//     SceneManager itself does not call `clock.setSimCallback`. This
//     composes with the existing galaxy `Session` in `src/main.ts` without
//     clobbering the clock's single simCb slot. The clock dependency is
//     exposed in `SceneManagerOptions.clock` only so the default
//     battle-scene factory can hand it to `createBattleScene` for the
//     BattleScene's internal (unstarted) Session.
//   - The `GalaxyScene`. Constructed and owned by the host (or test); the
//     host passes a `ManagedScene` adapter in `SceneManagerOptions.galaxy`.
//     The host disposes its galaxy scene when it tears down the
//     SceneManager (we never call `galaxy.dispose()` ourselves — galaxy
//     lifecycle outlives any single SceneManager and shouldn't be reaped
//     here).
//   - Encounter detection, view-switcher UI, survivor fold-back via
//     `applyBattleResult`, and reinforcement routing.
//
// Tick fan-out contract
// ---------------------
// `sceneManager.tick(simTick)` advances galaxy, then every battle in
// `EncounterId`-ascending order. The sort is the determinism contract
// (`determinism.md` — no unsorted Map iteration for sim-affecting
// decisions). The galaxy goes first because its reducer detects new
// encounters: a fresh encounter can spawn its battle before anything later
// in this tick.
//
// Music crossfade
// ---------------
// `view(target)` calls into `setMusicScene` per audio.md: galaxy view →
// `'galaxy'`, any battle view → `'battle'`. Same-target view calls are
// no-ops at this layer; the underlying `setMusicScene` is itself idempotent
// on same-scene per `audio/music.ts` (no restart, no extra fade). We fire
// `setMusicScene(musicSceneFor(initialView))` once at construction so the
// SceneManager's initial view drives an immediate crossfade from whatever
// the lobby left playing (typically `'lobby'`).
//
// Determinism
// -----------
// The SceneManager reads no wall-clock time and consults no RNG. Per-tick
// fan-out walks a sorted snapshot of encounter ids; battle disposal
// removes ids before the next tick observes them. View changes are
// render-side state — the determinism CI hash covers `GalaxyState` + battle
// ECS state, neither of which is affected by which scene the local player
// is watching.

import { Group, type Camera, type Object3D } from 'three';

import { setMusicScene as defaultSetMusicScene, type MusicSceneId } from '@audio/music';
import { createBattleScene, type BattleScene } from '@battle/scene';
import type { Clock } from '@core/clock';
import type {
  BattleConfig,
  BattleResult,
  EncounterId,
  FactionId,
  ShipInstance,
  ShipInstanceId,
} from '@core/types';
import type { LiveShipSample } from '@battle/types';
import type { TacticalSnapshot } from '@battle/telemetry';

// Either the galaxy or one specific running battle. `'galaxy'` is the
// default; an `EncounterId` is the result of `spawnBattle(...)`.
export type ViewTarget = 'galaxy' | EncounterId;

// Minimal contract every managed scene satisfies. The galaxy scene the host
// passes in must conform; the battle factory's returned object also
// conforms (with `getResult` added — see `ManagedBattleScene` below).
export type ManagedScene = {
  // Per-tick driver. Called once per committed sim tick by the host
  // (typically the host's `Session.SimAdapter.onTick`).
  tick(simTick: number): void;
  // Three.js subtree this scene contributes. `null` is legal for headless
  // configurations (tests / determinism-CI). The SceneManager attaches /
  // detaches this under `viewedRoot` on view changes; nothing else mounts
  // it.
  readonly renderRoot: Object3D | null;
  // Optional per-frame hook the host calls via `sceneManager.renderUpdate`
  // (which forwards only to the currently-viewed scene).
  renderUpdate?(camera: Camera): void;
  // Tick counter for diagnostics / tests. The galaxy scene reads from its
  // store; battles delegate to `BattleScene.getCurrentTick`. Implementers
  // are free to track their own counter — the SceneManager only reads it
  // for the public accessor.
  getCurrentTick(): number;
  // Idempotent.
  dispose(): void;
};

// Extension for managed battles — exposes the `BattleResult` once the
// battle reaches its end condition (battle.md). `endBattle()` returns this
// snapshot for `applyBattleResult`. `addReinforcement` is the entry point
// the reinforcement-handoff bridge calls to feed arriving fleets into the
// running battle world (battle.md + fleets.md).
export type ManagedBattleScene = ManagedScene & {
  getResult(): BattleResult | null;
  addReinforcement(factionId: FactionId, ships: readonly ShipInstance[], arrivalTick: number): void;
  // Presentation-only live-HP snapshot (see `BattleScene.sampleLiveShips`).
  // Drives the galaxy HUD's in-progress fleet/garrison HP overlay.
  sampleLiveShips(): readonly LiveShipSample[];
  sampleTacticalState?(): TacticalSnapshot;
};

// Factory hook for spawning a battle scene. The default implementation
// wraps `createBattleScene` with `attachRender: false`; the game passes
// its own factory (main.ts). Tests inject a stub factory to assert tick
// fan-out without pulling Three.js into the hot path.
export type BattleSceneFactory = (
  config: BattleConfig,
  encounterId: EncounterId,
  deps: { readonly clock: Clock },
) => ManagedBattleScene;

const defaultBattleFactory: BattleSceneFactory = (config, encounterId, deps) => {
  // The BattleScene's internal Session is constructed but never `start()`-ed
  // — the SceneManager drives ticks directly via `BattleScene.tick`. The
  // session.stop() guard in `src/session/session.ts` ensures
  // `BattleScene.dispose()` does not clobber the clock's simCb slot
  // (which the host owns for routing into `sceneManager.tick`).
  const inner: BattleScene = createBattleScene({
    config,
    clock: deps.clock,
    encounterId,
    // Without a renderer; the game's own factory attaches one.
    attachRender: false,
  });
  return {
    tick: (simTick) => inner.tick(simTick),
    get renderRoot(): Object3D | null {
      return inner.renderRoot;
    },
    renderUpdate: (camera) => inner.renderUpdate(camera),
    getCurrentTick: () => inner.getCurrentTick(),
    getResult: () => inner.getResult(),
    addReinforcement: (factionId, ships, arrivalTick) =>
      inner.addReinforcement(factionId, ships, arrivalTick),
    sampleLiveShips: () => inner.sampleLiveShips(),
    sampleTacticalState: () => inner.sampleTacticalState(),
    dispose: () => inner.dispose(),
  };
};

export type SceneManagerOptions = {
  readonly clock: Clock;
  readonly galaxy: ManagedScene;
  // Factory for new battle scenes. Defaults to the BattleScene wrap above.
  readonly createBattle?: BattleSceneFactory;
  // Music adapter. Defaults to `@audio/music`'s real `setMusicScene`.
  // Tests inject a recording stub to assert crossfade transitions.
  readonly setMusicScene?: (scene: MusicSceneId | null) => void;
  // Default `'galaxy'`. Fires `setMusicScene(musicSceneFor(initialView))`
  // once at construction so the music adapter crossfades from whatever
  // the lobby left playing.
  readonly initialView?: ViewTarget;
  // What happens when a battle ends while the player watches it. By default the
  // view snaps back to the galaxy. When true, the view stays on what is left of
  // the battle, so that the last ship can be seen breaking apart, until the
  // host calls `view(...)`. The battle is over for everybody else at once: it
  // is no longer listed, found or sampled, only ticked and drawn.
  readonly stayAfterEnd?: boolean;
};

export type SceneManager = {
  // Mount once into the host's top-level Three.js scene. The SceneManager
  // attaches whichever scene's `renderRoot` is currently viewed under
  // this group; renderer-side composition reduces to
  // `renderer.render(parentScene, camera)`.
  readonly viewedRoot: Group;
  // Spawn a battle for the supplied `BattleConfig`. The optional
  // `encounterId` defaults to a synthetic id derived from
  // `config.seed`; the game passes the galaxy-minted id. Throws if the
  // id is already running.
  spawnBattle(config: BattleConfig, encounterId?: EncounterId): EncounterId;
  // Dispose and remove a running battle. Returns its `BattleResult` if
  // the battle reached an end condition (battle.md), or `null` if it
  // was torn down mid-fight (or never matched an active encounter). If
  // the ended battle was being viewed, the view snaps back to
  // `'galaxy'` and the music crossfades accordingly,
  // unless `stayAfterEnd` keeps it.
  endBattle(encounterId: EncounterId): BattleResult | null;
  // Flip the viewed scene. Throws on an unknown encounter id so the
  // caller cannot silently render nothing. Same-target is a no-op.
  view(target: ViewTarget): void;
  getViewed(): ViewTarget;
  hasBattle(encounterId: EncounterId): boolean;
  getBattle(encounterId: EncounterId): ManagedBattleScene | null;
  // The battle on the screen, or null for the galaxy. With `stayAfterEnd` it
  // may be over already; then its `getResult()` is not null.
  getViewedBattle(): ManagedBattleScene | null;
  // List active encounter ids in `EncounterId`-ascending order. The same
  // sort the per-tick fan-out walks; exposing it as a read accessor lets
  // tests / HUDs enumerate without sorting themselves.
  listBattles(): readonly EncounterId[];
  // Presentation-only: merge every active battle's `sampleLiveShips()`
  // into one `ShipInstanceId`-keyed map, plus the list of active
  // encounter ids. The galaxy HUD joins `encounterIds` against
  // `galaxy.encounters` to find which systems are contested, then
  // overlays `ships` HP onto fleets/garrisons there (`liveBattleOverlay`).
  // Returns an empty map + empty list when nothing is fighting.
  sampleLiveBattleShips(): {
    readonly ships: ReadonlyMap<ShipInstanceId, { current: number; max: number }>;
    readonly encounterIds: readonly EncounterId[];
  };
  // Drive one sim tick. Fan-out order: galaxy first, then each battle in
  // `EncounterId`-ascending order. Disposed-mid-tick battles are skipped.
  tick(simTick: number): void;
  // Per-frame render hook — forwards only to the currently-viewed scene.
  renderUpdate(camera: Camera): void;
  // Idempotent. Disposes every running battle and unmounts `viewedRoot`.
  // Does NOT dispose the galaxy scene — the host owns its lifecycle.
  dispose(): void;
};

const SYNTHETIC_ENCOUNTER_PREFIX = 'enc-';

export function createSceneManager(opts: SceneManagerOptions): SceneManager {
  const clock = opts.clock;
  const galaxy = opts.galaxy;
  const createBattle = opts.createBattle ?? defaultBattleFactory;
  const setMusic = opts.setMusicScene ?? defaultSetMusicScene;
  const initialView: ViewTarget = opts.initialView ?? 'galaxy';

  const battles = new Map<EncounterId, ManagedBattleScene>();
  // Synthetic encounter id counter for `spawnBattle` calls that don't
  // pass an explicit id. `enc-<seed>-<counter>` is sufficient for tests.
  let syntheticEncounterCounter = 0;
  let viewed: ViewTarget = initialView;
  // The battle under `viewed`, when it is over and still on the screen.
  let ended: ManagedBattleScene | null = null;
  let disposed = false;

  const viewedRoot = new Group();
  viewedRoot.name = 'SceneManagerViewedRoot';

  function currentSceneObject(): ManagedScene | null {
    if (viewed === 'galaxy') return galaxy;
    return battles.get(viewed) ?? ended;
  }

  function show(target: ViewTarget): void {
    viewed = target;
    setMusic(musicSceneFor(viewed));
    mountViewedRenderRoot();
    ended?.dispose();
    ended = null;
  }

  function musicSceneFor(target: ViewTarget): MusicSceneId {
    return target === 'galaxy' ? 'galaxy' : 'battle';
  }

  function mountViewedRenderRoot(): void {
    // Detach existing children (max one in practice — the previously-viewed
    // scene's renderRoot). Three.js `Object3D.remove` mutates the children
    // array, so iterating with a snapshot keeps the loop bounded.
    while (viewedRoot.children.length > 0) {
      const child = viewedRoot.children[0];
      // child is defined while length > 0; the non-null assertion narrows
      // for TypeScript without an extra check.
      viewedRoot.remove(child!);
    }
    const scene = currentSceneObject();
    if (scene !== null && scene.renderRoot !== null) {
      viewedRoot.add(scene.renderRoot);
    }
  }

  // Initial music + render attachment. The lobby (not in scope here) is
  // expected to have been driving `setMusicScene('lobby')`; constructing
  // the SceneManager crossfades to the initial view's music.
  setMusic(musicSceneFor(viewed));
  mountViewedRenderRoot();

  return {
    viewedRoot,
    spawnBattle(config, encounterId): EncounterId {
      if (disposed) {
        throw new Error('SceneManager.spawnBattle: SceneManager is disposed');
      }
      const id: EncounterId =
        encounterId ??
        (`${SYNTHETIC_ENCOUNTER_PREFIX}${config.seed}-${syntheticEncounterCounter++}` as EncounterId);
      if (battles.has(id)) {
        throw new Error(`SceneManager.spawnBattle: encounter "${id}" is already running`);
      }
      // A new battle in the place of the one that is just ending on the screen.
      if (ended !== null && viewed === id) show('galaxy');
      const battle = createBattle(config, id, { clock });
      battles.set(id, battle);
      return id;
    },
    endBattle(encounterId): BattleResult | null {
      const battle = battles.get(encounterId);
      if (battle === undefined) return null;
      const result = battle.getResult();
      if (opts.stayAfterEnd === true && viewed === encounterId && result !== null) {
        battles.delete(encounterId);
        ended = battle;
        return result;
      }
      battle.dispose();
      battles.delete(encounterId);
      if (viewed === encounterId) show('galaxy');
      return result;
    },
    view(target): void {
      if (disposed) {
        throw new Error('SceneManager.view: SceneManager is disposed');
      }
      if (viewed === target) return;
      if (target !== 'galaxy' && !battles.has(target)) {
        throw new Error(`SceneManager.view: unknown encounter "${target}" (not running)`);
      }
      show(target);
    },
    getViewed(): ViewTarget {
      return viewed;
    },
    hasBattle(encounterId): boolean {
      return battles.has(encounterId);
    },
    getBattle(encounterId): ManagedBattleScene | null {
      return battles.get(encounterId) ?? null;
    },
    getViewedBattle(): ManagedBattleScene | null {
      return viewed === 'galaxy' ? null : (battles.get(viewed) ?? ended);
    },
    listBattles(): readonly EncounterId[] {
      return [...battles.keys()].sort();
    },
    sampleLiveBattleShips(): {
      readonly ships: ReadonlyMap<ShipInstanceId, { current: number; max: number }>;
      readonly encounterIds: readonly EncounterId[];
    } {
      const encounterIds = [...battles.keys()].sort();
      const ships = new Map<ShipInstanceId, { current: number; max: number }>();
      // Walk in id-ascending order so a ship that (defensively) appears in
      // two battle worlds resolves deterministically to the later one.
      for (const id of encounterIds) {
        const battle = battles.get(id);
        if (battle === undefined) continue;
        for (const s of battle.sampleLiveShips()) {
          ships.set(s.id, { current: s.current, max: s.max });
        }
      }
      return { ships, encounterIds };
    },
    tick(simTick): void {
      if (disposed) return;
      galaxy.tick(simTick);
      // Sort-then-iterate over a snapshot so a battle whose `tick` ends
      // the encounter (and triggers `endBattle` from a downstream
      // observer) cannot mutate the iteration midway.
      const ids = [...battles.keys()].sort();
      for (const id of ids) {
        const battle = battles.get(id);
        // Defensive: a concurrent `endBattle` between the snapshot and
        // this lookup would have removed `id`. Skip rather than throw.
        if (battle === undefined) continue;
        battle.tick(simTick);
      }
      ended?.tick(simTick);
    },
    renderUpdate(camera): void {
      const scene = currentSceneObject();
      scene?.renderUpdate?.(camera);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const battle of battles.values()) {
        battle.dispose();
      }
      battles.clear();
      ended?.dispose();
      ended = null;
      while (viewedRoot.children.length > 0) {
        const child = viewedRoot.children[0];
        viewedRoot.remove(child!);
      }
      viewedRoot.removeFromParent();
      // Galaxy is host-owned — see module-header "What this module does NOT
      // own". The host is responsible for disposing it.
    },
  };
}
