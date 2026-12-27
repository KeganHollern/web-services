// `BattleScene` — runnable composition of the battle ECS world, the
// per-tick systems, the optional renderer, and the lockstep Session that
// gates them all. Per docs/battle.md + docs/sessions.md.
//
// What this module owns:
//   - The miniplex `BattleWorld` for one encounter.
//   - The deterministic spawn materialised from a `BattleConfig`. v1 ships
//     exactly two factions; the algorithm extends to N≥3 without engine
//     changes.
//   - A 1-peer `LoopbackPeer` `Session` (sessions.md, Sessions inside
//     battles). No commands flow through it; `?scene=battle` and the replay
//     tests use it to run a battle without a map.
//   - Optional render attachment: when `attachRender: true`, an
//     `InstancedShipRenderer` is created and `renderUpdate(camera)` walks
//     it. Headless tests / Node CI omit `attachRender` so the Three.js
//     InstancedMesh path is never exercised in `node` Vitest runs.
//
// What this module does NOT own:
//   - The clock — the host (main.ts in the browser, the test in Vitest)
//     creates the `Clock`; the Session subscribes its `simCallback` via
//     `Session.start()`. This keeps a single simCallback contract per
//     `Clock` instance — main.ts's render-side composition (stats wraps,
//     `OrbitControls.update`, `WebGLRenderer.render`) sits in the host's
//     `setRenderCallback`, not here.
//   - The Three.js `Scene` / `Camera` / `WebGLRenderer` — the host adds
//     `BattleScene.renderRoot` to its scene graph and passes its camera
//     into `renderUpdate`.
//   - Combat, spectator, reinforcement.
//
// Determinism:
//   - The Session subscribes the only simCb on the supplied clock; sim
//     advances exclusively through `Scheduler.tryAdvance` after the gate
//     opens for a tick. There is no path that calls `targetingSystem` /
//     `movementSystem` outside this module's `SimAdapter`.
//   - The debug spawn RNG is seeded from `(battleSeed, 'random-spawn')`
//     and never touches `Math.random` — the lil-gui debug button still
//     produces reproducible spawn streams across reloads of the same seed.
//   - Sim systems are called with `dt = 1` because battle.md makes
//     `Velocity` units-per-tick. The existing `movementSystem` accepts a
//     `dt` parameter for symmetry with projectile motion; this module calls
//     it with the canonical `1` for a one-step-per-tick sim.
//
// No imports from the DOM — the only browser-only API is Three.js, which
// is Node-runnable for the modules we touch (Vector3, Frustum, Sphere,
// InstancedMesh; verified by the existing `movement.test.ts` and
// `instancedShip.test.ts` running headless).

import { AmbientLight, DirectionalLight, Group as ThreeGroup, type Camera } from 'three';

import { setActiveAudioCamera } from '@audio/spatial';

import type { Clock } from '@core/clock';
import { RngStream } from '@core/rng';
import type {
  BattleConfig,
  BattleOutcome,
  BattleResult,
  BattleSurvivors,
  EncounterId,
  EraId,
  FactionId,
  GalaxySnapshot,
  ShipClassId,
  ShipInstance,
} from '@core/types';
import { createBattleBackground, type BattleBackground } from '@render/battleBackground';
import { createBattleEffects, createDisplayClock, type BattleEffects } from '@render/battleEffects';
import {
  createInstancedHealthBarRenderer,
  type InstancedHealthBarRenderer,
} from '@render/instancedHealthBar';
import {
  createInstancedProjectileRenderer,
  type InstancedProjectileRenderer,
} from '@render/instancedProjectile';
import { createInstancedShipRenderer } from '@render/instancedShip';
import type { InstancedShipRenderer } from '@render/instancedShip';
import { createSelfLoopPeer, createSession, type Session } from '@session/index';
import type { RoutedCommands, SimAdapter } from '@session/scheduler';

