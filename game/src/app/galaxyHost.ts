// The running game: the map, its battles and every panel around them, wired to one Session.

import { loadModels, modelsReady } from '@assets/index';
import { audioBus, createMusicDirector, type MusicDirector, whenAudioUnlocked } from '@audio/index';
import { createBattleScene, type BattleScene } from '@battle/index';
import type { BattleWorld } from '@battle/world';
import { DIFFICULTIES } from '@content/text/menus';
import { seedBattle } from '@core/seedBattle';
import type { CameraKeymap } from '@input/cameraKeymap';
import type { GalaxyKeymap } from '@input/galaxyKeymap';
import type { TimeControlHotkeys } from '@input/timeControlHotkeys';
import { type SpeedMultiplier } from '@core/clock';
import type {
  BattleResult,
  EncounterId,
  FactionId,
  GalaxySnapshot,
  GalaxyState,
  PlanetId,
} from '@core/types';
import {
  bootstrapEncounterHandoff,
  bootstrapReinforcementHandoff,
  createBattleResultHandler,
  createGalaxyCameraController,
  createGalaxyScene,
  createGalaxyStore,
  createSelectionStore,
  createSelectionReconciler,
  galaxyBus,
  galaxyTick,
  type IssuedGalaxyCommand,
  type GalaxyCommand,
  type Selection,
} from '@galaxy/index';
import { buildSystemAdjacency } from '@galaxy/adjacency';
import { computeVisibleSystems } from '@galaxy/visibility';
import { getSystemName } from '@galaxy/systemRegistry';
import {
  createBuildOrderIdGenerator,
  createCameraKeymap,
  createFleetIdGenerator,
  createGalaxyHandlers,
  createGalaxyKeymap,
  createMarqueeHandlers,
  createTimeControlHotkeys,
  isEditableTarget,
} from '@input/index';
import {
  aiDifficultyPresets,
  applyAiStartingCreditsBonus,
  createCommanderAiPeer,
  createIdleAiPeer,
  DEFAULT_AI_DIFFICULTY,
} from '@ai/index';
import { RngStream } from '@core/rng';
import {
  bootstrapSession,
  buildSinglePlayerPeers,
  SP_AI_PEER_ID,
  type FactionBinding,
  type LobbyResult,
  type MpHandoff,
} from '@lobby/index';
import { createNetIndicator, type NetIndicator } from '@ui/netIndicator';
import { mountMusicPlayer } from '@ui/musicPlayer';
import type { Peer } from '@session/peer';
import type { AiDifficultyPresetName } from '@ai/presets';
import {
  createAutosaveSubscriber,
  saveGame,
  collectActiveBattles,
  rehydrateBattleWorld,
  type ActiveBattleSource,
  type SavedBattle,
} from '@persistence/index';
import type { RoutedCommands, SimAdapter } from '@session/scheduler';
import { createPlanarCameraController } from '@render/cameras';
import { mountBattleTacticalPanel } from '@ui/BattleTacticalPanel';
import { attachResizeHandler } from '@render/renderer';
import { overlayActiveBattles } from '@render/liveBattleOverlay';
import { createScene } from '@render/scene';
import { applyStudioEnvironment } from '@render/environment';
import {
  createSceneManager,
  type ManagedBattleScene,
  type ManagedScene,
  type SceneManager,
  type ViewTarget,
} from '@render/sceneManager';
import {
  applyBattlesListEntries,
  applyBuildQueueRows,
  applyCaptureRows,
  applyFleetRows,
  applyGarrisonRows,
  applySystemRows,
  computeEconomyBreakdown,
  sameEconomyBreakdown,
  createBattlesListState,
  createFleetPanelState,
  createFpsAverager,
  createGalaxyHudState,
  createPauseMenuState,
  createPlanetPanelState,
  createReturnToLobby,
  createSaveMenuState,
  createTimeControlBarState,
  deriveBuildQueueRows,
  deriveCaptureRows,
  deriveFleetRows,
  deriveGarrisonRows,
  deriveSystemRows,
  type BattleListEntry,
  mountBattlesListPanel,
  mountFleetPanel,
  mountConnectionLostModal,
  mountGameOverScreen,
  mountGalaxyHud,
  mountPauseMenu,
  mountPlanetPanel,
  mountSaveMenu,
  mountTimeControlBar,
  createTutorialController,
  mountTutorialCoachCard,
  type TutorialController,
  type MountedTutorialCoachCard,
  type TimeControlMultiplier,
} from '@ui/index';
import { Vector3 } from 'three';

import { createEndView, driftOn } from './battleEnd';
import {
  BATTLE_TARGET_BOUNDS,
  BATTLE_ZOOM_CONFIG,
  computeBackgroundFitZoomMax,
  createBattleCamera,
} from './battleCamera';
import { createCover, type Cover } from './cover';
import { loadBehind } from './downloads';
import type * as Multiplayer from './multiplayer';
import type { Stage } from './stage';

/** The connected peer of a multiplayer game, with the network code the game needs. */
export type MpGame = MpHandoff & { readonly net: typeof Multiplayer };

