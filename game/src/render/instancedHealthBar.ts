// Camera-facing health bar billboard renderer. Walks every (Position + Hp)
// entity in a battle world and writes per-instance matrices + colors into a
// single InstancedMesh of unit quads. One draw call for every damaged ship
// regardless of count.
//
// Each damaged ship draws TWO instances for readability:
//   1. A dark, full-width background TRACK — gives the colored fill contrast
//      against any battle backdrop AND shows the missing portion (the empty
//      track to the right of the fill = damage taken). A small border margin
//      makes the track read as a framed gauge rather than a stray rectangle.
//   2. A left-anchored colored FILL whose width tracks the hp ratio, so the
//      bar depletes from the right like a conventional health bar. Color
//      ramps green → yellow → red.
// The track is written at the even instance index and the fill at the odd one
// directly after it, so the fill (higher index) paints over the track within
// the single instanced draw.
//
// Visibility contract:
//   - Hidden when hp.current === hp.max (ship at full health → no bar).
//   - Hidden when hp.current <= 0 (dead ships disappear with their bar).
//   - Visible while damaged.
//   - First-damage moment triggers a short scale-Y "pop in" so the bar
//     reads as appearing rather than snapping into existence (works on any
//     backdrop without requiring per-instance transparency).
//
// Far-cull: distance² test against the camera world position. Bars beyond
// the cutoff would project to sub-pixel size at typical FOV/resolution, so
// they're skipped (no matrix/color write, no draw cost).
//
// Render-only — read-only consumer of `BattleWorld`. No sim impact, no
// determinism concern (render is excluded from the per-tick hash per
// determinism.md); uses `performance.now()` for the fade-in clock.

import {
  type Camera,
  Color,
  Group as ThreeGroup,
  InstancedMesh,
  Matrix4,
  MeshBasicMaterial,
  PlaneGeometry,
  Quaternion,
  Vector3,
} from 'three';

import type { BattleWorld } from '@battle/world';

const DEFAULT_INITIAL_CAPACITY = 128;
const GROWTH_FACTOR = 2;

// Bar size in world units. Sized so the gauge reads clearly above the ship
// silhouette at typical battle camera distances without dominating the frame.
// Height is kept thin (relative to width) so the shape reads as "HP gauge"
// via aspect ratio.
const BAR_WIDTH = 5.6;
const BAR_HEIGHT = 0.7;
// Border margin (world units) by which the dark background track extends past
// the fill area on every side — frames the gauge so it reads as a deliberate
// HUD element against a busy backdrop.
const BAR_BORDER = 0.2;
// Vertical offset above the ship's y=0 combat plane. Clears the tallest
// ship silhouette while still reading as attached to the ship.
const BAR_Y_OFFSET = 4;
// Background-track color — near-black with a faint blue cast so it stays dark
// against the colored fill and any backdrop without reading as pure UI black.
const TRACK_COLOR = new Color(0.03, 0.05, 0.09);
// Fade-in duration in seconds. The bar scales from 0 → BAR_HEIGHT on Y
// over this interval after damage is first observed for an entity. Short
// enough to feel responsive, long enough to register as an animation.
const FADE_IN_SECONDS = 0.18;
// Distance² cutoff for the sub-pixel far cull. At the ~1000-unit battle
// scale (defaultBattleBounds half-extent = 500) the camera typically sits
// 600-1500 units back; beyond ~2000 units the bar projects to <1 px on a
// 1080p frame at 60° FOV. Anything past that is silently skipped.
const FAR_CULL_DISTANCE_SQ = 2000 * 2000;

export type InstancedHealthBarRenderer = {
  /** Root scene-graph node. Add this to a Three.js Scene. */
  root: ThreeGroup;
  /**
   * Walk the world, write per-instance matrices and colors, set the
   * draw count. Call once per render frame, AFTER the sim tick has
   * committed positions.
   */
  update(camera: Camera): void;
  /**
   * Tear down: removes the InstancedMesh from the scene graph and
   * disposes its `instanceMatrix` / `instanceColor` buffers plus the
   * locally-owned geometry and material. Safe to call multiple times.
   */
  dispose(): void;
};

