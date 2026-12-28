// The developer scenes: `?scene=battle`, `gallery`, `shipgallery`, `cube`, `audio`, and `galaxy`,
// which goes straight to the map. Players never fetch this.

import { Vector3 } from 'three';

import { loadModels, modelsReady, preloadShipModels } from '@assets/index';
import {
  MUSIC_CROSSFADE_MS,
  MUSIC_SCENES,
  getCurrentMusicScene,
  setChannelVolume,
  setMusicScene,
} from '@audio/index';
import { createBattleScene, type BattleScene } from '@battle/index';
import { defaultBattleSystemContext, hpForClass } from '@core/balance';
import type {
  BattleConfig,
  BattleConfigFaction,
  FactionId,
  ShipClassId,
  ShipInstance,
} from '@core/types';
import { createCameraKeymap } from '@input/index';
import type { LobbyResult } from '@lobby/index';
import { createPlanarCameraController } from '@render/cameras';
import { createOrbitControls } from '@render/controls';
import { createDemoCube, createDemoLighting } from '@render/demoScene';
import { applyStudioEnvironment } from '@render/environment';
import { createGalleryScene } from '@render/galleryScene';
import { attachResizeHandler } from '@render/renderer';
import { createCamera, createScene } from '@render/scene';
import { createShipGalleryScene } from '@render/shipGalleryScene';
import {
  applyFactionCounts,
  createDebugPanel,
  createFpsAverager,
  createHudState,
  mountHud,
  type DebugMultiplier,
} from '@ui/index';

import {
  BATTLE_TARGET_BOUNDS,
  BATTLE_ZOOM_CONFIG,
  computeBackgroundFitZoomMax,
  createBattleCamera,
} from './battleCamera';
import type { Cover } from './cover';
import { launchGalaxy } from './launchGalaxy';
import { getStage, type Stage } from './stage';

/** Skips the menu: a single-player game on the big map. */
const GALAXY_LOBBY_RESULT: LobbyResult = {
  kind: 'new-game',
  era: 'armistice',
  hostFactionId: 'charter',
  guestFactionId: 'marshalate',
  mode: 'sp',
};

const SCENES: Readonly<Record<string, (stage: Stage) => void | Promise<void>>> = {
  battle: mountBattle,
  audio: mountAudioHarness,
  gallery: mountGallery,
  shipgallery: mountShipGallery,
  cube: mountCube,
};

/** Show the scene called `name`, in place of the menu. */
export async function mountDevScene(name: string, cover: Cover): Promise<void> {
  if (name === 'galaxy') {
    await loadModels('markers').catch(() => {});
    await launchGalaxy(GALAXY_LOBBY_RESULT, cover);
    return;
  }
  const stage = getStage();
  await SCENES[name]?.(stage);
  cover.remove();
  stage.start();
}