// Empty routed-commands payload used by the external `tick(simTick)` driver
// (SceneManager). The BattleScene's `SimAdapter.onTick` ignores
// `_routed.battle`; passing a frozen empty object here is the minimal contract
// that satisfies the SimAdapter's signature without allocating per tick.
const EMPTY_ROUTED_COMMANDS: RoutedCommands = {
  galaxy: [],
  battle: new Map(),
};

import {
  addShipEntity,
  hpForClass,
  materializeBattle,
  randomDebugSpawnPosition,
  spawnReinforcement,
} from './spawn';
import { movementSystem } from './systems/movement';
import { projectileSystem } from './systems/projectile';
import { targetingSystem } from './systems/targeting';
import { allSolventFactionStatus, weaponSystem, type FactionStatusLookup } from './systems/weapon';
import { createBattleWorld, type BattleWorld } from './world';
import type { LiveShipSample } from './types';
import { planBattleTactics, type TacticalOrders } from './tactics';
import { sampleTacticalState, type TacticalSnapshot } from './telemetry';

// One sim tick = one integration step. Velocity is units-per-tick per
// battle.md, so `position += velocity * 1` is the canonical step. The
// systems accept a `dt` for symmetry with projectile motion.
const SIM_DT_TICKS = 1;
const LOCAL_PEER_ID = 'battle-local';
const SHIP_CLASSES: readonly ShipClassId[] = ['frigate', 'cruiser', 'destroyer'];

export type BattleSceneOptions = {
  readonly config: BattleConfig;
  readonly clock: Clock;
  // When true, an InstancedShipRenderer is created and `renderUpdate`
  // walks the world. When omitted / false, no Three.js InstancedMesh
  // resources are allocated and `renderRoot` stays `null` — the path the
  // headless determinism test exercises.
  readonly attachRender?: boolean;
  // Only for the backdrop: the tutorial's worlds share their ids with worlds
  // on the main map. Never read by the sim.
  readonly era?: EraId;
  // Override for tests; defaults to session.ts DEFAULT_INPUT_DELAY (3).
  readonly inputDelay?: number;
  // Override for save-load resume; defaults to 0.
  readonly startTick?: number;
  // Save-load resume. When provided, this pre-populated world is used verbatim
  // instead of `createBattleWorld()` + `materializeBattle(config)` — the host
  // (persistence resume path) has already rehydrated the saved entities into
  // it (`@persistence/battleCodec`). `config.factions` should then carry the
  // participant ids with EMPTY ship lists: materialise is skipped, but
  // `participantFactionIds` (end-condition + reinforcement edges) is still
  // derived from them. The BattleScene stays unaware of the save format — it
  // only takes a ready world.
  readonly initialWorld?: BattleWorld;
  // Default factions sampled by `spawnRandomShips` when the caller does
  // not specify one. The lil-gui debug button uses this; tests can pin
  // it explicitly to keep their assertions stable.
  readonly debugSpawnFactions?: readonly FactionId[];
  // Optional hook the WeaponSystem reads at fire time to apply bankruptcy
  // multipliers (battle.md). Defaults to "every faction is solvent", and
  // the game passes no lookup (battle.md, Known gaps). Tests can pass a
  // stub to assert the bankrupt-faction code path.
  readonly factionStatus?: FactionStatusLookup;
  // The galaxy-side `Encounter.id` this battle resolves. Stamped onto the
  // emitted `BattleResult` so `applyBattleResult` can locate the encounter
  // in `GalaxyState.encounters`. The galaxy passes the real id; tests /
  // demos may omit it, and then a synthetic `'battle-{seed}'` is used.
  readonly encounterId?: EncounterId;
  // The galaxy tick at which the encounter was created. Used to compute
  // `BattleResult.durationTicks = currentTick - startedAtTick` per
  // battle.md. Defaults to `startTick` (so a fresh battle started at
  // tick 0 reports `durationTicks` equal to the tick the wipe resolved
  // on). The galaxy supplies the real `Encounter.startedAtTick`.
  readonly startedAtTick?: number;
  // Fired exactly once when the battle reaches an end condition
  // (battle.md). The game wires this to the survivor fold-back path
  // (`applyBattleResult`); `@galaxy/logBattleResult` logs to the
  // console for battles without a galaxy.
  readonly onResult?: (result: BattleResult) => void;
  // Pause predicate. When `true`, the SimAdapter's `onTick` skips
  // every battle system (targeting / movement / weapon /
  // projectile / end-condition check) — the world is held at its
  // current state for the duration of the pause. The Session's
  // gate keeps committing ticks so commands can still flow
  // (galaxy-commands.md: pause is a reducer-side gate, not a clock
  // halt). Default: never paused. The dev panel in `?scene=battle`
  // wires this to the clock's multiplier-0 state; in `?scene=galaxy`
  // the host will wire it to the same `currentTimeMultiplier === 0` it
  // threads into `galaxyTick`.
  readonly isPaused?: () => boolean;
};