export function createInstancedHealthBarRenderer(
  world: BattleWorld,
  initialCapacity = DEFAULT_INITIAL_CAPACITY,
): InstancedHealthBarRenderer {
  // Unit plane anchored at its LEFT edge: translated +0.5 in x so it spans
  // local x ∈ [0, 1] (still centered in y). Scaling x by a width then grows
  // the quad rightward from the anchor point, so both the full-width track
  // and the ratio-width fill share one left edge and the fill depletes from
  // the right — a conventional health bar. The per-instance matrix scales it
  // into bar dimensions and orients it to face the camera each frame.
  const geometry = new PlaneGeometry(1, 1);
  geometry.translate(0.5, 0, 0);
  // depthTest=false + a positive renderOrder makes the bar always draw on
  // top of ships and the battle background — classic HUD-billboard recipe.
  // Without this, a bar that ends up world-space-behind a ship hull would
  // be clipped by the depth buffer and the player would lose the readout
  // exactly when they need it most (close engagement).
  const material = new MeshBasicMaterial({
    color: 0xffffff,
    transparent: false,
    depthTest: false,
    depthWrite: false,
  });

  const root = new ThreeGroup();
  root.name = 'InstancedHealthBarRoot';

  // Lazy allocation: no InstancedMesh exists until the first frame a
  // damaged ship is observed. Mirrors the variant-on-demand pattern of
  // `instancedShip.ts` so a freshly-attached BattleScene with no damage
  // yet has zero InstancedMesh leaves in its scene graph — a contract
  // pinned by `tests/battle-phase-validation.test.ts`.
  let capacity = initialCapacity;
  let mesh: InstancedMesh | null = null;

  function makeMesh(cap: number): InstancedMesh {
    const m = new InstancedMesh(geometry, material, cap);
    m.frustumCulled = false;
    m.count = 0;
    m.name = 'InstancedHealthBar';
    // Draw after the ship + projectile renderers (renderOrder 0) so the
    // bars sort on top in the painter's pass.
    m.renderOrder = 10;
    return m;
  }

  function ensureCapacity(needed: number): InstancedMesh {
    if (mesh !== null && needed <= capacity) return mesh;
    if (needed > capacity) {
      while (capacity < needed) capacity *= GROWTH_FACTOR;
    }
    if (mesh !== null) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    mesh = makeMesh(capacity);
    root.add(mesh);
    return mesh;
  }

  // Per-entity fade-in clock. Keyed by the miniplex entity object so the
  // entry is reclaimed automatically when the entity is removed from the
  // world (WeakMap drops the key on GC). The value is the `performance.now`
  // timestamp (seconds) at which damage was first observed for this entity.
  const firstDamageAt = new WeakMap<object, number>();

  const scratchM = new Matrix4();
  const scratchPos = new Vector3();
  const scratchScale = new Vector3();
  const scratchQuat = new Quaternion();
  const scratchColor = new Color();
  const cameraQuat = new Quaternion();
  const cameraWorldPos = new Vector3();
  // Billboard local +X in world space (the camera's right vector), used to
  // place the left-anchored quads relative to the ship's screen position.
  const cameraRight = new Vector3();

  function update(camera: Camera): void {
    const entities = world.with('position', 'hp').entities;

    // Count damaged-and-alive entities so we can grow the instance buffer
    // once (if needed) before writing. Two passes keeps the write loop tight
    // and avoids mid-write reallocation.
    let needed = 0;
    for (const e of entities) {
      const hp = e.hp;
      if (!hp) continue;
      if (hp.current >= hp.max) continue;
      if (hp.current <= 0) continue;
      needed++;
    }

    // Nothing to draw and no mesh ever allocated → bail before touching
    // the camera or doing any work. Keeps the no-damage path zero-cost
    // and preserves the lazy-allocation contract.
    if (needed === 0 && mesh === null) return;

    camera.updateMatrixWorld();
    camera.getWorldQuaternion(cameraQuat);
    camera.getWorldPosition(cameraWorldPos);
    // Billboard's local +X axis in world space — the direction the bars
    // extend along on screen. Used to left-anchor the track and fill.
    cameraRight.set(1, 0, 0).applyQuaternion(cameraQuat);
    const nowSeconds = performance.now() / 1000;

    if (needed === 0) {
      mesh!.count = 0;
      return;
    }

    // Two instances per damaged ship (track + fill).
    const liveMesh = ensureCapacity(needed * 2);
    let drawn = 0;
    for (const e of entities) {
      const hp = e.hp;
      const pos = e.position;
      if (!hp || !pos) continue;
      if (hp.current >= hp.max) continue;
      if (hp.current <= 0) continue;

      const dx = pos.x - cameraWorldPos.x;
      const dy = pos.y - cameraWorldPos.y;
      const dz = pos.z - cameraWorldPos.z;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > FAR_CULL_DISTANCE_SQ) continue;

      let damageStart = firstDamageAt.get(e as object);
      if (damageStart === undefined) {
        damageStart = nowSeconds;
        firstDamageAt.set(e as object, damageStart);
      }
      const elapsed = nowSeconds - damageStart;
      const fade = elapsed >= FADE_IN_SECONDS ? 1 : elapsed / FADE_IN_SECONDS;

      const ratio = Math.max(0, Math.min(1, hp.current / hp.max));

      scratchQuat.copy(cameraQuat);

      // --- Track (instance `drawn`): dark, full width + border, framing the
      // gauge and showing the missing portion. Left edge sits one half-width
      // plus the border to the left of the bar center.
      scratchPos
        .set(pos.x, pos.y + BAR_Y_OFFSET, pos.z)
        .addScaledVector(cameraRight, -(BAR_WIDTH / 2 + BAR_BORDER));
      scratchScale.set(BAR_WIDTH + BAR_BORDER * 2, (BAR_HEIGHT + BAR_BORDER * 2) * fade, 1);
      scratchM.compose(scratchPos, scratchQuat, scratchScale);
      liveMesh.setMatrixAt(drawn, scratchM);
      liveMesh.setColorAt(drawn, TRACK_COLOR);
      drawn++;

      // --- Fill (instance `drawn`, drawn AFTER the track so it paints on
      // top): colored, width tracks remaining HP, left edge at the bar center
      // minus half-width (inside the track's border). Color ramp: HSL hue
      // from red (0) at ratio=0 through yellow (~0.17) at 0.5 to green (~0.33)
      // at ratio=1 — the hue shift is what reads as "ship is in danger".
      scratchColor.setHSL(ratio * 0.33, 0.95, 0.58);
      scratchPos
        .set(pos.x, pos.y + BAR_Y_OFFSET, pos.z)
        .addScaledVector(cameraRight, -(BAR_WIDTH / 2));
      // Height scales up over the fade-in interval. At fade=0 the bar has
      // zero area → invisible without needing per-instance opacity (which
      // would require a custom shader in three.js InstancedMesh land).
      scratchScale.set(BAR_WIDTH * ratio, BAR_HEIGHT * fade, 1);
      scratchM.compose(scratchPos, scratchQuat, scratchScale);
      liveMesh.setMatrixAt(drawn, scratchM);
      liveMesh.setColorAt(drawn, scratchColor);
      drawn++;
    }

    liveMesh.count = drawn;
    liveMesh.instanceMatrix.needsUpdate = true;
    if (liveMesh.instanceColor !== null) {
      liveMesh.instanceColor.needsUpdate = true;
    }
  }

  function dispose(): void {
    if (mesh !== null) {
      mesh.removeFromParent();
      mesh.dispose();
      mesh = null;
    }
    geometry.dispose();
    material.dispose();
    root.removeFromParent();
  }

  return { root, update, dispose };
}