// The galaxy host. The dev shortcut (`?scene=galaxy`) AND the lobby's
// onResolve seam build it the same way (bootstrapSession is the single Session
// construction site). `resolvedGalaxy` + `binding` are produced upstream by
// `launchGalaxy` → `resolveLobbyGalaxy` (lobby.md).
export function runGalaxyHost(
  stage: Stage,
  lobbyResult: LobbyResult,
  resolvedGalaxy: GalaxyState,
  binding: FactionBinding,
  // Resume — battles that were mid-fight when this save was written. Empty
  // for a fresh new-game; populated from `SavedGame.activeBattles` on a
  // loaded save so `runGalaxyHost` can spin their BattleScenes back up.
  resumedBattles: readonly SavedBattle[],
  // MP hand-off (the connected WebRtcPeer + this client's role/id). Present
  // for both MP branches; `undefined` for single-player. When set, the session
  // runs `[LocalHumanPeer, WebRtcPeer]` (no AI) and a peer drop tears the
  // session down via the connection-lost modal.
  mp?: MpGame,
  resumedDifficulty?: AiDifficultyPresetName,
): void {
  const { root, renderer, stats, clock } = stage;
  const isMultiplayer = mp !== undefined;
  // GalaxyScene. A 2.5D render of the galaxy: planets, owner-tinted;
  // lanes between connected systems; faction-tinted fleet icons.
  //
  // The galaxy tick runs at 30 Hz via `core/clock.ts`. Opposing fleets /
  // garrison-only defenders meeting at a system spawn an `Encounter`;
  // the bus event drives `seedBattle` + `SceneManager.spawnBattle` per
  // architecture.md.
  //
  // The galaxy camera is its own scene-scoped namespace per
  // docs/galaxy-commands.md — the battle has a camera of its own. No
  // OrbitControls here on purpose: the scene must read as a map, and a
  // map doesn't tilt when it is dragged.
  //
  const scene = createScene();
  // PBR metal in the GLB ship models (battle ships + galaxy fleet icons, both
  // rendered under this host scene via the SceneManager) needs an environment
  // to reflect, else it renders near-black under scene lights alone.
  applyStudioEnvironment(scene, renderer);
  // `lobbyResult` + `binding` arrive as parameters (resolved by `launchGalaxy`
  // via the lobby's `resolveLobbyGalaxy` seam, lobby.md). The
  // `startingCreditsBonus` lever is applied to the AI faction's credits here —
  // the only place SP holds the full GalaxyState before the store wraps it; the
  // other three levers thread into `createCommanderAiPeer` below. New-game
  // only: a loaded save already encodes its credits, so the bonus is not
  // re-applied on the load-save branch. SP difficulty is the player's
  // `new-game/difficulty` pick, threaded on the `LobbyResult` (ai.md). Absent ⇒
  // the bootstrap default (Medium/normal): legacy saves omit the setting, and
  // an MP guest is a remote human so its preset is irrelevant (the
  // `applyAiStartingCreditsBonus` / `createCommanderAiPeer` wiring below is
  // SP-only anyway).
  const difficultyName =
    lobbyResult.kind === 'new-game'
      ? (lobbyResult.spDifficulty ?? DEFAULT_AI_DIFFICULTY)
      : (resumedDifficulty ?? DEFAULT_AI_DIFFICULTY);
  const aiDifficulty = aiDifficultyPresets[difficultyName];
  // The AI starting-credits handicap is an SP-only concept: in MP the guest
  // faction is a remote human, so no bonus is applied. Both MP clients skip it
  // identically, keeping the seeded galaxy byte-identical (the lockstep
  // precondition). A loaded save already encodes its credits, so the bonus is
  // never re-applied on the load branch either.
  const seededGalaxy =
    !isMultiplayer && lobbyResult.kind === 'new-game'
      ? applyAiStartingCreditsBonus(
          resolvedGalaxy,
          binding.guestFactionId,
          aiDifficulty.startingCreditsBonus,
        )
      : resolvedGalaxy;
  // Boot PAUSED (multiplier 0) for BOTH a new game and a loaded save, so the
  // player (and validation) can inspect the starting / restored state before
  // any sim-time elapses; SPACE / the time-control bar resumes to 1×. Pause is
  // a reducer concept (galaxy-commands.md): the lockstep gate + AI warmup still
  // run at base rate, only galaxy/battle time-stepping is frozen — so this
  // can't stall the gate. All initial-multiplier consumers (clock,
  // `currentTimeMultiplier`, the time-control bar) read from this store, so
  // setting it here is the single source of truth. (Time control is UI-local /
  // not persisted — persistence.md — so a loaded save legitimately starts at
  // this default rather than its saved cadence.)
  const store = createGalaxyStore({ galaxy: seededGalaxy, timeMultiplier: 0 });

  // SP local human's faction — the host faction from the lobby binding
  // (lobby.md). Hoisted to the top of the galaxy host so the battle
  // CameraController's `initialFollowTarget` and the galaxy keymap's `B`
  // hotkey share the same constant.
  const localFactionId: FactionId = binding.localFactionId;

  // Fog of war: the undirected system graph, built once (lanes are static) and
  // reused for the per-peer visible-systems derivation that gates capture
  // chimes below. The galaxy scene builds its own copy for rendering.
  const galaxyAdjacency = buildSystemAdjacency(store.getState().galaxy.hyperlanes);

  // Selection store is the UI-local single source of truth for what the
  // player has picked. Created before the scene so the scene can read the
  // current fleet selection each frame to draw route-preview lines (the
  // reconciler that keeps it in sync with sim lifecycle is wired below).
  const selectionStore = createSelectionStore();

  const galaxyScene = createGalaxyScene({
    store,
    showRegionLabels: resolvedGalaxy.era !== 'tutorial',
    aspect: window.innerWidth / window.innerHeight,
    canvas: renderer.domElement,
    localFactionId,
    getSelectedFleetIds: () => {
      const selection = selectionStore.getState().selection;
      return selection.kind === 'fleet' ? selection.fleetIds : [];
    },
  });
  attachResizeHandler(renderer, galaxyScene.camera, () => {
    galaxyScene.setLabelSize(window.innerWidth, window.innerHeight);
  });

  // System name labels: mount the CSS2D overlay over the canvas and size it to
  // the viewport. Null in headless paths. Visibility is toggled per-frame in
  // the render loop (hidden while a battle is in view).
  if (galaxyScene.labelRenderer !== null) {
    root.appendChild(galaxyScene.labelRenderer.domElement);
    galaxyScene.setLabelSize(window.innerWidth, window.innerHeight);
  }

  // Galaxy camera controller. Owns pan target + zoom factor; the keymap below
  // dispatches arrow-key pan / wheel zoom into it. Initial pose is the
  // scene's own framing (camera at `center + GALAXY_CAMERA_OFFSETS[era]`,
  // looking at `center`); the controller derives its `baseOffset` from the
  // camera's existing position so it stays in lockstep with `scene.ts`'s
  // constants without re-importing them.
  if (resolvedGalaxy.era === 'tutorial') {
    // The four-world sector should fill the usable space between HUD panels.
    galaxyScene.camera.position.sub(galaxyScene.center).multiplyScalar(0.7).add(galaxyScene.center);
    galaxyScene.camera.updateMatrixWorld();
  }
  const galaxyCameraController = createGalaxyCameraController({
    camera: galaxyScene.camera,
    initialTarget: galaxyScene.center,
  });

  // The spectator camera (battle.md, Watching): the local player can spectate
  // a live battle but cannot issue commands. The battle camera lives alongside
  // the galaxy camera for the lifetime of the GalaxyScene host — switching
  // view between galaxy / battle swaps which camera the renderer draws with
  // (and which camera keymap is attached per galaxy-commands.md).
  //
  // The battle camera is the shared `PlanarCameraController` configured
  // with battle-specific bounds + zoom range. Same arrow-key + cursor-anchored
  // wheel zoom feel as the galaxy view: a battle is flat (y=0), so it needs no
  // orbiting camera.
  const battleCamera = createBattleCamera(window.innerWidth / window.innerHeight);
  const battleCameraController = createPlanarCameraController({
    camera: battleCamera,
    initialTarget: new Vector3(0, 0, 0),
    bounds: BATTLE_TARGET_BOUNDS,
    zoom: BATTLE_ZOOM_CONFIG,
  });
  battleCameraController.setZoomMax(computeBackgroundFitZoomMax(battleCamera.aspect));
  attachResizeHandler(renderer, battleCamera, (aspect) => {
    battleCameraController.setZoomMax(computeBackgroundFitZoomMax(aspect));
  });

  // The selection store (created above, before the scene) is the UI-local
  // single source of truth for what the player has picked; this reconciler
  // keeps it in sync with sim-side ownership/lifecycle changes (e.g. a fleet
  // that died mid-tick auto-clears from selection).
  const selectionReconciler = createSelectionReconciler({
    galaxyStore: store,
    selectionStore,
  });
  void selectionReconciler; // dispose tied to scene lifetime

  // Feed the UI-local fleet selection into the galaxy scene so it draws a cyan
  // halo under each selected fleet (presentation-only — see scene.ts). A planet
  // or empty selection clears all halos. Pushed once now for the initial state,
  // then on every selection change via the subscribe below.
  const syncFleetSelection = (sel: Selection): void => {
    galaxyScene.setSelectedFleets(sel.kind === 'fleet' ? sel.fleetIds : []);
  };
  syncFleetSelection(selectionStore.getState().selection);

  // SceneManager owns the concurrent BattleScene instances spawned by
  // encounter detection AND the host-side composition: its `viewedRoot`
  // is the single child the host adds to the Three.js scene graph; on
  // each `view(target)` it swaps whichever managed scene's `renderRoot`
  // is attached underneath. The galaxy `ManagedScene` adapter exposes
  // `galaxyScene.renderRoot` so the manager attaches the galaxy subtree
  // on initial view and detaches it when the local player switches into
  // a battle.
  //
  // The custom factory overrides the SceneManager's default (which uses
  // `attachRender: false`, for sim-only use): in the galaxy host every
  // spawned `BattleScene` needs its renderRoot live so the
  // view-switcher can render the battle. `battleScenesByEncounter`
  // shadow-maps `encounterId → BattleScene` so the host can read
  // `BattleScene.world` for camera-controller attachment on
  // view-into-battle (the public `ManagedBattleScene` surface
  // intentionally hides the miniplex world; the host owns the leak by
  // tracking the inner reference here).
  //
  // Galaxy `tick` stays a no-op — galaxy advances via the SimAdapter's
  // `onTick` path wired below; `getCurrentTick` reads the store so
  // HUD / tests can poll the galaxy's tick through the manager.
  const battleScenesByEncounter = new Map<EncounterId, BattleScene>();
  // Resume — `encounterId → restored battle world + the tick to resume at`,
  // populated just before `spawnBattle` for each loaded mid-battle save and
  // consumed ONCE by the `createBattle` factory below (which builds the scene
  // over the restored world instead of materializing fresh). Empty for a fresh
  // new-game host, so the factory's resume branch never fires there.
  const pendingResume = new Map<
    EncounterId,
    { readonly world: BattleWorld; readonly startTick: number; readonly startedAtTick: number }
  >();
  // `onResult` handler the BattleScene factory hands to every spawned
  // battle. The handler depends on the SceneManager (for `endBattle`
  // dispatch), and the SceneManager's createBattle factory wires the
  // handler onto each new BattleScene's `onResult`. The factory is only
  // invoked from `spawnBattle`, which happens after both are
  // constructed, so a ref-indirection lets us build the SceneManager
  // first (capturing the ref) and assign the real handler afterwards.
  // The factory's onResult callback resolves `handlerRef.current` at
  // battle-end time — by which point it is set.
  const handlerRef: { current: ((r: BattleResult) => void) | null } = {
    current: null,
  };
  const galaxyAsManaged: ManagedScene = {
    tick: () => {
      /* galaxy ticks via SimAdapter.onTick, not SceneManager.tick */
    },
    get renderRoot() {
      return galaxyScene.renderRoot;
    },
    renderUpdate: () => galaxyScene.renderUpdate(),
    getCurrentTick: () => store.getState().galaxy.tick,
    dispose: () => galaxyScene.dispose(),
  };
  // Context-aware music director (src/audio/musicDirector.ts). It owns the
  // galaxy mood selection (exploration / peaceful / tension / war) from live
  // game state, with hysteresis so brief combat lulls don't thrash the
  // playlist. The SceneManager only tells it the viewed scene changed; the
  // director reads `getViewedKind` to decide battle-vs-galaxy. Declared with
  // a forward `let` for the SceneManager so the two can reference each other
  // (the director reads `sceneManager.getViewed()`; the SceneManager's music
  // adapter calls `musicDirector.notifyViewChanged()`). The director is
  // constructed first so it exists when the SceneManager fires its
  // construction-time view notification.
  const ownedPlanetCount = (galaxy: GalaxyState): number =>
    galaxy.planets.filter((p) => p.ownerId === localFactionId).length;
  // Forward holder: the director reads the SceneManager's viewed scene, and
  // the SceneManager's music adapter calls the director — so one must exist
  // first. Build the director first (so it's live when the SceneManager fires
  // its construction-time view notification) and back-fill the ref once the
  // SceneManager is constructed. `current` is null only during that
  // construction window, when the view is always the galaxy.
  const sceneManagerRef: { current: SceneManager | null } = { current: null };
  const musicDirector: MusicDirector = createMusicDirector({
    getEncounterCount: () => store.getState().galaxy.encounters.length,
    // The galaxy store is replaced wholesale every tick; gate the director's
    // re-evaluation on the two signals it actually consumes — active-encounter
    // count (war/tension) and the player's owned-planet count (exploration →
    // peaceful graduation) — so we don't re-evaluate on every tick.
    subscribeEncounters: (cb) =>
      store.subscribe((next, prev) => {
        if (
          next.galaxy.encounters.length !== prev.galaxy.encounters.length ||
          ownedPlanetCount(next.galaxy) !== ownedPlanetCount(prev.galaxy)
        ) {
          cb();
        }
      }),
    subscribeVictory: (cb) => {
      galaxyBus.on('game-victory', cb);
      return () => galaxyBus.off('game-victory', cb);
    },
    getViewedKind: () =>
      sceneManagerRef.current !== null && sceneManagerRef.current.getViewed() !== 'galaxy'
        ? 'battle'
        : 'galaxy',
    getOwnedPlanetCount: () => ownedPlanetCount(store.getState().galaxy),
  });

  // The end of a battle that the player watches (battleEnd.ts).
  const endView = createEndView();

  const sceneManager = createSceneManager({
    clock,
    stayAfterEnd: true,
    galaxy: galaxyAsManaged,
    // The SceneManager fires `setMusicScene(musicSceneFor(initialView))`
    // at construction and on every view change. That call can land BEFORE
    // the player has clicked anything, which browsers reject (the
    // AudioContext can't start, and the html5 audio node gets locked).
    // Defer through the audio-unlock gate so it queues until the first
    // gesture and runs immediately on every subsequent view change. We route
    // it into the music director rather than `setMusicScene` directly so the
    // director can resolve the finer galaxy mood from game context.
    setMusicScene: () => {
      whenAudioUnlocked(() => musicDirector.notifyViewChanged());
    },
    createBattle: (config, encounterId, { clock: factoryClock }) => {
      // Resume: if this encounter was loaded mid-battle, build the scene over
      // the restored world at the saved tick rather than materializing a
      // fresh fight from the config. Consumed once (delete) so a later
      // same-encounter spawn can't accidentally reuse it.
      const resume = pendingResume.get(encounterId);
      pendingResume.delete(encounterId);
      // The ships are usually here already. If not, the player may want to watch
      // in a moment. A failure is dealt with when they do (`waitForShips`).
      loadModels('ships').catch(() => {});
      const inner: BattleScene = createBattleScene({
        config,
        clock: factoryClock,
        encounterId,
        ...(resume !== undefined
          ? {
              initialWorld: resume.world,
              startTick: resume.startTick,
              startedAtTick: resume.startedAtTick,
            }
          : {}),
        // The view switcher mounts battles into the rendered scene
        // graph, so the InstancedShip + InstancedProjectile renderers
        // must be live. The host drives ticks via `SceneManager.tick →
        // battle.tick`, so the inner Session is constructed but never
        // `start()`-ed — there is no second simCb subscription on the
        // clock.
        attachRender: true,
        era: resolvedGalaxy.era,
        // Battle-end fold-back. Fires exactly once when the
        // BattleScene's end-condition check (battle.md) wipes a
        // faction; the handler calls `applyBattleResult` on the
        // current galaxy state, writes the result to the store, and
        // disposes this BattleScene via `sceneManager.endBattle`
        // (unless the local player is spectating: then it stays on
        // the screen a little longer, see `endView`).
        // `handlerRef.current` is set just
        // below — battles cannot resolve until sim ticks run, so by
        // the time onResult fires, the ref has been populated.
        onResult: (result) => {
          battleScenesByEncounter.delete(encounterId);
          if (sceneManager.getViewed() === encounterId) endView.start(inner.getCurrentTick());
          handlerRef.current?.(result);
        },
        // galaxy-commands.md. The host drives every battle via
        // `sceneManager.tick(_tick)` inside `galaxySim.onTick`, which
        // keeps firing while the sim multiplier is 0 (the clock paces
        // simCb at base rate when paused — see clock.ts). The galaxy
        // reducer freezes its own time-stepping on
        // `currentTimeMultiplier === 0`; the battle world must freeze
        // on the *same* signal or its ships keep moving / firing under
        // a "paused" clock. Wiring `isPaused` to the identical
        // `currentTimeMultiplier` the host threads into `galaxyTick`
        // keeps galaxy + every active battle paused and resumed on the
        // same committed tick.
        isPaused: () => currentTimeMultiplier === 0,
      });
      battleScenesByEncounter.set(encounterId, inner);
      const adapter: ManagedBattleScene = {
        tick: (simTick) => {
          // Only a finished battle that stays on the screen. A pause repeats the same tick.
          const driftsOn = inner.getResult() !== null && simTick > inner.getCurrentTick();
          inner.tick(simTick);
          if (driftsOn) driftOn(inner.world, simTick);
        },
        get renderRoot() {
          return inner.renderRoot;
        },
        // Without the ship models the simple shapes would be drawn, and stay.
        renderUpdate: (camera) => {
          if (modelsReady('ships')) inner.renderUpdate(camera);
        },
        getCurrentTick: () => inner.getCurrentTick(),
        getResult: () => inner.getResult(),
        addReinforcement: (factionId, ships, arrivalTick) =>
          inner.addReinforcement(factionId, ships, arrivalTick),
        sampleLiveShips: () => inner.sampleLiveShips(),
        sampleTacticalState: () => inner.sampleTacticalState(),
        dispose: () => {
          inner.dispose();
          battleScenesByEncounter.delete(encounterId);
        },
      };
      return adapter;
    },
  });
  scene.add(sceneManager.viewedRoot);
  // Back-fill the forward holder the music director reads for the viewed
  // scene (see `sceneManagerRef` above).
  sceneManagerRef.current = sceneManager;

  // Populate the ref the BattleScene factory's `onResult` closes over.
  // The handler is the single integration seam between
  // BattleScene.end-condition and the galaxy store: `applyBattleResult`
  // folds survivors back (per docs/architecture.md + fleets.md), the
  // store is replaced, and `sceneManager.endBattle` disposes the
  // BattleScene (snapping the view to galaxy if it was spectating). Per
  // the contract, `applyBattleResult` does NOT touch Planet.ownerId —
  // that's owned by the galaxy-tick capture rule.
  handlerRef.current = createBattleResultHandler({
    getGalaxy: () => store.getState().galaxy,
    setGalaxy: (next) => store.getState().setGalaxy(next),
    sceneManager,
    // Fan `battle-ended` onto galaxyBus after the fold-back so the autosave
    // subscriber (persistence.md) snapshots the post-battle galaxy. The bus
    // is the single fan-out site (parity with the SimAdapter emits below);
    // the handler stays bus-agnostic via this callback.
    onBattleEnded: (result) =>
      galaxyBus.emit('battle-ended', {
        encounterId: result.encounterId,
        outcome: result.outcome,
        durationTicks: result.durationTicks,
      }),
  });

  // Subscribe the encounter-spawn handoff: each `encounter-spawned` event
  // from the galaxy reducer is turned into a `seedBattle` call and a
  // `SceneManager.spawnBattle(config, encounter.id)` per architecture.md.
  bootstrapEncounterHandoff({
    sceneManager,
    getGalaxy: () => store.getState().galaxy,
  });

  // Subscribe the reinforcement-arrival handoff: each
  // `reinforcement-arrived` event from the galaxy reducer routes into
  // `SceneManager.getBattle(encounterId).addReinforcement(...)` on the
  // running battle, which spawns ship entities at the deterministic
  // bounds-edge for that faction per battle.md.
  bootstrapReinforcementHandoff({
    sceneManager,
  });

  // Resume — reconstruct any battles that were mid-fight when this save was
  // written. The loaded galaxy already carries the encounter rows (so the map
  // marker shows), but a freshly-loaded encounter fires no `encounter-spawned`
  // event. Without this the map would show a battle that isn't running. For
  // each SavedBattle we rehydrate its world into `pendingResume` and spawn
  // through the SAME SceneManager factory the live handoff uses, so the resumed
  // scene gets identical onResult / render / tick wiring — just over the
  // restored world at the saved tick. `seedBattle(galaxy, encounter)` rebuilds
  // the byte-identical config (seed + systemContext) the battle had originally;
  // the factory's `initialWorld` branch then skips materialization.
  {
    const loadedGalaxy = store.getState().galaxy;
    const encounterById = new Map(loadedGalaxy.encounters.map((e) => [e.id, e]));
    // Sorted for a deterministic spawn order (matches the SceneManager fan-out).
    const sortedResumes = [...resumedBattles].sort((a, b) =>
      a.encounterId < b.encounterId ? -1 : a.encounterId > b.encounterId ? 1 : 0,
    );
    for (const saved of sortedResumes) {
      const encounter = encounterById.get(saved.encounterId);
      if (encounter === undefined) {
        console.warn(
          `[load] resumed battle '${saved.encounterId}' has no matching encounter row; skipping`,
        );
        continue;
      }
      pendingResume.set(saved.encounterId, {
        world: rehydrateBattleWorld({
          entities: saved.entities,
          nextEntityId: saved.nextEntityId,
        }),
        startTick: saved.currentTick,
        startedAtTick: encounter.startedAtTick,
      });
      sceneManager.spawnBattle(seedBattle(loadedGalaxy, encounter), saved.encounterId);
    }
  }

  // Save — snapshot every currently-running BattleScene into the
  // `SavedBattle[]` the save envelope carries (persistence.md). Reads the live
  // scene registry lazily at write time; the per-encounter `battleSeed` comes
  // from the galaxy's encounter row (the determinism cross-check the loader
  // validates). Wired into BOTH the autosave subscriber and the in-game Save
  // menu below so a mid-battle save actually captures the fight instead of
  // writing an empty `activeBattles`.
  const getActiveBattles = (): readonly SavedBattle[] => {
    const galaxyNow = store.getState().galaxy;
    const seedByEncounter = new Map(galaxyNow.encounters.map((e) => [e.id, e.battleSeed]));
    const sources: ActiveBattleSource[] = [];
    for (const [encounterId, battleScene] of battleScenesByEncounter) {
      const battleSeed = seedByEncounter.get(encounterId);
      if (battleSeed === undefined) continue; // no encounter row — skip defensively
      sources.push({
        encounterId,
        battleSeed,
        world: battleScene.world,
        getCurrentTick: () => battleScene.getCurrentTick(),
      });
    }
    return collectActiveBattles(sources);
  };

  // Galaxy commands flow through the lockstep gate (galaxy-commands.md). The
  // Session owns the per-tick simCb on the clock; the SimAdapter's onTick is
  // where the galaxy reducer runs. Two peers in SP per sessions.md: the local
  // human (`SP_LOCAL_PEER_ID`) and the commander AI (`SP_AI_PEER_ID`). The peer
  // ↔ faction `binding` is a parameter (resolved by `launchGalaxy` →
  // `resolveLobbyGalaxy`, lobby.md); the Session is constructed by
  // `bootstrapSession` below.
  //
  // SP host = local peer. Non-host gate-locally enforcement on the time-control
  // bar / hotkeys uses `localPeerId !== hostPeerId`; both equal in SP, so the
  // bar is interactive and SPACE / `,` / `.` are bound.
  const localPeerId = binding.localPeerId;
  const hostPeerId = binding.hostPeerId;
  // Peer → faction binding from the lobby result (lobby.md). Reused by the
  // SimAdapter to lift wire `Command`s into `IssuedGalaxyCommand`s with
  // both `peerId` (for the host-only `time-control` auth) and `factionId`
  // (for ownership preconditions on every other command type).
  const peerToFaction = binding.peerToFaction;

  // Seed the clock to the store's authoritative multiplier so the first
  // sim tick uses the value the bar shows. Subsequent multiplier
  // changes flow through the lockstep gate (the host's
  // `time-control` command commits → `appliedTimeMultiplier` lands on
  // every peer's `GalaxyTickResult` → `clock.setMultiplier`).
  clock.setMultiplier(store.getState().timeMultiplier);

  // galaxy-commands.md. The host tracks the current sim multiplier here
  // and threads it into every `galaxyTick` call so the reducer knows
  // whether to advance time-stepping. The clock's multiplier and this
  // tracked value stay in sync — both are updated from the reducer's
  // `appliedTimeMultiplier` after each commit. Initial value mirrors
  // `clock.setMultiplier` above.
  let currentTimeMultiplier: SpeedMultiplier = store.getState().timeMultiplier;

  const galaxySim: SimAdapter = {
    onTick(_tick: number, routed: RoutedCommands): void {
      const issued = liftToIssuedGalaxyCommands(routed, peerToFaction);
      const {
        next,
        encounterEvents,
        capturedEvents,
        captureProgressEvents,
        buildQueuedEvents,
        buildCompleteEvents,
        appliedTimeMultiplier,
        reinforcementEvents,
        eliminationEvents,
        victoryEvents,
      } = galaxyTick(store.getState().galaxy, issued, hostPeerId, currentTimeMultiplier);
      // Apply the new state BEFORE fanning out `encounter-spawned`
      // events so the encounter handoff subscriber, which reads
      // `getGalaxy()` to call `seedBattle`, sees the post-tick state
      // (the same `GalaxyState` whose `encounters` array now contains
      // the freshly-minted `Encounter`).
      store.getState().setGalaxy(next);
      // Advance every *already-running* battle on this same committed sim tick
      // BEFORE the encounter handoff spawns the tick's new battles. Per
      // `docs/architecture.md`: a battle minted at the end of tick T runs its
      // first sim step at tick T+1; calling `sceneManager.tick` before the
      // spawn ensures fresh battles aren't double-advanced (one tick for spawn
      // + one for the immediate-following T+1). The galaxy adapter's `tick` is
      // a no-op (galaxy advanced in the `galaxyTick` call above), so this
      // fan-out only walks the existing battles in id-ascending order per the
      // SceneManager's determinism contract.
      //
      // Fan out the PERSISTED galaxy tick (`next.tick`), NOT the ephemeral
      // Session counter `_tick`. The Session restarts its counter at 0 every
      // launch (see `bootstrapSession` note below), but `GalaxyState.tick` is
      // saved and restored — so a battle's absolute-tick state (e.g.
      // `projectile.expiresAtTick`) stays on a continuous timeline across
      // save/load, and a resumed battle (startTick = its saved tick) ticks
      // contiguously. In a never-saved game both counters advance together, so
      // this is a no-op there; it only matters on resume.
      sceneManager.tick(next.tick);
      // Fan encounter-spawned events onto galaxyBus; the handoff
      // subscriber (above) calls `seedBattle` +
      // `SceneManager.spawnBattle` per `encounterHandoff.ts`.
      for (const event of encounterEvents) {
        galaxyBus.emit('encounter-spawned', event);
      }
      // Fan reinforcement-arrived events onto galaxyBus AFTER
      // `sceneManager.tick(_tick)` so the new ships appear in the
      // battle world at the start of the NEXT sim tick. Per
      // `docs/architecture.md`: a galaxy-tick output observed at end of
      // tick T spawns into the battle world at start of tick T+1. Edge
      // case (battle ends this same tick): if the battle was disposed
      // inside `sceneManager.tick(_tick)` (its `onResult` ran), the
      // reinforcement bridge's `getBattle(encounterId)` returns `null`
      // and the event is dropped — see `reinforcementHandoff.ts` for
      // the discussion.
      for (const event of reinforcementEvents) {
        galaxyBus.emit('reinforcement-arrived', event);
      }
      // Fog-of-war SFX gating (presentation-only, per-peer — each client gates
      // on its own `localFactionId`, so the deterministic sim/event stream is
      // untouched). Build the post-tick planet lookup + the local faction's
      // visible systems once, reused by the audio fan-out below.
      const planetByIdForSfx = new Map(next.planets.map((p) => [p.id, p] as const));
      const visibleSystemsForSfx = computeVisibleSystems(next, localFactionId, galaxyAdjacency);
      const planetSystemVisible = (planetId: PlanetId): boolean => {
        const p = planetByIdForSfx.get(planetId);
        return p !== undefined && visibleSystemsForSfx.has(p.systemId);
      };

      // Fan ownership-transition events onto galaxyBus (consumed by render-side
      // observers + the autosave trigger) UNCONDITIONALLY; that's not audio.
      // Only the `'planet.captured'` audio chime (audio.md) is fog-gated: play
      // it when the local faction is involved (you always learn of a capture
      // you took or lost) or the system is in sensor range.
      for (const event of capturedEvents) {
        galaxyBus.emit('planet-captured', event);
        const involvesLocal =
          event.fromOwnerId === localFactionId || event.toOwnerId === localFactionId;
        if (involvesLocal || planetSystemVisible(event.planetId)) {
          audioBus.emit('planet.captured', event);
        }
      }
      // Fan per-planet `capture.progress` events onto audioBus. The
      // capture-tick subscriber throttles per-planet (audio.md), so emitting at
      // full cadence is correct — the throttle lives in `audio/captureSfx.ts`,
      // not here. Fog: a capture in progress at a system you can't see stays
      // silent (a planet you own or are capturing is always in sensor range, so
      // meaningful progress still chimes).
      for (const event of captureProgressEvents) {
        if (planetSystemVisible(event.planetId)) {
          audioBus.emit('capture.progress', event);
        }
      }
      // Fan build-queue events onto the audio bus per audio.md. The chime
      // subscriber renders one chime per event. Fog: suppress chimes for ships
      // purchased/built by the enemy — only the local faction's own production
      // is audible (own planets are always visible).
      for (const event of buildQueuedEvents) {
        if (planetByIdForSfx.get(event.planetId)?.ownerId === localFactionId) {
          audioBus.emit('build.queued', event);
        }
      }
      for (const event of buildCompleteEvents) {
        if (planetByIdForSfx.get(event.planetId)?.ownerId === localFactionId) {
          audioBus.emit('build.complete', event);
        }
      }
      // Fan elimination + victory events onto galaxyBus. The autosave
      // subscriber (persistence.md) consumes `faction-eliminated` as one
      // of the three autosave triggers; `game-victory` is the
      // engine-side signal for any future UI/audio observer. Pure sim →
      // no UI imports here; the bus is the seam.
      for (const event of eliminationEvents) {
        galaxyBus.emit('faction-eliminated', event);
      }
      for (const event of victoryEvents) {
        galaxyBus.emit('game-victory', event);
      }
      // `time-control` reducer surfaces the multiplier the host
      // selected (last-applied-wins per galaxy-commands.md). Apply it
      // to the clock + tracked sim multiplier + store + bar after the
      // tick commits so every peer ends this tick with the same state.
      // The tracked `currentTimeMultiplier` is what the *next*
      // `galaxyTick` reads to decide whether time-stepping advances.
      if (appliedTimeMultiplier !== null) {
        currentTimeMultiplier = appliedTimeMultiplier;
        clock.setMultiplier(appliedTimeMultiplier);
        store.getState().setTimeMultiplier(appliedTimeMultiplier);
        timeBarState.setMultiplier(toTimeControlMultiplier(appliedTimeMultiplier));
      }
    },
  };

  // Peer set by topology (lobby.md, sessions.md). SP = [LocalHumanPeer,
  // AiPeer]; MP = [LocalHumanPeer, WebRtcPeer] with NO AI (two humans). Built
  // here and handed to the single construction site below.
  let peers: readonly Peer[];
  if (isMultiplayer) {
    // MP: the local self-loop peer (id = this client's worker id) + the
    // connected remote WebRtcPeer (id = the far end's worker id). Both clients
    // hold the same `{hostPeerId, guestPeerId}` pair, so the Scheduler flattens
    // commands identically (mpBootstrap.ts). No AI peer, no session RNG fork,
    // no starting-credits bonus — the guest faction is a remote human.
    peers = mp.net.buildMultiplayerPeers({
      localPeerId: binding.localPeerId,
      remotePeer: mp.peer,
    });
  } else {
    // The Tutorial scenario mounts an INERT enemy: the Marshalate faction must sit
    // still so the player can learn to attack a fleet and capture a world at
    // their own pace (the `src/ui/tutorial/` coach overlay drives the lesson).
    // The idle peer still acks the lockstep gate each tick, so the sim runs
    // normally — the Marshalate just never issues commands. Everything else (store,
    // session, UI) is identical to a normal SP game.
    const isTutorial = resolvedGalaxy.era === 'tutorial';
    let aiPeer: ReturnType<typeof createIdleAiPeer>;
    if (isTutorial) {
      aiPeer = createIdleAiPeer(SP_AI_PEER_ID);
    } else {
      // The AI driver's RNG MUST be a fork of the session-wide seeded RNG,
      // keyed on the peer id, so two AI peers can't accidentally share a
      // stream (ai.md). The session seed is fixed, so two SP runs with the
      // same orders get the same AI command stream.
      const sessionRng = new RngStream('session::0xa15ed');
      const aiRng = sessionRng.fork(`ai-driver:${SP_AI_PEER_ID}`);
      // Every difficulty uses the same commander planner; presets tune its
      // reaction cadence and opening credits (already applied above).
      aiPeer = createCommanderAiPeer({
        peerId: SP_AI_PEER_ID,
        factionId: binding.guestFactionId,
        rng: aiRng,
        cadenceK: aiDifficulty.cadenceK,
        cadenceJitterTicks: aiDifficulty.cadenceJitterTicks,
        perfectInfo: aiDifficulty.perfectInfo,
      });
    }
    // SP peer set per lobby.md — [LocalHumanPeer, AiPeer].
    peers = buildSinglePlayerPeers(binding, aiPeer);
  }
  // The single galaxy-Session construction site (lobby.md). `bootstrapSession`
  // constructs the Session over the peer set and calls `session.start()`
  // internally; `softPausable` is derived from `lobbyResult.mode` ('sp' ⇒ true,
  // so the PauseMenu soft-pauses).
  const galaxySession = bootstrapSession(lobbyResult, peers, {
    clock,
    sim: galaxySim,
    // MP: inputDelay sized from the connect-time RTT probe (launchGalaxy →
    // MpHandoff.recommendedInputDelay); undefined (SP, or probe fallback)
    // keeps DEFAULT_INPUT_DELAY.
    inputDelay: mp?.recommendedInputDelay,
    // No startTick override: runGalaxyHost starts the clock at tick 0 (the
    // lobby kept it stopped), so the default 0 matches the AI peer's tick-0
    // warmup — passing a non-zero clock tick here would stall the gate. The
    // AI reads the galaxy state itself as its snapshot.
    getSnapshot: () => store.getState().galaxy as unknown as GalaxySnapshot,
  });

  // Autosave subscriber (persistence.md). Subscribes to the three significant
  // events on `galaxyBus` and debounce-writes the reserved `'autosave'` slot.
  // `getGalaxy` and `getActiveBattles` are read lazily at flush time so the
  // save captures the latest committed galaxy AND any battles running at that
  // moment. Created before the `era-started` emit below so the campaign's
  // starting point is captured.
  // Both manual and automatic saves preserve the active single-player preset.
  const saveCampaign: typeof saveGame = (slot, galaxy, battles, host, opts) =>
    saveGame(slot, galaxy, battles, host, {
      ...opts,
      ...(!isMultiplayer ? { spDifficulty: difficultyName } : {}),
    });
  const autosave = createAutosaveSubscriber({
    saveGame: saveCampaign,
    bus: galaxyBus,
    getGalaxy: () => store.getState().galaxy,
    getActiveBattles,
    hostFactionId: binding.hostFactionId,
  });

  // Emit `era-started` once now that the Session has started (parity with
  // persistence.md `session.eraStarted`). Fires for both a fresh new-game
  // and a resumed load; the autosave subscriber treats it as the "era
  // start" trigger and snapshots the starting point into the slot.
  galaxyBus.emit('era-started', {
    era: binding.era,
    hostFactionId: binding.hostFactionId,
  });

  // Shared "return to lobby" teardown. Both the GameOverScreen *Return to lobby*
  // button and the PauseMenu *Quit to lobby* button funnel through this one
  // idempotent helper so they unwind the session identically (sessions.md /
  // lobby.md). `remountLobby` is a full page reload, so the SceneManager and
  // LobbyRoot never coexist. Tutorial overlay (mounted further below for the
  // tutorial era only). Declared here as `let` so the shared teardown can
  // dispose its bus subscription + Solid root; assigned at the mount site.
  // Undefined for every non-tutorial game.
  let tutorial: TutorialController | undefined;
  let tutorialMount: MountedTutorialCoachCard | undefined;

  const returnToLobby = createReturnToLobby({
    disposeSession: () => {
      // Detach the autosave subscriber + cancel any pending save before the
      // Session unwinds, so a debounced write can't fire against a torn-down
      // store after quit-to-lobby.
      autosave.dispose();
      galaxySession.stop();
      // Detach the tutorial bus subscription + Solid root (no-op when absent).
      tutorial?.dispose();
      tutorialMount?.dispose();
      battleTacticalPanel?.dispose();
      // Restore pause-on-hide for whatever boots next (defensive: returnToLobby
      // currently reloads the page, but don't rely on that to reset the flag).
      stage.pauseWhenHidden();
    },
    disposeSceneManager: () => {
      musicDirector.dispose();
      sceneManager.dispose();
    },
    remountLobby: () => window.location.reload(),
  });

  // PauseMenu state. In SP the menu soft-pauses: opening it calls
  // `galaxySession.setPaused(true)`, which holds the lockstep gate (the SP
  // Session is `softPausable`), and Resume releases it. In MP the Session is
  // NOT soft-pausable (a held gate would stall the remote peer —
  // bootstrapSession derives `softPausable` from `result.mode`), so the menu is
  // overlay-only (sim keeps ticking) with the "game continues" note.
  // `setPaused` is a no-op on a non-softPausable Session, so wiring it
  // unconditionally is safe. Created before `buildGalaxyKeymap` (below) because
  // the ESC chain's open/close-game-menu layers route into it.
  const isMultiplayerSession = isMultiplayer;
  const pauseMenuState = createPauseMenuState({
    multiplayer: isMultiplayerSession,
    setPaused: (paused) => galaxySession.setPaused(paused),
  });

  // In-game SAVE menu (persistence.md). Opened from the PauseMenu's "Save game"
  // button (no dedicated hotkey — wired below). Writes the REAL idb-backed slots
  // via
  // the engine defaults; `getGalaxy` reads the latest committed state lazily and
  // `hostFactionId` rides into the envelope (lobby.md). The Session is
  // soft-paused around each write so no tick commits across the snapshot
  // (sessions.md) — except when the PauseMenu already holds the gate
  // (`isPaused`), so a quick save while paused never resumes the game underneath
  // the pause overlay. `getActiveBattles` snapshots any running battles so a
  // mid-fight save captures the live battle worlds, not just the galaxy.
  const saveMenuState = createSaveMenuState({
    saveGame: saveCampaign,
    getGalaxy: () => store.getState().galaxy,
    getActiveBattles,
    hostFactionId: binding.hostFactionId,
    setPaused: (paused) => galaxySession.setPaused(paused),
    isPaused: () => pauseMenuState.open(),
  });

  // Player-facing time-control bar (galaxy-commands.md). Mounted on the
  // `#hud` overlay root; its `pointer-events: auto` overrides the
  // root's `pointer-events: none`. Click → submit `time-control` via
  // Session; the multiplier lands on the clock after the command
  // commits at the lockstep gate (see SimAdapter above). In MP only the
  // host's bar is enabled (`disabled` below).
  const galaxyHudRoot = document.getElementById('hud');
  if (galaxyHudRoot === null) {
    throw new Error('#hud mount point missing from index.html');
  }
  const timeBarState = createTimeControlBarState({
    initialMultiplier: toTimeControlMultiplier(store.getState().timeMultiplier),
  });
  // Shared SPACE-resume target across galaxy↔battle view switches. switchView
  // disposes + recreates the time-control hotkeys on every switch (the galaxy
  // keymap's set and the battle-view standalone set), so the "resume to this
  // speed" memory must live OUTSIDE those instances — otherwise pausing at 4×,
  // switching views, and SPACE-unpausing snaps to 1× (the fresh instance saw a
  // paused clock and couldn't recover the speed). Initialised to the bar's
  // speed (or 1× when paused) and kept non-zero by the hotkeys.
  const timeResumeTarget: { current: TimeControlMultiplier } = {
    current: timeBarState.multiplier() === 0 ? 1 : timeBarState.multiplier(),
  };
  const submitTimeControl = (multiplier: TimeControlMultiplier): void => {
    // Pure Session.submit — no local clock bypass. Pause is a reducer
    // concept (galaxy-commands.md): the clock never halts at
    // multiplier=0, so the gate keeps draining `localPending` and the
    // reducer's `appliedTimeMultiplier` round-trip (see
    // `SimAdapter.onTick` above) is what updates the tracked sim
    // multiplier on every peer. SP and MP behave identically here —
    // there is no per-topology branch.
    galaxySession.submit({
      scope: { kind: 'galaxy' },
      type: 'time-control',
      payload: { mode: multiplierToMode(multiplier) },
    });
  };
  mountTimeControlBar(galaxyHudRoot, {
    state: timeBarState,
    onSelect: submitTimeControl,
    // Only the host sets the speed. In SP the local player is the host.
    disabled: () => localPeerId !== hostPeerId,
  });

  // Galaxy-scoped keymap. Composes:
  //   - SPACE / `,` / `.` time-control hotkeys (galaxy-commands.md).
  //     Non-host gate-locally short-circuits via `disabled`.
  //   - Arrow-key pan, drag-pan + wheel zoom against
  //     `galaxyCameraController`. The keymap dispatches per-frame pan
  //     deltas + accumulated wheel deltas; `keymap.update()` runs once
  //     per render frame in the clock callback below, before
  //     `galaxyCameraController.update()` applies the resulting state to
  //     the Three camera.
  //   - `Esc` clears selection. With nothing selected it opens the
  //     PauseMenu, see `onOpenGameMenu` below.
  //   - `B` opens the build picker on a friendly-planet selection — not
  //     wired here: the panel's "Build" button does it.
  // Wheel listener attaches to the canvas so scrolling outside the
  // viewport doesn't zoom.
  // The galaxy keymap is a `let` because the view switcher disposes and
  // re-creates it on view changes: the scene in view owns the camera
  // hotkeys (galaxy-commands.md). On entry to a battle the galaxy keymap
  // is disposed (so arrow pan / wheel zoom / `B` / Esc / `,` / `.` /
  // SPACE stop firing while spectating); on return to galaxy a fresh
  // instance is constructed and `update()` resumes in the render loop.
  // The battle-side counterpart (`battleCameraKeymap`) is created on
  // view-into-battle and disposed on return.
  const buildGalaxyKeymap = (): GalaxyKeymap =>
    createGalaxyKeymap({
      timeControl: {
        getCurrent: () => timeBarState.multiplier(),
        dispatch: submitTimeControl,
        disabled: () => localPeerId !== hostPeerId,
        resumeTarget: timeResumeTarget,
      },
      getSelection: () => selectionStore.getState().selection,
      getPlanet: (planetId: PlanetId) =>
        store.getState().galaxy.planets.find((p) => p.id === planetId),
      clearSelection: () => selectionStore.getState().clear(),
      // The ESC priority chain's modal + game-menu layers drive the
      // PauseMenu (galaxy-commands.md). ESC over an open menu closes it
      // (layer 1, highest priority); ESC with no modal and nothing selected
      // opens it (layer 3). So ESC toggles the PauseMenu.
      onCloseModal: () => {
        // Top-down: ESC peels one overlay layer at a time. The SAVE overlay
        // sits ABOVE the PauseMenu (z 910 > 900), so when both are open ESC
        // closes Save first (back to the still-open, still-paused PauseMenu);
        // a second ESC then closes the PauseMenu and resumes.
        if (saveMenuState.open()) {
          saveMenuState.closeMenu();
          return true;
        }
        if (pauseMenuState.open()) {
          pauseMenuState.closeMenu();
          return true;
        }
        return false;
      },
      onOpenGameMenu: () => pauseMenuState.openMenu(),
      localFactionId,
      // Fleet-command hotkeys (G / D / S / Delete / F) — galaxy-commands.md.
      // Reuses `getSelection` / `getPlanet` / `localFactionId` above. Per-ship
      // sub-selection (for `D`) is read from the fleet panel's signal.
      // Suppressed while the PauseMenu / SaveMenu is open.
      fleetActions: {
        getGalaxy: () => store.getState().galaxy,
        getSelectedShipIds: () => fleetPanelState.selectedShipIds(),
        mintFleetId,
        submit: submitGalaxyCommand,
        // `F` deploys the garrison into a new fleet — switch the selection to
        // it so orders can be issued without re-clicking the fleet icon.
        selectFleet: (fleetId) =>
          selectionStore.getState().select({ kind: 'fleet', fleetIds: [fleetId] }),
        isInputBlocked: () => pauseMenuState.open() || saveMenuState.open(),
      },
      camera: {
        // Galaxy camera: arrow-key pan (frees the WASD letters for the fleet
        // hotkeys) and middle-mouse grab-drag.
        panKeySet: 'arrows',
        enableDragPan: true,
        dispatch: {
          pan: (dx, dy) => galaxyCameraController.pan(dx, dy),
          // Cursor-anchored zoom: `anchor` carries the latest wheel-event
          // cursor NDC so the world point under the mouse stays pinned across
          // the zoom step, like an online map.
          zoom: (delta, anchor) => galaxyCameraController.zoom(delta, anchor),
        },
      },
      canvas: renderer.domElement,
    });
  // Built below, once `fleetPanelState` / `mintFleetId` / `submitGalaxyCommand`
  // (referenced by the fleet-action hotkeys) are in scope. The view-switcher
  // and render loop are defined/started later, so the keymap exists before any
  // `update()` / `switchView` call.
  let galaxyKeymap: GalaxyKeymap | null = null;
  let battleCameraKeymap: CameraKeymap | null = null;
  // Time-control hotkeys (SPACE / `,` / `.`) while spectating a battle.
  // The galaxy keymap composes its own copy and is disposed on battle
  // entry (galaxy-commands.md swaps the *camera* binding map), which
  // would otherwise leave pause/speed unreachable from the battle view —
  // yet time-control is a galaxy-wide concern, not a camera binding, and
  // the host still owns the sim clock while spectating. This standalone
  // instance keeps SPACE pausing both galaxy + battle from either view;
  // it dispatches the identical `submitTimeControl` thunk and honors the
  // same host-only gate as the bar and the galaxy keymap.
  let battleTimeControlHotkeys: TimeControlHotkeys | null = null;

  // "Battles in progress" panel. Mounted on the same `#hud` root as the
  // rest of the overlays; the panel positions itself bottom-left (clear
  // of the HUD top-left, time-control bar top-center, and planet/fleet
  // panels top-right). Rows reflect `sceneManager.listBattles()` joined
  // against `galaxy.encounters` (the encounter rows carry `systemId` +
  // `startedAtTick` per architecture.md). The list state is updated
  // each render frame from the render-loop callback below;
  // `applyBattlesListEntries` diffs against the previous frame so the
  // Solid signal only re-emits when the active-battle set actually
  // changed.
  const battlesListState = createBattlesListState({
    initialViewedTarget: sceneManager.getViewed(),
    initialCurrentTick: store.getState().galaxy.tick,
  });

  // The view-switcher. Owns the scene-scoped keymap swap
  // (galaxy-commands.md). This helper sequences:
  //
  //   1. Dispose the now-outgoing scene's keymap. Galaxy → battle disposes
  //      `galaxyKeymap` (arrow pan / drag-pan / wheel zoom / `B` /
  //      `G` `D` `S` `Delete` `F` / Esc / `,` / `.` / SPACE stop firing);
  //      battle → galaxy disposes `battleCameraKeymap` (arrow-key pan /
  //      drag-pan / wheel zoom stop firing).
  //   2. Call `SceneManager.view(target)`. This swaps the attached
  //      child of `viewedRoot` (galaxy ↔ battle renderRoot) AND
  //      crossfades music to the right loop.
  //   3. Attach the incoming scene's keymap. Galaxy uses the full
  //      `createGalaxyKeymap` composition (camera + ESC + `B` + time-
  //      control); battle uses a plain `createCameraKeymap` against the
  //      battle planar controller — identical arrow-key/drag/wheel feel,
  //      none of the galaxy-specific selection or hotkey machinery.
  //   4. Sync the panel's `viewedTarget` signal so "Back to galaxy"
  //      toggles in lockstep with the actual SceneManager view state.
  // Escape goes back to the map, like the button. The galaxy keymap, which
  // handles Escape there, is off while spectating.
  const leaveBattleOnEscape = (e: KeyboardEvent): void => {
    if (e.code !== 'Escape' || e.defaultPrevented || isEditableTarget(e.target)) return;
    e.preventDefault();
    if (saveMenuState.open()) saveMenuState.closeMenu();
    else switchView('galaxy');
  };

  let shipsCover: Cover | null = null;
  const waitForShips = (battle: EncounterId): void => {
    if (modelsReady('ships')) return;
    const cover = createCover({ seeThrough: true });
    shipsCover = cover;
    void loadBehind(cover, () => loadModels('ships'), { inGame: true }).then((loaded) => {
      cover.remove();
      if (loaded === null && battlesListState.viewedTarget() === battle) switchView('galaxy');
    });
  };

  const switchView = (target: ViewTarget): void => {
    // Guard against the panel's view-target (the host's canonical record)
    // rather than the SceneManager's. When the SceneManager went back to the
    // galaxy on its own, bypassing this helper, a subsequent
    // `switchView('galaxy')` (driven by the render-loop reconciler below) sees
    // `sceneManager` already on galaxy but the host's keymap + panel state
    // still parked on the dead encounter. Comparing against `battlesListState` lets us
    // complete the sync (dispose battle keymap, install galaxy keymap,
    // clear the panel target) without trying to re-navigate.
    if (battlesListState.viewedTarget() === target) return;
    shipsCover?.remove();
    shipsCover = null;
    // 1. Tear down the outgoing keymap.
    galaxyKeymap?.dispose();
    galaxyKeymap = null;
    battleCameraKeymap?.dispose();
    battleCameraKeymap = null;
    battleTimeControlHotkeys?.dispose();
    battleTimeControlHotkeys = null;
    window.removeEventListener('keydown', leaveBattleOnEscape);
    // 2. Flip the scene + crossfade music. Throws if `target` is an
    //    unknown encounter id (SceneManager.view contract); the
    //    `BattlesListPanel` only dispatches ids that came from
    //    `sceneManager.listBattles()` this frame, so the throw is a
    //    defensive guard against a stale click between the panel
    //    sample and the dispatch.
    sceneManager.view(target);
    // 3. Attach the incoming keymap.
    if (target === 'galaxy') {
      galaxyKeymap = buildGalaxyKeymap();
    } else {
      battleCameraKeymap = createCameraKeymap({
        // Match the galaxy camera scheme: arrow-key pan, middle-mouse
        // drag-pan, cursor-anchored wheel zoom.
        panKeySet: 'arrows',
        enableDragPan: true,
        dispatch: {
          pan: (dx, dy) => battleCameraController.pan(dx, dy),
          zoom: (delta, anchor) => battleCameraController.zoom(delta, anchor),
        },
        canvas: renderer.domElement,
      });
      // SPACE / `,` / `.` pause + speed control while spectating. Same
      // canonical readback (`timeBarState.multiplier()`), same dispatch
      // thunk, and same host-only gate as the galaxy keymap — pausing
      // here freezes the galaxy reducer AND, via the battle's `isPaused`
      // predicate, the spectated battle world.
      battleTimeControlHotkeys = createTimeControlHotkeys({
        getCurrent: () => timeBarState.multiplier(),
        dispatch: submitTimeControl,
        disabled: () => localPeerId !== hostPeerId,
        resumeTarget: timeResumeTarget,
      });
      window.addEventListener('keydown', leaveBattleOnEscape);
    }
    // 4. Mirror the new view target onto the panel signal.
    battlesListState.setViewedTarget(target);
    galaxyHudHost.style.display = target === 'galaxy' ? '' : 'none';
    updatePanelVisibility(selectionStore.getState().selection);
    if (target !== 'galaxy') waitForShips(target);
  };

  // Standalone host div for the panel — gives Solid its own root so a
  // future hot-swap can `dispose()` the panel
  // without unmounting the HUD or time-control bar that share the
  // `#hud` parent.
  const battlesListPanelHost = document.createElement('div');
  galaxyHudRoot.appendChild(battlesListPanelHost);
  mountBattlesListPanel(battlesListPanelHost, {
    state: battlesListState,
    onView: switchView,
  });

  const tacticalPanelHost = document.createElement('div');
  galaxyHudRoot.appendChild(tacticalPanelHost);
  const battleTacticalPanel = mountBattleTacticalPanel(tacticalPanelHost, {
    onFocus: (position) => battleCameraController.focus(position, 0.5),
    onOverview: (positions) => {
      if (positions.length === 0) return;
      const minX = Math.min(...positions.map((p) => p.x));
      const maxX = Math.max(...positions.map((p) => p.x));
      const minZ = Math.min(...positions.map((p) => p.z));
      const maxZ = Math.max(...positions.map((p) => p.z));
      const span = Math.max((maxX - minX) / battleCamera.aspect, maxZ - minZ);
      battleCameraController.focus(
        { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 },
        Math.max(0.55, span / 650),
      );
    },
  });
  let tacticalSampleTick = -1;
  let tacticalSampleView: ViewTarget = 'galaxy';
  let tacticalTitle = 'Tactical view';

  // PlanetPanel and FleetPanel (galaxy-commands.md). The two panels are
  // mounted on the same #hud root as the bar — Solid's reactive `state`
  // accessors mean the panel re-renders only when its own `selection` /
  // `galaxy` signals change, so a fleet panel sitting dormant
  // (selection.kind = 'planet') costs nothing per frame.
  // `localFactionId` is hoisted above the keymap; reused here.
  const planetPanelState = createPlanetPanelState({
    initialGalaxy: store.getState().galaxy,
  });
  const fleetPanelState = createFleetPanelState({
    initialGalaxy: store.getState().galaxy,
  });
  // Both panel states are fed their galaxy snapshot from the render
  // callback (below) rather than from `store.subscribe`, so the snapshot
  // can carry the live-battle HP overlay (`overlayActiveBattles`) while a
  // fight is ongoing. The render callback runs every frame and re-reads
  // `store.getState().galaxy`, so panels stay as fresh as before; the
  // `lastFedPanelGalaxy` reference guard keeps idle frames from churning
  // the panel signals.
  selectionStore.subscribe((next) => {
    planetPanelState.setSelection(next.selection);
    fleetPanelState.setSelection(next.selection);
    updatePanelVisibility(next.selection);
    syncFleetSelection(next.selection);
  });

  // Per-host id mints. Both generators are seeded with the local peer
  // id so ids from two peers never collide (galaxy-commands.md /
  // fleets.md).
  const mintOrderId = createBuildOrderIdGenerator(localPeerId);
  const mintFleetId = createFleetIdGenerator(localPeerId);

  // Submit helper threaded into both panels and the input handlers —
  // mirrors `submitTimeControl` above but for non-time-control galaxy
  // commands (build / route / deploy / split / merge / transfer / scuttle).
  const submitGalaxyCommand = (cmd: {
    readonly scope: { readonly kind: 'galaxy' };
    readonly type: string;
    readonly payload: unknown;
  }): void => {
    galaxySession.submit(cmd);
  };

  // Now that the fleet-action dependencies (`fleetPanelState`, `mintFleetId`,
  // `submitGalaxyCommand`) are in scope, build the initial galaxy keymap. The
  // view-switcher rebuilds it on every battle→galaxy return via the same
  // closure (galaxy-commands.md).
  galaxyKeymap = buildGalaxyKeymap();

  // Both panels position themselves at `top: 60px; right: 12px` and
  // would visually overlap if both were rendered at once. Per
  // galaxy-commands.md selection is mutually exclusive (planet OR fleet
  // OR none), so at most one is *meaningful* at a time — but each panel
  // always renders its outer container (with an empty-state body when
  // its selection kind doesn't match). Wrap each in a host div whose
  // `display` we toggle off the selection store; the panels themselves
  // remain unchanged.
  const planetPanelHost = document.createElement('div');
  const fleetPanelHost = document.createElement('div');
  galaxyHudRoot.appendChild(planetPanelHost);
  galaxyHudRoot.appendChild(fleetPanelHost);

  // Music player pill (top-right corner) — thin view over the music engine
  // (skip + manual track selection, src/ui/musicPlayer.ts). Lives for the
  // whole in-game session across galaxy/battle view switches; torn down with
  // the rest of the HUD by the return-to-lobby page reload.
  const musicPlayerHost = document.createElement('div');
  galaxyHudRoot.appendChild(musicPlayerHost);
  mountMusicPlayer(musicPlayerHost);

  const updatePanelVisibility = (selection: Selection): void => {
    const onGalaxy = sceneManager.getViewed() === 'galaxy';
    planetPanelHost.style.display = onGalaxy && selection.kind === 'planet' ? '' : 'none';
    fleetPanelHost.style.display = onGalaxy && selection.kind === 'fleet' ? '' : 'none';
  };
  updatePanelVisibility(selectionStore.getState().selection);

  mountPlanetPanel(planetPanelHost, {
    onClose: () => selectionStore.getState().clear(),
    state: planetPanelState,
    localFactionId,
    submit: submitGalaxyCommand,
    mintOrderId,
    mintFleetId,
    selectFleet: (fleetId) =>
      selectionStore.getState().select({ kind: 'fleet', fleetIds: [fleetId] }),
  });
  mountFleetPanel(fleetPanelHost, {
    onClose: () => selectionStore.getState().clear(),
    state: fleetPanelState,
    localFactionId,
    submit: submitGalaxyCommand,
    mintFleetId,
    deselectFleet: (fleetId) => selectionStore.getState().deselectFleet(fleetId),
  });

  // Marquee rect overlay — a single absolutely-positioned div the
  // marquee handler resizes / hides as the player drags. Pointer-events
  // disabled so it never intercepts the click stream that drives the
  // selection itself.
  const marqueeOverlay = document.createElement('div');
  marqueeOverlay.dataset.testid = 'marquee-rect';
  marqueeOverlay.style.cssText = [
    'position: fixed',
    'pointer-events: none',
    'border: 1px dashed rgba(180, 210, 240, 0.85)',
    'background: rgba(120, 160, 220, 0.12)',
    'z-index: 50',
    'display: none',
  ].join('; ');
  document.body.appendChild(marqueeOverlay);

  // Marquee + single-click selection. Wires the LMB pipeline
  // (planet-first → fleet-second → empty-marquee) onto the renderer's
  // canvas. Hit-test predicates raycast against the GalaxyScene's
  // planet / fleet meshes; the selection store is the sink.
  const marqueeHandlers = createMarqueeHandlers({
    target: renderer.domElement,
    hitTestPlanet: (x, y) => galaxyScene.pickPlanetAt(x, y),
    hitTestFleet: (x, y) => galaxyScene.pickFleetAt(x, y),
    getFleetIconCenter: (fleetId) => galaxyScene.projectFleetIconCenter(fleetId),
    getGalaxy: () => store.getState().galaxy,
    localFactionId,
    setSelection: (next: Selection) => selectionStore.getState().select(next),
    // Lets SHIFT-click / SHIFT-marquee merge with the live selection.
    getSelection: () => selectionStore.getState().selection,
    onMarqueeRectChange: (rect) => {
      if (rect === null) {
        marqueeOverlay.style.display = 'none';
        return;
      }
      marqueeOverlay.style.display = 'block';
      marqueeOverlay.style.left = `${rect.min.x}px`;
      marqueeOverlay.style.top = `${rect.min.y}px`;
      marqueeOverlay.style.width = `${rect.max.x - rect.min.x}px`;
      marqueeOverlay.style.height = `${rect.max.y - rect.min.y}px`;
    },
  });
  void marqueeHandlers; // dispose tied to scene lifetime

  // RMB-on-planet → RouteFleetCommand. Same canvas target as the
  // marquee handler; they don't fight because the marquee handler
  // listens to mousedown/mousemove/mouseup (LMB) and this one listens
  // to contextmenu (RMB).
  const galaxyHandlers = createGalaxyHandlers({
    target: renderer.domElement,
    hitTestPlanet: (x, y) => galaxyScene.pickPlanetAt(x, y),
    getSelection: () => selectionStore.getState().selection,
    getGalaxy: () => store.getState().galaxy,
    submit: submitGalaxyCommand,
  });
  void galaxyHandlers; // dispose tied to scene lifetime

  // Suppress the browser's default context menu on the canvas
  // unconditionally — `createGalaxyHandlers` only preventDefaults when
  // the click hits a planet, so RMB on empty space (starfield, lane, gap
  // between planets) lets the OS / browser menu show through.
  // Image-elements like the starfield plane also offer "Save image as…"
  // by default; suppressing at the canvas covers all of these.
  renderer.domElement.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  // Productionized galaxy HUD — left-side command-center. Surfaces
  // credits + per-second rate (income - maintenance for the local
  // faction), the full system/fleet rosters, a "docked fleets" cross
  // cut, and every in-progress build queue with a live ETA. Click
  // handlers route through the shared `selectionStore` so a HUD click
  // opens PlanetPanel / FleetPanel on the right just like clicking
  // in the 3D scene. The battle HUD (`createHudState` / `mountHud`)
  // is still mounted on the battle scene branch above; this is the
  // galaxy-mode counterpart.
  const initialGalaxy = store.getState().galaxy;
  const localFaction =
    initialGalaxy.factions.find((f) => f.id === localFactionId) ?? initialGalaxy.factions[0]!;
  const galaxyHudState = createGalaxyHudState({
    localFactionId,
    localFactionColor: localFaction.color,
    localFactionName: localFaction.name,
  });
  const galaxyHudHost = document.createElement('div');
  galaxyHudRoot.appendChild(galaxyHudHost);
  mountGalaxyHud(galaxyHudHost, {
    opponentLabel:
      !isMultiplayer && resolvedGalaxy.era !== 'tutorial'
        ? `AI · ${DIFFICULTIES[difficultyName].label}`
        : undefined,
    state: galaxyHudState,
    systemName: (systemId) => getSystemName(systemId, store.getState().galaxy),
    onSelectPlanet: (planetId) => selectionStore.getState().select({ kind: 'planet', planetId }),
    // SHIFT-click a fleet row → additive toggle (matches the 3D
    // SHIFT-click gesture); plain click → single-fleet select.
    onSelectFleet: (fleetId, additive) => {
      const sel = selectionStore.getState();
      if (additive) sel.toggleFleet(fleetId);
      else sel.select({ kind: 'fleet', fleetIds: [fleetId] });
    },
  });

  // Game-over overlay. Subscribes to `game-victory` on `galaxyBus` and
  // shows Victory / Defeat / Draw from the local faction's perspective; the
  // scenes keep ticking underneath (the game is over, not paused). "Return
  // to lobby" runs the shared `returnToLobby` teardown above (dispose
  // Session → tear down SceneManager → remount lobby), the same path
  // PauseMenu's *Quit to lobby* uses.
  const gameOverHost = document.createElement('div');
  galaxyHudRoot.appendChild(gameOverHost);
  mountGameOverScreen(gameOverHost, {
    localFactionId,
    resolveFactionName: (id) => store.getState().galaxy.factions.find((f) => f.id === id)?.name,
    tutorial: resolvedGalaxy.era === 'tutorial',
    onReturnToLobby: returnToLobby,
  });

  // Tutorial coach overlay — only for the Tutorial era. The controller listens
  // one-way on `galaxyBus` and is fed the latest galaxy snapshot + selection
  // each render frame (below); the card shows the active step, a spotlight, and
  // Next/Skip. It sits at z 800 (below the GameOverScreen) so a Victory always
  // wins the screen. Teardown disposes both via the shared `returnToLobby`.
  if (resolvedGalaxy.era === 'tutorial') {
    tutorial = createTutorialController({ localFactionId });
    const tutorialHost = document.createElement('div');
    galaxyHudRoot.appendChild(tutorialHost);
    tutorialMount = mountTutorialCoachCard(tutorialHost, { controller: tutorial });
  }

  // PauseMenu overlay. Mounted on the same `#hud` root. ESC toggles it
  // through the galaxy keymap's priority chain (wired in
  // `buildGalaxyKeymap`); Resume closes it; Quit to lobby runs the shared
  // `returnToLobby` teardown. In SP the menu soft-pauses via the
  // `pauseMenuState.setPaused` hook (created above); the overlay sits below
  // the GameOverScreen (z 900 < 1000) so an ended game always wins.
  const pauseMenuHost = document.createElement('div');
  galaxyHudRoot.appendChild(pauseMenuHost);
  mountPauseMenu(pauseMenuHost, {
    state: pauseMenuState,
    multiplayer: isMultiplayerSession,
    onQuitToLobby: returnToLobby,
    // "Save game" opens the SAVE overlay (mounted just below) ON TOP of this
    // menu. The pause menu stays open, so the SP soft-pause holds across the
    // write and the save overlay's `isPaused` guard won't resume on close.
    onSave: () => saveMenuState.openMenu(),
  });

  // SAVE menu overlay. Mounted on the same `#hud` root; sits below the
  // GameOverScreen (z 1000) and just above the PauseMenu (z 910 > 900). It has
  // NO dedicated hotkey: the only way in is the PauseMenu's "Save game" button
  // (wired above via `onSave`), so saving lives behind one discoverable door
  // instead of a stray F-key. Quick Save / named save / overwrite all live
  // inside the overlay itself.
  const saveMenuHost = document.createElement('div');
  galaxyHudRoot.appendChild(saveMenuHost);
  mountSaveMenu(saveMenuHost, { state: saveMenuState });

  const galaxySimFpsAvg = createFpsAverager();
  const galaxyRenderFpsAvg = createFpsAverager();
  let galaxyLastSimTickSampled = store.getState().galaxy.tick;

  // Scratch list reused each render frame for the "Battles in progress"
  // panel sync; persisting it lets us avoid per-frame array allocation
  // on the hot path. The shape mirrors `BattleListEntry`.
  const battleListSampleBuf: BattleListEntry[] = [];

  // Last galaxy snapshot handed to the side panels. The render callback
  // feeds the live-battle-overlaid snapshot (`overlayActiveBattles`) and
  // skips the `setGalaxy` calls when the reference is unchanged, so idle
  // frames between sim ticks don't churn the panel signals.
  let lastFedPanelGalaxy: GalaxyState | null = null;

  // MP connection-quality pill (created in the `mp !== undefined` block
  // below, polled once per render frame). Surfaces a stalled lockstep gate
  // as "Waiting for peer…" instead of a silent freeze, and a draining
  // post-stall backlog as "Catching up…". null in SP.
  let netIndicator: NetIndicator | null = null;
  // MP net diagnostics: log the gate health every ~5 s so a misbehaving
  // session leaves actionable numbers in the console (lag vs threshold,
  // effective delay, multiplier) without any debug UI.
  let netLogFrames = 0;

  clock.setRenderCallback(() => {
    // While the tab is hidden the worker-driven frames advance sim + broadcast
    // (the MP keep-alive path); there's nothing to display, so skip the GPU
    // work. Render is presentation-only, so this can't affect sim correctness.
    if (document.hidden) return;
    stats?.begin();
    // Pick the camera + per-frame input drains for the scene the local
    // player is watching. Both branches run the same shared
    // `PlanarCameraController` (galaxy- and battle-configured instances);
    // per `docs/galaxy-commands.md` the keybinding maps are scene-scoped —
    // the swap happened at view-change time in `switchView`, so here we
    // just `.update()` whichever camera keymap is currently live. Order
    // matters: keymap.update() depends on `performance.now()` for its dt,
    // so it must run before the controller writes the camera.
    //
    // A spectated battle that ended has been on the screen long enough.
    if (
      isEnded(sceneManager.getViewedBattle()) &&
      endView.isOver(store.getState().galaxy.tick, currentTimeMultiplier === 0)
    ) {
      switchView('galaxy');
    }
    const viewed = sceneManager.getViewed();
    // Reconcile against out-of-band view changes, which bypass
    // `switchView`. Detecting the mismatch here completes the host-side
    // sync (keymap swap + panel signal) on the very next render frame,
    // so the player isn't left with the battle camera keymap attached
    // (galaxy arrow-key/wheel inert) and a stale "Back to galaxy" button.
    if (battlesListState.viewedTarget() !== viewed) {
      switchView(viewed);
    }
    const activeCamera = viewed === 'galaxy' ? galaxyScene.camera : battleCamera;
    if (viewed === 'galaxy') {
      galaxyKeymap?.update();
      galaxyCameraController.update();
    } else {
      battleCameraKeymap?.update();
      battleCameraController.update();
    }
    sceneManager.renderUpdate(activeCamera);
    renderer.render(scene, activeCamera);

    // System name labels overlay — only while the galaxy is in view; hidden
    // (and not re-rendered) while spectating a battle.
    if (galaxyScene.labelRenderer !== null) {
      if (viewed === 'galaxy') {
        galaxyScene.labelRenderer.domElement.style.display = '';
        galaxyScene.renderLabels(activeCamera);
      } else {
        galaxyScene.labelRenderer.domElement.style.display = 'none';
      }
    }

    galaxyRenderFpsAvg.frame();
    const galaxyState = store.getState().galaxy;
    if (tacticalSampleTick !== galaxyState.tick || tacticalSampleView !== viewed) {
      tacticalSampleTick = galaxyState.tick;
      tacticalSampleView = viewed;
      const encounter = galaxyState.encounters.find((e) => e.id === viewed);
      const name = galaxyState.planets.find((p) => p.systemId === encounter?.systemId)?.name;
      const battle = sceneManager.getViewedBattle();
      // A battle that is over is no longer on the map. It keeps its name.
      if (!isEnded(battle)) {
        tacticalTitle = name === undefined ? 'Tactical view' : `Battle of ${name}`;
      }
      battleTacticalPanel?.update(battle?.sampleTacticalState?.() ?? null, viewed, tacticalTitle);
    }
    const newTicks = galaxyState.tick - galaxyLastSimTickSampled;
    if (newTicks > 0) galaxySimFpsAvg.addTicks(newTicks);
    galaxyLastSimTickSampled = galaxyState.tick;

    // Tutorial walkthrough — feed the committed galaxy state, current selection,
    // and time-speed to the step machine so it auto-advances and tracks its
    // spotlight. No-op (undefined) for every non-tutorial game. Read-only.
    tutorial?.tick(galaxyState, selectionStore.getState().selection, timeBarState.multiplier());

    // UX — overlay live in-progress battle HP onto the galaxy snapshot the
    // HUD + side panels read, so fleets/garrisons fighting right now show
    // their ships' HP draining and destroyed ships disappearing. Identity
    // (same reference) when nothing is fighting, so this is free off the
    // battle path. Presentation-only: the store / sim never see it.
    const displayGalaxy = overlayActiveBattles(galaxyState, sceneManager.sampleLiveBattleShips());
    if (displayGalaxy !== lastFedPanelGalaxy) {
      planetPanelState.setGalaxy(displayGalaxy);
      fleetPanelState.setGalaxy(displayGalaxy);
      lastFedPanelGalaxy = displayGalaxy;
    }

    galaxyHudState.setTick(galaxyState.tick);
    galaxyHudState.setSimFps(galaxySimFpsAvg.value());
    galaxyHudState.setRenderFps(galaxyRenderFpsAvg.value());
    netIndicator?.update();
    if (mp !== undefined && ++netLogFrames >= 300) {
      netLogFrames = 0;
      const s = galaxySession.getNetStats();
      console.info(
        `[net] gate lag=${s.lagTicks}/${s.lagThresholdTicks} stalled=${s.stalledFires} ` +
          `delay=${s.inputDelayTicks} mult=${clock.getMultiplier()} tick=${galaxyState.tick}`,
      );
    }

    // Resources — sample the local faction's credits + the itemized
    // economy breakdown (`computeEconomyBreakdown` walks owned planets
    // + fleets/garrisons; its `net` is the delta the next economy-
    // cadence tick will apply, and the line items drive the HUD's
    // expandable ledger). The apply helpers below short-circuit on
    // no-op writes so Solid effects don't churn on idle ticks.
    const localFactionState = galaxyState.factions.find((f) => f.id === localFactionId);
    if (localFactionState !== undefined) {
      if (galaxyHudState.credits() !== localFactionState.credits) {
        galaxyHudState.setCredits(localFactionState.credits);
      }
      const breakdown = computeEconomyBreakdown(galaxyState, localFactionId);
      if (galaxyHudState.creditRate() !== breakdown.net) {
        galaxyHudState.setCreditRate(breakdown.net);
      }
      if (!sameEconomyBreakdown(galaxyHudState.economy(), breakdown)) {
        galaxyHudState.setEconomy(breakdown);
      }
      const status = localFactionState.bankruptcy.status;
      if (galaxyHudState.bankruptcy() !== status) {
        galaxyHudState.setBankruptcy(status);
      }
    }

    // Systems / fleets / garrisons / build rows — all filtered to
    // the local player. The diff-only apply helpers skip the
    // setSignal when nothing changed (BattlesListPanel
    // applyBattlesListEntries pattern), so idle ticks don't churn
    // Solid effects.
    applySystemRows(galaxyHudState, deriveSystemRows(galaxyState, localFactionId));
    // Captures section — every in-flight capture the local player is in
    // (offensive + defensive), fog-gated by the same visibility set the
    // map/SFX use. Built once here so the deriver can hide captures the
    // player has no sensor coverage on.
    const hudVisibleSystems = computeVisibleSystems(galaxyState, localFactionId, galaxyAdjacency);
    applyCaptureRows(
      galaxyHudState,
      deriveCaptureRows(galaxyState, localFactionId, hudVisibleSystems),
    );
    // Fleet + garrison rows read ship counts straight off `ships`, so the
    // live-battle overlay makes their `nF · nC` counts shrink as ships die.
    applyFleetRows(galaxyHudState, deriveFleetRows(displayGalaxy, localFactionId));
    applyGarrisonRows(galaxyHudState, deriveGarrisonRows(displayGalaxy, localFactionId));
    applyBuildQueueRows(galaxyHudState, deriveBuildQueueRows(galaxyState, localFactionId));

    // Sync the "Battles in progress" panel. The join walks
    // `sceneManager.listBattles()` (id-ascending per its determinism
    // contract) and looks up the corresponding `Encounter` row in
    // `galaxy.encounters` for `systemId` + `startedAtTick`. An entry
    // missing its encounter row (race between battle dispose and galaxy
    // reducer removing the encounter row) is skipped — the panel only
    // shows live, fully-correlated entries.
    battleListSampleBuf.length = 0;
    const liveEncounters = galaxyState.encounters;
    for (const encId of sceneManager.listBattles()) {
      const enc = liveEncounters.find((e) => e.id === encId);
      if (enc === undefined) continue;
      battleListSampleBuf.push({
        id: encId,
        systemId: enc.systemId,
        systemName: getSystemName(enc.systemId, galaxyState),
        startedAtTick: enc.startedAtTick,
      });
    }
    applyBattlesListEntries(battlesListState, battleListSampleBuf);
    if (battlesListState.currentTick() !== galaxyState.tick) {
      battlesListState.setCurrentTick(galaxyState.tick);
    }

    stats?.end();
  });

  // MP disconnect tearing (architecture.md; sessions.md). A peer drop AFTER the
  // game starts fires the MP `WebRtcPeer.onClose`; for a non-local reason
  // (remote hang-up / ICE failure) we raise the connection-lost modal and end
  // the session via the shared return-to-lobby teardown. Mid-session join is
  // not supported, so there is no reconnect path. A `{ kind: 'local' }` reason
  // is our OWN teardown (`returnToLobby` → `galaxySession.stop()` closes every
  // peer → onClose fires 'local'); the modal's `show` ignores it so quitting
  // never self-triggers the modal. Mounted on the `#hud` overlay root at z=1100
  // (above the GameOver overlay): a dropped peer supersedes any other end
  // state.
  if (mp !== undefined) {
    const connLostHost = document.createElement('div');
    galaxyHudRoot.appendChild(connLostHost);
    const connectionLost = mountConnectionLostModal(connLostHost, {
      onReturnToLobby: returnToLobby,
      // "Save game…" opens the SAVE overlay. The SaveMenu sits at z 910,
      // below this modal's 1100 — `isObscured` hides the modal (without
      // clearing its reason) while the save overlay is open, and it
      // re-appears when the overlay closes. The galaxy state is still
      // loaded after a drop, so a named save remains valid until the
      // player returns to the lobby.
      onSaveGame: () => saveMenuState.openMenu(),
      isObscured: () => saveMenuState.open(),
    });
    // Connection-quality pill (presentation-only): polls the lockstep gate's
    // health each render frame so a stalled gate reads as "waiting for the
    // other player" rather than a silent freeze. Mounted on the HUD root so
    // the shared return-to-lobby teardown removes it with everything else.
    netIndicator = createNetIndicator({
      getStats: () => galaxySession.getNetStats(),
      parent: galaxyHudRoot,
    });
    mp.peer.onClose((reason) => {
      // The modal supersedes the pill (a dead peer is not "waiting").
      netIndicator?.dispose();
      netIndicator = null;
      // A non-local drop ends the session for good — write the autosave
      // IMMEDIATELY (no later event will ever fire the debounce) so the
      // campaign is recoverable even if the player just closes the tab.
      // Local teardown (our own return-to-lobby) is not a loss — skip.
      if (reason.kind !== 'local') autosave.flushNow();
      connectionLost.show(reason);
    });
  }

  // Start the galaxy clock now that the Session + render loop are wired. The
  // lobby left the clock stopped during menu navigation (so it couldn't
  // free-run and stall the gate); start it here at tick 0 for both the
  // lobby → galaxy path and the ?scene=galaxy dev shortcut. clock.start() is a
  // no-op if already running.
  // MP: keep ticking via the worker while backgrounded so the peer doesn't
  // stall. SP pauses on hide. Symmetric — both peers run this.
  stage.start({ keepAliveWhenHidden: isMultiplayer });
}