function mountBattle({ renderer, stats, clock }: Stage): void {
  // A runnable BattleScene with movement + targeting, wired through the
  // 1-peer LoopbackPeer Session. lil-gui adds a stress-test "spawn N random ships" button
  // that drops ships at deterministic core/rng-picked positions.
  //
  // Kick off GLB ship-model loading. The instanced ship renderer pulls
  // loadShipSync lazily on its first frame and the loader caches that first
  // result, so the render callback below gates ship rendering on
  // modelsReady('ships') to avoid pinning the procedural fallback.
  void preloadShipModels();
  const scene = createScene();
  // PBR metal in the GLB ship models needs an environment to reflect, else it
  // renders near-black under the ambient+directional lights alone.
  applyStudioEnvironment(scene, renderer);
  // Battle camera framing. Sized to fit the 1000-unit `Bounds` cube
  // (defaultBattleBounds, ±500 on each axis) at zoom=1 under the 45° FOV
  // that matches the galaxy view. Camera at (0, 1100, 1100) → distance ≈
  // 1556, vertical visible at the target plane ≈ 1289, comfortably wider
  // than the 1000-unit bounds with margin for the 3×-scaled ships. The
  // shared planar controller is set up below.
  const camera = createBattleCamera(window.innerWidth / window.innerHeight);

  // The lights are INSIDE the battle's `renderRoot`, so the galaxy
  // host's view-swap carries them along and this host adds none.

  const battleConfig = createDemoBattleConfig();
  // Step-mode flag — the dev panel's "Step one tick" button needs to
  // force the BattleScene's onTick to advance even while
  // `clock.getMultiplier() === 0`. Under the pause contract
  // (galaxy-commands.md) `isPaused` returning true means the SimAdapter
  // no-ops; step() temporarily clears that for one fire.
  let stepActive = false;
  const isBattlePaused = (): boolean => clock.getMultiplier() === 0 && !stepActive;
  // The current BattleScene is held in a `let` so the debug panel's
  // "Reset scene" button can swap it for a fresh instance built from the
  // *same* `battleConfig` — same seed in, same opening positions out.
  // Render-loop callbacks close over the variable (not the value) so
  // each frame reads the current scene, not a stale reference.
  let battleScene = buildBattleScene();
  if (battleScene.renderRoot) scene.add(battleScene.renderRoot);
  battleScene.start();

  // Shared planar camera controller (same one the galaxy view uses). Arrow-key
  // pan + cursor-anchored wheel zoom against a centroid-locked look-at on the
  // y=0 combat plane. One control scheme for both views is easier to learn. No
  // dispose path for the demo's `?scene=battle` host — the listeners live for
  // the lifetime of the page, same as `clock` and `renderer`.
  const cameraController = createPlanarCameraController({
    camera,
    initialTarget: new Vector3(0, 0, 0),
    bounds: BATTLE_TARGET_BOUNDS,
    zoom: BATTLE_ZOOM_CONFIG,
  });
  cameraController.setZoomMax(computeBackgroundFitZoomMax(camera.aspect));
  attachResizeHandler(renderer, camera, (aspect) => {
    cameraController.setZoomMax(computeBackgroundFitZoomMax(aspect));
  });
  const cameraKeymap = createCameraKeymap({
    // Match the galaxy camera scheme: arrow-key pan + middle-mouse drag-pan.
    panKeySet: 'arrows',
    enableDragPan: true,
    dispatch: {
      pan: (dx, dy) => cameraController.pan(dx, dy),
      zoom: (delta, anchor) => cameraController.zoom(delta, anchor),
    },
    canvas: renderer.domElement,
  });

  // Solid debug HUD. Mounted on the separate `#hud` DOM root (declared in
  // index.html) so the overlay never intercepts canvas pointer events
  // (drag-pan, wheel zoom). Solid, because per-frame setSignal updates
  // re-render only the changed text nodes — no VDOM diff cost on the hot
  // path. The participant faction list is pinned at HUD construction so
  // every participant keeps a row even after its count drops to 0
  // mid-fight.
  const hudRoot = document.getElementById('hud');
  if (hudRoot === null) {
    throw new Error('#hud mount point missing from index.html');
  }
  const hudState = createHudState({
    seed: battleConfig.seed,
    factionIds: battleConfig.factions.map((f) => f.id),
  });
  mountHud(hudRoot, hudState);

  // FPS averagers — wall-clock reads are fine here; the determinism contract
  // (determinism.md) scopes to core/galaxy/battle/session, not ui. simFps is
  // sampled by diffing `battleScene.getCurrentTick()` each render frame, so
  // we don't have to wedge a hook into the Session's sim callback.
  const simFpsAvg = createFpsAverager();
  const renderFpsAvg = createFpsAverager();
  let lastSimTickSampled = battleScene.getCurrentTick();
  const factionCounts = new Map<FactionId, number>();

  // Debug panel. Pause / step / reset / multiplier / per-faction spawn.
  // Spectator-only: no Session.submit calls flow from here. The panel's
  // `setPaused(true)` drives `clock.setMultiplier(0)`; resume restores the
  // last non-zero multiplier the user picked, so the pause toggle and the
  // speed dropdown compose without fighting each other.
  let lastNonZeroMultiplier: DebugMultiplier = (
    clock.getMultiplier() === 0 ? 1 : clock.getMultiplier()
  ) as DebugMultiplier;
  createDebugPanel({
    factionIds: battleConfig.factions.map((f) => f.id),
    isPaused: () => clock.getMultiplier() === 0,
    setPaused: (paused) => {
      if (paused) {
        const m = clock.getMultiplier();
        if (m !== 0) lastNonZeroMultiplier = m as DebugMultiplier;
        clock.setMultiplier(0);
      } else {
        clock.setMultiplier(lastNonZeroMultiplier);
      }
    },
    getMultiplier: () =>
      clock.getMultiplier() === 0
        ? lastNonZeroMultiplier
        : (clock.getMultiplier() as DebugMultiplier),
    setMultiplier: (m) => {
      lastNonZeroMultiplier = m;
      // Don't auto-resume from pause: changing the dropdown while paused
      // updates the *next* resume target without un-pausing the sim.
      if (clock.getMultiplier() !== 0) clock.setMultiplier(m);
    },
    step: () => {
      // Briefly clear the pause gate so the BattleScene's onTick
      // advances one tick even while `clock.getMultiplier() === 0`.
      // Synchronous: clock.step() fires simCb inline before this
      // function returns, so stepActive is true exactly during that
      // one fire.
      stepActive = true;
      try {
        clock.step();
      } finally {
        stepActive = false;
      }
    },
    reset: () => {
      // Tear down the active scene first so its Session unsubscribes the
      // simCb and closes its self-loop peer.
      if (battleScene.renderRoot) scene.remove(battleScene.renderRoot);
      battleScene.dispose();

      // Rebuild from the *same* BattleConfig (same seed). Tests will see
      // identical opening positions because `materializeBattle` derives
      // them from `BattleConfig.seed`, not from the absolute startTick.
      battleScene = buildBattleScene();
      if (battleScene.renderRoot) scene.add(battleScene.renderRoot);
      battleScene.start();

      // Reset render-side accumulators so the HUD doesn't display a one-
      lastSimTickSampled = battleScene.getCurrentTick();
      simFpsAvg.reset();
      renderFpsAvg.reset();
    },
    spawnIntoFaction: (factionId, count) => {
      battleScene.spawnRandomShips(count, { faction: factionId });
    },
  });

  clock.setRenderCallback(() => {
    stats?.begin();
    // Drain arrow-key/wheel into the planar controller first, then commit the
    // resulting pose to the Three camera. Same call order as the galaxy render
    // loop further down.
    cameraKeymap.update();
    cameraController.update();
    // Defer ship instancing until the GLBs have settled — the loader caches
    // the first loadShipSync result, so rendering before then would pin the
    // procedural fallback for the rest of the session.
    if (modelsReady('ships')) battleScene.renderUpdate(camera);
    renderer.render(scene, camera);

    renderFpsAvg.frame();
    const simTick = battleScene.getCurrentTick();
    const newTicks = simTick - lastSimTickSampled;
    if (newTicks > 0) simFpsAvg.addTicks(newTicks);
    lastSimTickSampled = simTick;

    hudState.setTick(simTick);
    hudState.setSimFps(simFpsAvg.value());
    hudState.setRenderFps(renderFpsAvg.value());

    factionCounts.clear();
    for (const e of battleScene.world.with('hp', 'faction').entities) {
      if (e.hp.current <= 0) continue;
      factionCounts.set(e.faction.id, (factionCounts.get(e.faction.id) ?? 0) + 1);
    }
    applyFactionCounts(hudState, factionCounts);

    stats?.end();
  });

  // Pass the clock's current tick to the new Session so its scheduler /
  // warmup align with the clock's monotonic counter — without this the
  // gate stalls forever after a reset (the scheduler would expect packets
  // for ticks 0..2 but the clock is past those).
  function buildBattleScene(): BattleScene {
    return createBattleScene({
      config: battleConfig,
      clock,
      attachRender: true,
      startTick: clock.getTick(),
      // galaxy-commands.md — pause is a reducer-side gate. The clock
      // paces simCb at base rate even at multiplier=0 so the Session
      // keeps draining commands; the BattleScene's `onTick` skips its
      // battle-system pipeline while paused. `isBattlePaused` combines
      // the dev panel's pause toggle (multiplier=0) with its
      // single-step override (`stepActive`) so the "Step one tick"
      // button still advances the world.
      isPaused: isBattlePaused,
    });
  }
}