export type SpawnRandomOptions = {
  readonly faction?: FactionId;
  readonly shipClass?: ShipClassId;
};

export type BattleScene = {
  readonly world: BattleWorld;
  readonly session: Session;
  // The InstancedShipRenderer's root Group (when `attachRender`); host
  // adds this to its Three.js Scene. `null` in headless mode.
  readonly renderRoot: ThreeGroup | null;
  // Drive the sim by clocking — call after `start()`. The Session has
  // subscribed `clock.setSimCallback` and gates ticks via Scheduler.
  start(): void;
  // External-tick driver used by `SceneManager`. Runs one sim step
  // directly through the internal `SimAdapter.onTick`, bypassing the
  // BattleScene's own Session/Scheduler. Use this when a SceneManager is
  // the single coordinator of tick advancement across galaxy + every
  // active battle. Do NOT mix with `start()` against the same clock —
  // they would both try to advance the sim and run end-condition checks
  // twice per tick.
  tick(simTick: number): void;
  // Idempotent. Tears down the Session (which unsubscribes the simCb and
  // closes the local-loop peer). The world is left in place so a stopped
  // BattleScene can still be inspected for assertions.
  stop(): void;
  // Tear down everything: stops the Session, disposes the renderer (if
  // any), drops InstancedMesh resources from the scene graph. Does NOT
  // dispose the loader cache — that is a host-level concern shared with
  // other scenes.
  dispose(): void;
  // Render-side hook. Host calls this from its `clock.setRenderCallback`,
  // typically after `OrbitControls.update()` and before
  // `WebGLRenderer.render(scene, camera)`. No-op when `attachRender` is
  // false / unset.
  renderUpdate(camera: Camera): void;
  // Stress-test seam (lil-gui debug button). Spawns `count` ships at
  // RNG-picked positions inside `BattleConfig.systemContext.bounds`. Uses
  // `core/rng` seeded from `(battleSeed, 'random-spawn')` — never
  // `Math.random`, per battle.md.
  spawnRandomShips(count: number, opts?: SpawnRandomOptions): void;
  // Reinforcement spawn (battle.md + fleets.md). Add the arriving fleet's
  // ships into the running battle world for `factionId`,
  // deterministically placed on that faction's spawn edge of `Bounds`.
  // `arrivalTick` is the **galaxy tick** at which the arrival was output
  // (used as the RNG salt with `battleSeed` and `shipInstanceId`); the
  // host's reinforcement bridge reads it from the
  // `ReinforcementArrivedEvent`. Idempotent at the entity level: each
  // ship's `shipInstanceId` is stamped onto its entity, so a duplicate
  // event would simply double-add — the bridge defends against duplicate
  // delivery upstream.
  //
  // Determinism: spawn positions, headings, velocities, and cooldowns
  // are pure functions of `(battleSeed, arrivalTick, shipInstanceId)`
  // plus the per-class balance constants. Every peer that receives the
  // same `ReinforcementArrivedEvent` adds identical entities at the
  // identical battle tick — the lockstep invariant holds for the battle
  // world.
  addReinforcement(factionId: FactionId, ships: readonly ShipInstance[], arrivalTick: number): void;
  // Diagnostic — last committed tick observed by the SimAdapter. Useful
  // for tests that assert "the gate opened N times" without exposing
  // the Scheduler's internals.
  getCurrentTick(): number;
  // The `BattleResult` emitted at the end-condition tick, or `null` if
  // the battle has not yet ended (battle.md). The same value is
  // delivered to the `onResult` callback exactly once; this getter is a
  // pull-side accessor for tests and the future spectator HUD.
  getResult(): BattleResult | null;
  // Presentation-only snapshot of every live ship that carries a
  // `shipInstanceLink`, in `ShipInstanceId`-ascending order. The galaxy
  // HUD reads this each frame (via the SceneManager) to overlay live
  // combat HP onto fleets / garrisons while the battle is ongoing — dead
  // ships (`hp.current <= 0`, already removed from the world) and
  // debug-spawned ships with no galaxy counterpart are excluded, so a
  // ship absent from this list reads as "destroyed" to the overlay.
  // Never written back into sim state — the canonical fold-back stays
  // `applyBattleResult` at battle end (battle.md).
  sampleLiveShips(): readonly LiveShipSample[];
  sampleTacticalState(): TacticalSnapshot;
};