function isEnded(battle: ManagedBattleScene | null): boolean {
  return battle !== null && battle.getResult() !== null;
}

// Narrow the clock's full `SpeedMultiplier` (which includes the `0.2×`
// slow-motion debug step) to the player-facing `TimeControlMultiplier` the
// bar surfaces. The galaxy scene never invokes the debug panel that could set
// `0.2`, so the fallback is defensive only — if it ever fires, the bar shows
// `1×` rather than throwing.
function toTimeControlMultiplier(m: number): TimeControlMultiplier {
  if (m === 0 || m === 1 || m === 2 || m === 4) return m;
  return 1;
}

// Bar / hotkeys speak `TimeControlMultiplier` (0|1|2|4); the wire payload
// is the four-mode string union per galaxy-commands.md. The mapping is
// total: every `TimeControlMultiplier` has exactly one `TimeControlMode`.
// Inverse of the table in `galaxy/reducers/timeControl.ts`.
function multiplierToMode(m: TimeControlMultiplier): 'pause' | '1x' | '2x' | '4x' {
  if (m === 0) return 'pause';
  if (m === 1) return '1x';
  if (m === 2) return '2x';
  return '4x';
}

// Scheduler→reducer seam. Lifts each peer-attributed wire `Command` in
// `routed.galaxy` to an `IssuedGalaxyCommand` carrying both `peerId`
// (for `time-control`'s host-only auth, galaxy-commands.md) and
// `factionId` (for ownership preconditions on every other command
// type). Walks `routed.galaxy` in input order — that order IS the
// `(peerId asc, cmd-idx asc)` flatten order the reducer requires.
//
// A peer with no faction binding (defensive: never expected in the SP
// topology, where the binding is constructed alongside the Session)
// is dropped before the reducer sees it. The reducer would no-op such
// commands anyway via the `'not-owner'` precondition on every
// non-time-control type, but skipping the wire here saves the trace
// entry for genuine seam bugs.
function liftToIssuedGalaxyCommands(
  routed: RoutedCommands,
  peerToFaction: ReadonlyMap<string, FactionId>,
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