function mountGallery({ root, renderer, stats, clock }: Stage): void {
  // Dev-only asset gallery — every procedural asset on a labeled grid
  // for visual verification. Static checkpoint, no sim callback.
  const gallery = createGalleryScene();
  root.appendChild(gallery.labelRenderer.domElement);

  const onResize = (): void => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setSize(w, h);
    gallery.resize(w, h);
  };
  onResize();
  window.addEventListener('resize', onResize);

  const controls = createOrbitControls(gallery.camera, renderer.domElement);

  clock.setRenderCallback(() => {
    stats?.begin();
    controls.update();
    gallery.render(renderer);
    stats?.end();
  });
}

async function mountShipGallery({ root, renderer, stats, clock }: Stage): Promise<void> {
  // Dev-only GLB ship-model gallery (orientation / scale / material tuning
  // surface). The scene pulls loadGroupSync at construction and the loader
  // caches the first result, so await the GLBs before building it.
  await preloadShipModels();
  const gallery = createShipGalleryScene();
  // PBR metal needs an environment to reflect (same as the battle/galaxy
  // scenes), else the ships render near-black.
  applyStudioEnvironment(gallery.scene, renderer);
  root.appendChild(gallery.labelRenderer.domElement);

  const onResize = (): void => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setSize(w, h);
    gallery.resize(w, h);
  };
  onResize();
  window.addEventListener('resize', onResize);

  const controls = createOrbitControls(gallery.camera, renderer.domElement);

  clock.setRenderCallback(() => {
    stats?.begin();
    controls.update();
    gallery.render(renderer);
    stats?.end();
  });
}