// `getSnapshot` is on the SessionOptions for `AiPeer` fan-out (sessions.md
// — `notifyTickCommitted` forwards the snapshot to every `AiDriver`). The
// 1-peer self-loop here has no AiPeers, so the callback is never fired; an
// empty stub is sufficient and avoids dragging the galaxy reducer into the
// BattleScene's dependency graph.
function emptyGalaxySnapshot(seed: number): Readonly<GalaxySnapshot> {
  return {
    tick: 0,
    rngSeed: seed,
    era: 'armistice',
    factions: [],
    planets: [],
    fleets: [],
    hyperlanes: [],
    encounters: [],
    techState: {},
    victoryRule: 'eliminate',
  };
}

export function createBattleScene(opts: BattleSceneOptions): BattleScene {
  const { config, clock } = opts;
  // Resume: when `initialWorld` is supplied the entities are already in
  // place (rehydrated from a SavedBattle), so skip the deterministic spawn.
  // Otherwise build a fresh world and materialise the BattleConfig.
  let tacticalOrders: TacticalOrders = new Map();
  const world = opts.initialWorld ?? createBattleWorld();
  if (opts.initialWorld === undefined) {
    materializeBattle(world, config);
  }

  // Per-scene RNG for the lil-gui debug spawn button. Salted with a
  // string label so debug ships do not share the per-ship vertical-jitter
  // stream `materializeBattle` consumes.
  const debugRng = new RngStream(`${config.seed}::random-spawn`);

  // Pool of factions sampled by `spawnRandomShips` when the caller hasn't
  // pinned one. Default to the BattleConfig's faction list so debug ships
  // join the same sides the encounter started with; if the BattleConfig
  // somehow has no factions, fall back to v1's pair.
  const debugSpawnFactions: readonly FactionId[] =
    opts.debugSpawnFactions ??
    (config.factions.length > 0 ? config.factions.map((f) => f.id) : ['charter', 'marshalate']);

  const startedAtTick = opts.startedAtTick ?? opts.startTick ?? 0;
  let currentTick = opts.startTick ?? 0;
  let debugSpawnCounter = 0;
  let result: BattleResult | null = null;

  const factionStatus = opts.factionStatus ?? allSolventFactionStatus;

  // Stable list of participant factions for survivor emission per
  // battle.md: every participant gets an entry, with empty `ships` for
  // wiped factions so `applyBattleResult` can detect their wiped fleets
  // via fleets.md's empty-fleet invariant. Sorted ascending for
  // deterministic emission order across peers.
  const participantFactionIds: readonly FactionId[] = config.factions
    .map((f) => f.id)
    .slice()
    .sort();

  // Index from factionId → 0-indexed position in the id-ascending faction
  // list. `spawnReinforcement` uses this to pick the faction's bounds-edge
  // face (battle.md). For v1's two-faction game the indices resolve to
  // {charter: 0, marshalate: 1} ⇒ {+x face, -x face}, matching the canonical
  // materialize path's spawn-arc anchors so reinforcements arrive on their
  // own side of the battle. Cached at construction to avoid re-sorting on
  // every arrival.
  const factionSortIndex = new Map<FactionId, number>();
  for (let i = 0; i < participantFactionIds.length; i++) {
    factionSortIndex.set(participantFactionIds[i] as FactionId, i);
  }

  // The encounter id stamped onto BattleResult. The galaxy supplies the
  // real `Encounter.id`; tests / demos may omit it and a synthetic
  // per-seed id is used so the emission is still self-consistent.
  const encounterId: EncounterId = opts.encounterId ?? (`battle-${config.seed}` as EncounterId);

  const sim: SimAdapter = {
    onTick(tick: number, _routed: RoutedCommands): void {
      // There are no battle-scoped commands. `_routed.battle` is
      // intentionally ignored, NOT discarded as a protocol error.
      void _routed;

      // Once the battle has emitted its `BattleResult`, no further sim
      // systems run. The Session keeps gating ticks (the host owns
      // disposal); we just no-op so the post-end world state stays
      // bit-identical for inspection. The host is expected to dispose
      // the BattleScene shortly after `onResult`.
      if (result !== null) {
        currentTick = tick;
        return;
      }

      // galaxy-commands.md. When the host signals paused, we hold the
      // battle world at its current state — no targeting / movement /
      // weapon / projectile work runs, end-condition isn't checked. The
      // Session's gate keeps committing ticks (the clock paces simCb at
      // base rate when paused) so the encounter could still receive
      // commands. `currentTick` is intentionally NOT advanced —
      // sim-time stops, mirroring the galaxy reducer's pause branch.
      if (opts.isPaused?.() === true) {
        return;
      }

      currentTick = tick;
      // Order is fixed by battle.md: TargetingSystem first, then
      // MovementSystem, then WeaponSystem, then ProjectileSystem. Both
      // new systems read `currentTick` (projectile expiration
      // timestamps reference it).
      tacticalOrders = planBattleTactics(world);
      targetingSystem(world, SIM_DT_TICKS, tacticalOrders);
      movementSystem(world, SIM_DT_TICKS, tacticalOrders);
      weaponSystem(world, SIM_DT_TICKS, {
        currentTick: tick,
        factionStatus,
      });
      projectileSystem(world, SIM_DT_TICKS, { currentTick: tick });

      // End-condition check (battle.md). Runs after ProjectileSystem so
      // a final hit on the last ship of a faction is detected this same
      // tick. Skipped when `participantFactionIds` is empty — the
      // debug-only path (BattleConfig with `factions: []`, lil-gui
      // spawning ships) has no participants to wipe and must not
      // synthesize a `'mutual-destruction'` on tick 0.
      if (participantFactionIds.length === 0) return;

      // Count distinct participant factions with at least one live ship.
      // `world.with('hp', 'faction')` excludes projectiles (which carry
      // neither). Iteration order is irrelevant here: we bucket by
      // faction id.
      type LiveShip = (typeof liveShipEntities)[number];
      const liveShipEntities = world.with('hp', 'faction').entities;
      const liveBuckets = new Map<FactionId, LiveShip[]>();
      for (const entity of liveShipEntities) {
        if (entity.hp.current <= 0) continue;
        let bucket = liveBuckets.get(entity.faction.id);
        if (bucket === undefined) {
          bucket = [];
          liveBuckets.set(entity.faction.id, bucket);
        }
        bucket.push(entity);
      }

      if (liveBuckets.size > 1) return;

      // End condition met. Build BattleResult per battle.md.
      const outcome: BattleOutcome = liveBuckets.size === 0 ? 'mutual-destruction' : 'side-wiped';

      const survivors: BattleSurvivors[] = participantFactionIds.map((factionId) => {
        const bucket = liveBuckets.get(factionId) ?? [];
        // Sort survivors by `shipInstanceLink.id` ascending so the
        // emitted `BattleResult.survivors[].ships` is deterministic
        // independent of miniplex's insertion / archetype-bucket order
        // (battle.md + fleets.md sorted iteration). Survivors without a
        // `shipInstanceLink` (debug-spawned ships that have no galaxy
        // counterpart) are dropped — they exist in the world for fight
        // realism but cannot fold back into a fleet that doesn't exist.
        const ships: ShipInstance[] = bucket
          .filter((e) => e.shipInstanceLink !== undefined)
          .slice()
          .sort((a, b) => {
            const ai = a.shipInstanceLink!.id;
            const bi = b.shipInstanceLink!.id;
            if (ai < bi) return -1;
            if (ai > bi) return 1;
            return 0;
          })
          .map((e) => {
            const link = e.shipInstanceLink!;
            const shipClass: ShipClassId = e.renderable!.meshTemplateId;
            return {
              id: link.id,
              shipClass,
              hp: { current: e.hp!.current, max: e.hp!.max },
              // +1 xp per surviving ship per battle.
              xp: link.xp + 1,
            };
          });
        return { factionId, ships };
      });

      result = {
        encounterId,
        survivors,
        outcome,
        durationTicks: tick - startedAtTick,
      };
      opts.onResult?.(result);
    },
  };

  const localPeer = createSelfLoopPeer(LOCAL_PEER_ID);
  const stubSnapshot = emptyGalaxySnapshot(config.seed);

  const session = createSession({
    peers: [localPeer],
    clock,
    sim,
    getSnapshot: () => stubSnapshot,
    inputDelay: opts.inputDelay,
    startTick: opts.startTick,
  });

  let shipRenderer: InstancedShipRenderer | null = null;
  let projectileRenderer: InstancedProjectileRenderer | null = null;
  let healthBarRenderer: InstancedHealthBarRenderer | null = null;
  let effects: BattleEffects | null = null;
  const displayClock = createDisplayClock();
  let background: BattleBackground | null = null;
  // Wrapper Group exposed as `renderRoot` — owns the ship + projectile
  // renderer subtrees AND the per-battle lighting so the host adds one
  // node to its scene and gets a properly-lit battle. Stays `null` in
  // headless mode. Lighting lives inside the renderRoot (not at the
  // host scene-graph level) so the SceneManager view-swap that swaps
  // galaxy↔battle renderRoot subtrees brings the correct lights along
  // with it; without this, the galaxy host's spectator view showed
  // unlit ships (only emissive engine geometry visible) because it had
  // swapped the galaxy's own lighting out and the battle root carried
  // none. Same ambient/directional intensities the `?scene=battle`
  // standalone used historically (createDemoLighting), matched on the
  // galaxy side by `createGalaxyScene`.
  let renderRoot: ThreeGroup | null = null;
  if (opts.attachRender === true) {
    shipRenderer = createInstancedShipRenderer(world);
    projectileRenderer = createInstancedProjectileRenderer(world);
    renderRoot = new ThreeGroup();
    renderRoot.name = 'BattleRenderRoot';
    const ambient = new AmbientLight(0xffffff, 0.4);
    const directional = new DirectionalLight(0xffffff, 1.0);
    directional.position.set(3, 4, 5);
    renderRoot.add(ambient);
    renderRoot.add(directional);
    // Per-system backdrop, chosen from the lists in `content/backdrops/`.
    // Added BEFORE the ship/projectile renderers so the explicit
    // renderOrder on its mesh (-1000) sequences cleanly with the
    // InstancedMesh draws even if the host sorts by traversal order rather
    // than renderOrder. Falls back to `'unknown'` when seedBattle didn't
    // stamp a systemId (demo / headless paths), which has its own entry
    // there.
    background = createBattleBackground({
      systemId: config.systemContext.systemId ?? 'unknown',
      era: opts.era,
    });
    renderRoot.add(background.root);
    renderRoot.add(shipRenderer.root);
    renderRoot.add(projectileRenderer.root);
    // Exhaust, hits and breaking ships. Only reads the world and the tick.
    effects = createBattleEffects(world, () => currentTick);
    renderRoot.add(effects.root);
    // Health bars draw last (renderOrder=10 inside the renderer) so they
    // sort on top of ships + projectiles in the painter's pass.
    healthBarRenderer = createInstancedHealthBarRenderer(world);
    renderRoot.add(healthBarRenderer.root);
  }

  return {
    world,
    session,
    get renderRoot(): ThreeGroup | null {
      return renderRoot;
    },
    start(): void {
      session.start();
    },
    stop(): void {
      session.stop();
    },
    tick(simTick: number): void {
      // Direct invocation of the SimAdapter's `onTick`, with no routed
      // commands. SceneManager uses this to advance the battle in
      // lockstep with the galaxy (and every other concurrent battle) on a
      // single host-driven tick fan-out. The empty `RoutedCommands`
      // payload means "no battle-scoped commands this tick".
      sim.onTick(simTick, EMPTY_ROUTED_COMMANDS);
    },
    dispose(): void {
      session.stop();
      if (shipRenderer !== null) {
        shipRenderer.dispose();
        shipRenderer = null;
      }
      if (projectileRenderer !== null) {
        projectileRenderer.dispose();
        projectileRenderer = null;
      }
      if (healthBarRenderer !== null) {
        healthBarRenderer.dispose();
        healthBarRenderer = null;
      }
      if (effects !== null) {
        effects.dispose();
        effects = null;
      }
      if (background !== null) {
        background.dispose();
        background = null;
      }
      if (renderRoot !== null) {
        renderRoot.removeFromParent();
        renderRoot = null;
      }
      // Drop the active-audio-camera registration so a torn-down
      // BattleScene does not leave a dangling camera reference inside the
      // spatial-pan helper. `Howl.pos()` reads `matrixWorldInverse` on
      // every emit; pointing at a disposed camera would silently feed
      // stale coordinates to the panner.
      setActiveAudioCamera(null);
    },
    renderUpdate(camera: Camera): void {
      const time = displayClock.advance(currentTick);
      shipRenderer?.update(camera);
      projectileRenderer?.update(camera, currentTick, time);
      effects?.update(time, displayClock.speed());
      healthBarRenderer?.update(camera);
      // Register the host's camera so the audio adapter can transform
      // world-space SFX positions into camera-local coords. Called
      // every frame: it's a single pointer compare on the audio side
      // and ensures the registry tracks the *currently-rendering*
      // camera, even if the host swaps its camera mid-session (this can
      // happen on scene transitions).
      setActiveAudioCamera(camera);
    },
    spawnRandomShips(count: number, spawnOpts: SpawnRandomOptions = {}): void {
      const fallbackFactions = debugSpawnFactions;
      for (let i = 0; i < count; i++) {
        const factionId =
          spawnOpts.faction ??
          (fallbackFactions[debugRng.int(0, fallbackFactions.length - 1)] as FactionId);
        const shipClass =
          spawnOpts.shipClass ??
          (SHIP_CLASSES[debugRng.int(0, SHIP_CLASSES.length - 1)] as ShipClassId);
        // `randomDebugSpawnPosition` pins y to the y=0 combat plane to
        // match `materializeBattle`; debug ships land co-planar with the
        // canonical spawn arc. xz scatter is unchanged (debug button
        // intentionally spreads across the arena).
        const position = randomDebugSpawnPosition(debugRng, config.systemContext.bounds);
        // Heading toward origin so debug ships immediately engage. xz-plane
        // only (`heading.y = 0`) — same contract as the canonical
        // materialise path (battle.md): yaw-only rotation preserves
        // `heading.y`, so a non-zero `heading.y` at spawn would drift
        // `velocity.y` out of plane forever. Random positions in bounds can
        // put a ship arbitrarily close to the y axis (px ≈ 0, pz ≈ 0); keep
        // the defensive zero-length branch.
        const dx = -position.x;
        const dz = -position.z;
        const len = Math.sqrt(dx * dx + dz * dz);
        const invLen = len === 0 ? 0 : 1 / len;
        const hx = dx * invLen;
        const hy = 0;
        const hz = dz * invLen;

        const maxHp = hpForClass(shipClass);
        addShipEntity(world, {
          factionId,
          shipClass,
          position,
          heading: { x: hx, y: hy, z: hz },
          velocity: { x: 0, y: 0, z: 0 },
          hp: { current: maxHp, max: maxHp },
        });
        debugSpawnCounter++;
      }
      // Quiet the unused-write warning while keeping the counter local —
      // the value is kept for diagnostics.
      void debugSpawnCounter;
    },
    getCurrentTick(): number {
      return currentTick;
    },
    getResult(): BattleResult | null {
      return result;
    },
    sampleTacticalState(): TacticalSnapshot {
      return sampleTacticalState(world, currentTick - startedAtTick, tacticalOrders);
    },
    sampleLiveShips(): readonly LiveShipSample[] {
      // Same archetype query the end-condition check uses (line ~404):
      // `with('hp', 'shipInstanceLink')` narrows to galaxy-linked ships
      // and excludes projectiles. Dead ships are already removed from the
      // world by DamageSystem, but keep the defensive `<= 0` skip so a
      // ship caught mid-removal never leaks a 0-hp row into the HUD.
      const linked = world.with('hp', 'shipInstanceLink').entities;
      const out: LiveShipSample[] = [];
      for (const e of linked) {
        if (e.hp.current <= 0) continue;
        out.push({ id: e.shipInstanceLink.id, current: e.hp.current, max: e.hp.max });
      }
      // Sort by ship-instance id ascending — same determinism convention
      // as the survivor emission, and gives the overlay a stable order.
      out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return out;
    },
    addReinforcement(
      factionId: FactionId,
      ships: readonly ShipInstance[],
      arrivalTick: number,
    ): void {
      // No-op once the battle has ended (battle.md). A reinforcement event
      // delivered after the BattleScene emitted its `BattleResult` (e.g.
      // the bridge fanned the event the same tick the last enemy ship
      // died) has no live battle to join — the result is already in flight
      // to `applyBattleResult` which folds the arriving fleet's ships by
      // the structural rule (fleets.md). Silently returning matches the
      // rest of the post-end onTick guard at the top of the SimAdapter.
      if (result !== null) return;
      // Defensive: a faction that isn't in the BattleConfig's factions
      // list shouldn't normally reach this method — the galaxy reducer
      // gates on `encounter.participants` (`tick.ts`'s
      // `detectReinforcements`), and `seedBattle` produces one
      // `BattleConfigFaction` per encounter participant. We fall through
      // with `factionSortIndex = -1` (spawn helper interprets as the +x
      // face fallback) rather than throwing, so a buggy event source
      // produces a recoverable in-game artifact instead of a host crash.
      const sortIndex = factionSortIndex.get(factionId) ?? -1;
      spawnReinforcement(world, {
        factionId,
        factionSortIndex: sortIndex,
        ships,
        arrivalTick,
        battleSeed: config.seed,
        bounds: config.systemContext.bounds,
      });
    },
  };
}