function mountCube({ renderer, stats, clock }: Stage): void {
  const scene = createScene();
  const camera = createCamera(window.innerWidth / window.innerHeight);
  attachResizeHandler(renderer, camera);

  const { ambient, directional } = createDemoLighting();
  scene.add(ambient);
  scene.add(directional);

  const cube = createDemoCube();
  scene.add(cube.mesh);

  const controls = createOrbitControls(camera, renderer.domElement);

  clock.setSimCallback((simTick) => {
    cube.tick(simTick);
  });
  clock.setRenderCallback(() => {
    stats?.begin();
    controls.update();
    renderer.render(scene, camera);
    stats?.end();
  });
}

// Manual harness — see `?scene=audio`. Raw DOM (not Solid): it is only a
// tool for listening. The first `setMusicScene` call must come from a
// user gesture (browsers gate AudioContext.resume on a user click), which
// is why the loops are not auto-started.
function mountAudioHarness(): void {
  const panel = document.createElement('div');
  panel.style.cssText = [
    'position:fixed',
    'top:16px',
    'left:16px',
    'padding:16px',
    'background:rgba(20,24,32,0.85)',
    'color:#e6f0ff',
    'font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
    'z-index:200',
    'border-radius:6px',
    'min-width:280px',
  ].join(';');
  panel.innerHTML = `
    <h2 style="margin:0 0 4px;font-size:14px;">Music harness</h2>
    <p style="margin:0 0 12px;font-size:12px;opacity:0.7;">
      Crossfade ${MUSIC_CROSSFADE_MS / 1000}s on transition.
      Click a scene to start; first click also unlocks the AudioContext.
    </p>
    <div id="audio-buttons" style="display:flex;gap:8px;flex-wrap:wrap;"></div>
    <p id="audio-status" style="margin:12px 0 0;font-size:12px;"></p>
    <div style="margin-top:12px;display:flex;gap:8px;align-items:center;">
      <label for="music-vol" style="font-size:12px;">music volume</label>
      <input id="music-vol" type="range" min="0" max="1" step="0.01" value="0.6" />
      <span id="music-vol-value" style="font-size:12px;">0.60</span>
    </div>
  `;
  document.body.appendChild(panel);

  const buttons = panel.querySelector<HTMLDivElement>('#audio-buttons');
  const status = panel.querySelector<HTMLParagraphElement>('#audio-status');
  const volInput = panel.querySelector<HTMLInputElement>('#music-vol');
  const volLabel = panel.querySelector<HTMLSpanElement>('#music-vol-value');
  if (!buttons || !status || !volInput || !volLabel) {
    throw new Error('audio harness: panel construction failed');
  }

  const updateStatus = (): void => {
    status.textContent = `current: ${getCurrentMusicScene() ?? '(none)'}`;
  };

  for (const scene of MUSIC_SCENES) {
    const btn = document.createElement('button');
    btn.textContent = scene;
    btn.style.cssText = 'padding:6px 12px;cursor:pointer;';
    btn.addEventListener('click', () => {
      setMusicScene(scene);
      updateStatus();
    });
    buttons.appendChild(btn);
  }

  const stopBtn = document.createElement('button');
  stopBtn.textContent = 'stop';
  stopBtn.style.cssText = 'padding:6px 12px;cursor:pointer;';
  stopBtn.addEventListener('click', () => {
    setMusicScene(null);
    updateStatus();
  });
  buttons.appendChild(stopBtn);

  setChannelVolume('music', Number(volInput.value));
  volInput.addEventListener('input', () => {
    const v = Number(volInput.value);
    setChannelVolume('music', v);
    volLabel.textContent = v.toFixed(2);
  });

  updateStatus();
}

// Demo BattleConfig for `?scene=battle`. Six ships per side (two of each
// class) so the deterministic spawn arc reads at a glance and the lil-gui
// "spawn random ships" button has room to grow before the camera framing
// gets crowded. HP sourced from `core/balance.ts` `hpForClass`
// (battle.md); ids are stable strings so the id-ascending sort in
// materializeBattle is reproducible.
function createDemoBattleConfig(): BattleConfig {
  const ship = (id: string, shipClass: ShipClassId): ShipInstance => {
    const max = hpForClass(shipClass);
    return {
      id,
      shipClass,
      hp: { current: max, max },
      xp: 0,
    };
  };
  const charter: BattleConfigFaction = {
    id: 'charter',
    ships: [
      ship('e-f-0', 'frigate'),
      ship('e-f-1', 'frigate'),
      ship('e-c-0', 'cruiser'),
      ship('e-c-1', 'cruiser'),
      ship('e-d-0', 'destroyer'),
      ship('e-d-1', 'destroyer'),
    ],
  };
  const marshalate: BattleConfigFaction = {
    id: 'marshalate',
    ships: [
      ship('r-f-0', 'frigate'),
      ship('r-f-1', 'frigate'),
      ship('r-c-0', 'cruiser'),
      ship('r-c-1', 'cruiser'),
      ship('r-d-0', 'destroyer'),
      ship('r-d-1', 'destroyer'),
    ],
  };
  return {
    seed: 0xdeadbeef,
    factions: [charter, marshalate],
    systemContext: defaultBattleSystemContext,
  };
}
