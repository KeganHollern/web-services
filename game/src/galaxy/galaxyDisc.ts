// Galaxy-scene spiral disc — a flat, world-space galactic disc lying on the
// XZ map plane that the star systems visually sit on top of. Where the
// deep-space vista (`galaxyBackground.ts`) is a camera-PARENTED sky that tracks
// the view and never parallaxes, this disc is added to the scene `renderRoot`
// in WORLD space, centred on the open middle of the map — so it pans and zooms
// WITH the systems. Its two arms follow the regions: one runs under the Tolls,
// the Lee and the Allotment, the other under the Landings, the Lapse and the
// Commonage.
//
// What this owns:
//   - A `THREE.Group` (`root`) the galaxy scene positions at
//     `GALAXY_DISC_CENTER` on the XZ plane, just below the planet plane (see
//     `GALAXY_DISC_Y`). The
//     plane geometry is rotated flat (its textured face points +Y at the
//     overhead camera), same trick as the owner-ring geometry in `scene.ts`.
//   - A single `Mesh` with `PlaneGeometry`, sized to encompass the whole map
//     plus margin (`GALAXY_DISC_RADIUS`).
//   - The texture: a procedurally-painted spiral galaxy on a pure-black canvas
//     (dim warm core + two broad log-spiral arms + faint spurs + scattered
//     field stars). A caller can pass a picture to use instead: square, seen from
//     above, on pure black, fading to black at the edge.
//
// Why ADDITIVE blending (and a black background, not an alpha rim):
//   The galaxy is painted on pure black; with `AdditiveBlending` the black
//   contributes nothing, so the camera-pinned starfield sky shows through
//   between the arms, and only the luminous arms/core composite over it. This
//   dissolves the disc's rectangular edge for free (no alpha channel needed)
//   and means a picture (galaxy on black, no transparency) drops straight in.
//   `depthTest:true` + `depthWrite:false` + sitting at y just below the planet
//   plane means the additive glow is correctly OCCLUDED under each opaque
//   planet sphere (which writes depth) instead of brightening it, while
//   `renderOrder` keeps the disc behind the scene's transparent overlays.
//
// Determinism: render-only. The procedural canvas uses `RngStream` seeded from
// a fixed string so it is bit-stable across reloads. Nothing here is read by
// the sim, so it contributes zero to the determinism canary.

import {
  AdditiveBlending,
  BufferGeometry,
  CanvasTexture,
  Color,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  Points,
  PointsMaterial,
  SRGBColorSpace,
  type Texture,
  TextureLoader,
} from 'three';

import { MIDDLE } from '@content/map/layout';
import { RngStream } from '@core/rng';

// Node-side tests construct galaxy scenes without a DOM (vitest
// `environment: 'node'`). `document` is undefined there, so the procedural
// canvas path bails and the disc renders with `map: null` — under additive
// blending a black (no-contribution) plane, i.e. invisible. Fine for headless
// tests which never draw a frame. Mirrors `galaxyBackground.ts`.
const HAS_DOCUMENT =
  typeof document !== 'undefined' && typeof document.createElement === 'function';

// Where the disc's middle lies on the map plane: in the gap between the Tolls and
// the Landings, where there are no worlds for the core to outshine.
export const GALAXY_DISC_CENTER = { x: MIDDLE.x - 58, z: MIDDLE.y + 40 } as const;
// World-space radius (XZ) the disc covers. Every world lies within ~400 units of
// its middle; the painted spiral fades to black (transparent under additive)
// before the edge.
export const GALAXY_DISC_RADIUS = 440;
// Disc sits just BELOW the planet plane (planets are at y=0) so planet spheres
// occlude it from above and it never z-fights the flat owner rings / lanes
// on the plane. depthWrite is off regardless, so this is purely a draw-position.
export const GALAXY_DISC_Y = -1.5;
// Draw after the camera-pinned sky vista (renderOrder -1000) so the additive
// arms composite over it, but before the scene's planets/rings/lanes/route
// lines (renderOrder >= 0).
export const GALAXY_DISC_RENDER_ORDER = -900;

// Procedural canvas resolution. Square (the spiral is radial). 2048 — the disc
// plane spans ~880 world units and the camera pushes in close on the core, so
// 1024 visibly blurred/blocked the arms; 2048 sharpens the spiral substructure.
const CANVAS_SIZE = 2048;
const PROCEDURAL_SEED = 'galaxy-disc::spiral';

// Palette (RGB triples for `rgba(...)` strings). Painted bright-on-black: each
// value is an additive light contribution, warm at the core, cooling to blue
// in the outer arms.
const CORE_BULGE_RGB = '255, 245, 220'; // warm white-gold galactic core
const CORE_MID_RGB = '255, 220, 165'; // amber bulge falloff
const ARM_INNER_RGB = '215, 228, 255'; // pale blue-white inner arms
const ARM_OUTER_RGB = '120, 150, 225'; // cooler blue outer arms

// Spiral params: two arms that open quickly (`ARM_TIGHTNESS`) and take one turn
// (`ARM_TURNS`) from the core to the rim. `ARM_START` turns the whole so that
// they pass under the regions; it goes with the map in `content/map/layout.ts`.
const ARM_COUNT = 2;
const ARM_TIGHTNESS = 0.37;
const ARM_TURNS = 1.1;
const ARM_START = -0.35;

export type GalaxyDisc = {
  readonly root: Group;
  // Idempotent. Disposes every GPU resource this module allocated and detaches
  // `root` from its parent (the scene renderRoot).
  dispose(): void;
};

export type GalaxyDiscOptions = {
  // A picture to show instead of the painted disc. There is none by default, so
  // nothing is requested.
  readonly imageUrl?: string | null;
};

export function createGalaxyDisc(opts: GalaxyDiscOptions = {}): GalaxyDisc {
  const root = new Group();
  root.name = 'GalaxyDisc';

  // `proceduralTexture` is null in headless Node tests where the canvas API is
  // unavailable — under additive blending the plane then contributes nothing
  // (a black no-op) until the async image swap (also a no-op in tests).
  const proceduralTexture: CanvasTexture | null = HAS_DOCUMENT
    ? createProceduralSpiralTexture()
    : null;

  const planeMaterial = new MeshBasicMaterial({
    map: proceduralTexture,
    // Additive: `color` multiplies the map. White at full brightness when a map
    // is present; black (no contribution) when headless so the disc is a no-op.
    color: proceduralTexture === null ? new Color(0x000000) : 0xffffff,
    blending: AdditiveBlending,
    transparent: true,
    side: DoubleSide,
    // Glow composites over the sky but is occluded by opaque planets above it;
    // it writes no depth so it never pollutes the buffer planets/lanes read.
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });

  // Square plane spanning the disc diameter; under additive blending the black
  // canvas corners contribute nothing, so a square plane reads as a round disc.
  const planeGeometry = new PlaneGeometry(GALAXY_DISC_RADIUS * 2, GALAXY_DISC_RADIUS * 2);
  // Lay flat on the XZ plane: PlaneGeometry's +Z (textured) face rotates to +Y,
  // pointing up at the overhead camera. Same bake-the-rotation pattern as the
  // owner-ring geometry in scene.ts.
  planeGeometry.rotateX(-Math.PI / 2);

  const planeMesh = new Mesh(planeGeometry, planeMaterial);
  planeMesh.name = 'GalaxyDisc.Plane';
  planeMesh.renderOrder = GALAXY_DISC_RENDER_ORDER;
  // Don't frustum-cull — the mesh is intentionally large and centred away from
  // the origin; Three's AABB culling can trip false negatives at extreme pans.
  planeMesh.frustumCulled = false;
  root.add(planeMesh);

  // 3D depth: a volumetric star cloud layered over the flat painted plane so
  // camera motion gives real parallax — the flat disc alone reads as a 2D sheet
  // at the galaxy view's oblique angle. Gated like the texture: the headless
  // test path (no canvas) skips it and never draws anyway.
  const starVolume = HAS_DOCUMENT ? createStarVolume() : null;
  if (starVolume !== null) root.add(starVolume);

  // ---- Async image swap ------------------------------------------------
  // Procedural texture is mounted now so the first frame is never blank. If a
  // picture was asked for and loads, we swap; if it fails (404 / no network) we
  // silently keep the procedural disc. Skipped in headless environments.
  let activeMapTexture: Texture | null = proceduralTexture;
  let disposed = false;
  const imageUrl = opts.imageUrl ?? null;
  if (imageUrl !== null && HAS_DOCUMENT) {
    const loader = new TextureLoader();
    loader.load(
      imageUrl,
      (loaded) => {
        if (disposed) {
          loaded.dispose();
          return;
        }
        // Pictures are authored in sRGB; tag so the renderer doesn't double-encode.
        loaded.colorSpace = SRGBColorSpace;
        const previous = activeMapTexture;
        planeMaterial.map = loaded;
        planeMaterial.color = new Color(0xffffff);
        planeMaterial.needsUpdate = true;
        activeMapTexture = loaded;
        previous?.dispose();
      },
      undefined,
      () => {
        // Silent fallback per module-header contract.
      },
    );
  }

  return {
    root,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      planeGeometry.dispose();
      planeMaterial.dispose();
      activeMapTexture?.dispose();
      activeMapTexture = null;
      if (starVolume !== null) {
        starVolume.geometry.dispose();
        const svMat = starVolume.material as PointsMaterial;
        svMat.map?.dispose();
        svMat.dispose();
      }
      root.removeFromParent();
    },
  };
}

// Volumetric galactic star cloud — a flattened lens of additive points (thick,
// puffy bulge at the core, thinning to a wafer at the rim) seeded from a fixed
// RngStream so it is bit-stable. Sits just over the painted plane; with depth
// test on, points behind opaque planet spheres are correctly occluded, while
// the spread in Y gives the parallax the flat disc lacks.
function createStarVolume(): Points {
  const rng = new RngStream('galaxy-disc::starvolume');
  const COUNT = 1500;
  const R = GALAXY_DISC_RADIUS * 0.92; // stay inside the feathered disc edge
  const positions = new Float32Array(COUNT * 3);
  const colors = new Float32Array(COUNT * 3);
  for (let i = 0; i < COUNT; i++) {
    // Radius biased inward (pow > 1 on a [0,1) sample pulls samples toward 0)
    // so the cloud is denser at the core, like the painted field.
    const tFrac = Math.pow(rng.next(), 0.85);
    const rad = R * tFrac;
    const ang = rng.next() * Math.PI * 2;
    // Flattened lens: thick bulge at the centre, thinning to a wafer at the rim.
    const thickness = lerp(16, 3, tFrac);
    // Sum of three uniforms ≈ a bell curve in [-1.5, 1.5]; normalise to ~[-1,1].
    const gy = (rng.next() + rng.next() + rng.next() - 1.5) / 1.5;
    positions[i * 3] = Math.cos(ang) * rad;
    positions[i * 3 + 1] = gy * thickness;
    positions[i * 3 + 2] = Math.sin(ang) * rad;
    // Mostly white, a cool-blue minority, a few warm — and dimmer toward the rim
    // so the edge dissolves with the painted feather.
    const tint = rng.next();
    let cr = 1;
    let cg = 1;
    let cb = 1;
    if (tint > 0.92) {
      cr = 1;
      cg = 0.86;
      cb = 0.7;
    } else if (tint > 0.72) {
      cr = 0.78;
      cg = 0.85;
      cb = 1;
    }
    const bright = lerp(1, 0.45, tFrac);
    colors[i * 3] = cr * bright;
    colors[i * 3 + 1] = cg * bright;
    colors[i * 3 + 2] = cb * bright;
  }
  const geo = new BufferGeometry();
  geo.setAttribute('position', new Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new Float32BufferAttribute(colors, 3));
  const mat = new PointsMaterial({
    size: 3,
    sizeAttenuation: true,
    // Soft round sprite (radial-gradient alpha) so each point is a fuzzy star
    // rather than a hard square quad — the squares read as pixel confetti.
    map: createSoftPointTexture(),
    vertexColors: true,
    transparent: true,
    opacity: 0.5,
    blending: AdditiveBlending,
    depthWrite: false,
    fog: false,
    toneMapped: false,
  });
  const points = new Points(geo, mat);
  points.name = 'GalaxyDisc.StarVolume';
  // Just over the additive plane, still well behind the systems/overlays.
  points.renderOrder = GALAXY_DISC_RENDER_ORDER + 1;
  points.frustumCulled = false;
  return points;
}

// Small soft white disc used as the point-sprite for the star volume — a radial
// gradient from opaque centre to transparent edge so additive points read as
// fuzzy round stars.
function createSoftPointTexture(): CanvasTexture {
  const s = 64;
  const canvas = document.createElement('canvas');
  canvas.width = s;
  canvas.height = s;
  const ctx = canvas.getContext('2d');
  if (ctx !== null) {
    const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    g.addColorStop(0, 'rgba(255, 255, 255, 1)');
    g.addColorStop(0.35, 'rgba(255, 255, 255, 0.55)');
    g.addColorStop(1, 'rgba(255, 255, 255, 0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
  }
  const tex = new CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

// Top-down spiral galaxy on a pure-black canvas: dim warm core, two log-spiral
// arms (`r = a·e^(bθ)`) plus two fainter spurs stamped as jittered soft
// star-blobs cooling outward, then a scattered field of stars weighted toward
// the centre. Painted bright-on-black for additive use.
function createProceduralSpiralTexture(): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_SIZE;
  canvas.height = CANVAS_SIZE;
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    return canvasToTexture(canvas);
  }

  const size = CANVAS_SIZE;
  const cx = size / 2;
  const cy = size / 2;
  const maxR = size / 2;
  const rng = new RngStream(PROCEDURAL_SEED);

  // Pure-black base — under additive blending this is the transparent baseline.
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, size, size);

  paintArms(ctx, cx, cy, maxR, rng);
  paintCoreBulge(ctx, cx, cy, maxR, size);
  paintFieldStars(ctx, cx, cy, maxR, rng);
  featherEdge(ctx, cx, cy, maxR, size);

  return canvasToTexture(canvas);
}

// Dissolve the disc's circular rim. The arms/stars otherwise stop at a hard
// radius (~0.96–0.97 maxR) so the disc reads as a clipped disk; here we multiply
// the whole canvas's ALPHA by a radial gradient that tapers from full at the
// inner ~60% out to zero at the edge (`destination-in` keeps existing pixels
// weighted by the gradient's alpha). Because the disc material is additive with
// SrcAlpha modulation, fading alpha fades the contribution — so the galaxy's
// star density visibly thins into the void instead of ending on a circle.
function featherEdge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  maxR: number,
  size: number,
): void {
  ctx.save();
  ctx.globalCompositeOperation = 'destination-in';
  const g = ctx.createRadialGradient(cx, cy, maxR * 0.42, cx, cy, maxR * 1.02);
  g.addColorStop(0, 'rgba(0, 0, 0, 1)');
  g.addColorStop(0.62, 'rgba(0, 0, 0, 0.72)');
  g.addColorStop(0.85, 'rgba(0, 0, 0, 0.28)');
  g.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  ctx.restore();
}

function paintCoreBulge(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  maxR: number,
  size: number,
): void {
  // Warm glow on top of the arms so the centre still blooms — but kept dim, so
  // that it reads as distance rather than a lamp and leaves the lane across it
  // and the names at its edge easy to see.
  const r = maxR * 0.24;
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
  g.addColorStop(0, `rgba(${CORE_BULGE_RGB}, 0.3)`);
  g.addColorStop(0.3, `rgba(${CORE_BULGE_RGB}, 0.15)`);
  g.addColorStop(0.65, `rgba(${CORE_MID_RGB}, 0.06)`);
  g.addColorStop(1, `rgba(${CORE_MID_RGB}, 0)`);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
}

// The arms' light is summed up on a coarse grid of plain numbers and drawn in one
// go. Hundreds of faint canvas gradients on top of each other would show as a
// fine mesh: each is rounded with the same dot pattern, and the pattern adds up.
type Glow = { readonly size: number; readonly rgb: Float32Array };
const GLOW_SIZE = 512;

function paintArms(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  maxR: number,
  rng: RngStream,
): void {
  const glow: Glow = { size: GLOW_SIZE, rgb: new Float32Array(GLOW_SIZE * GLOW_SIZE * 3) };
  for (let k = 0; k < ARM_COUNT; k++) {
    const base = ARM_START + (k * (2 * Math.PI)) / ARM_COUNT;
    // Primary arm — the dominant sweep.
    drawArm(ctx, glow, cx, cy, maxR, base, ARM_TIGHTNESS, rng, 1, 1);
    // Trailing spur just outside the primary — adds the dusty thickness that a
    // lone clean stroke lacks.
    drawArm(ctx, glow, cx, cy, maxR, base + 0.4, ARM_TIGHTNESS * 1.1, rng, 0.66, 0.62);
    // Leading wisp on the inner flank — a fainter, tighter feather so the arm
    // reads as a band of substructure rather than a single ribbon.
    drawArm(ctx, glow, cx, cy, maxR, base - 0.3, ARM_TIGHTNESS * 0.94, rng, 0.5, 0.42);
  }
  paintGlow(ctx, glow, rng);
}

function drawArm(
  ctx: CanvasRenderingContext2D,
  glow: Glow,
  cx: number,
  cy: number,
  maxR: number,
  baseAngle: number,
  tightness: number,
  rng: RngStream,
  widthScale: number,
  alphaScale: number,
): void {
  // The arms are as broad as a region, because a narrow one looks like a lane,
  // and dim, because names and lanes lie on top. Widths are for the 2048 canvas.
  const steps = 520;
  const r0 = maxR * 0.08;
  for (let i = 0; i < steps; i++) {
    const t = i / steps;
    const theta = 0.2 + t * (ARM_TURNS * 2 * Math.PI);
    const rad = r0 * Math.exp(tightness * theta);
    if (rad > maxR * 0.96) break;
    const width = lerp(26, 96, t) * widthScale;
    // Fades in from the core's glow instead of starting with a blunt end.
    const alpha = lerp(0.022, 0.016, t) * Math.min(1, t / 0.3) * alphaScale;
    const rgb = mixRgb(ARM_INNER_RGB, ARM_OUTER_RGB, t);
    // Blobs scattered across the arm, thicker toward its spine, so it reads as
    // a crowd of stars/dust rather than a clean stroke.
    for (let b = 0; b < 3; b++) {
      const across = (rng.next() + rng.next() - 1) * width * 1.3;
      const ang = baseAngle + theta + (rng.next() - 0.5) * 0.1;
      const x = cx + Math.cos(ang) * (rad + across);
      const y = cy + Math.sin(ang) * (rad + across);
      addGlow(glow, x, y, width * (0.35 + rng.next() * 0.45), rgb, alpha);
      if (b === 0) softBlob(ctx, x, y, 1.8, ARM_INNER_RGB, 0.5 * alphaScale);
    }
  }
}

/** Adds a soft round blob, in the canvas's coordinates. */
function addGlow(glow: Glow, x: number, y: number, r: number, rgb: string, alpha: number): void {
  const step = CANVAS_SIZE / glow.size;
  const color = rgb.split(',').map(Number);
  const last = glow.size - 1;
  const [x0, x1] = [(x - r) / step, (x + r) / step];
  const [y0, y1] = [(y - r) / step, (y + r) / step];
  for (let row = Math.max(0, Math.ceil(y0)); row <= Math.min(last, y1); row++) {
    for (let col = Math.max(0, Math.ceil(x0)); col <= Math.min(last, x1); col++) {
      const light = alpha * Math.max(0, 1 - Math.hypot(col * step - x, row * step - y) / r);
      const at = (row * glow.size + col) * 3;
      for (let c = 0; c < 3; c++) glow.rgb[at + c]! += light * color[c]!;
    }
  }
}

function paintGlow(ctx: CanvasRenderingContext2D, glow: Glow, rng: RngStream): void {
  const canvas = document.createElement('canvas');
  canvas.width = glow.size;
  canvas.height = glow.size;
  const small = canvas.getContext('2d');
  if (small === null) return;
  const image = small.createImageData(glow.size, glow.size);
  for (let i = 0; i < glow.size * glow.size; i++) {
    // Rounding up or down at random leaves no steps in the soft edges.
    const nudge = rng.next();
    for (let c = 0; c < 3; c++) image.data[i * 4 + c] = Math.floor(glow.rgb[i * 3 + c]! + nudge);
    image.data[i * 4 + 3] = 255;
  }
  small.putImageData(image, 0, 0);
  ctx.save();
  ctx.globalCompositeOperation = 'lighter';
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, CANVAS_SIZE, CANVAS_SIZE);
  ctx.restore();
}

function paintFieldStars(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  maxR: number,
  rng: RngStream,
): void {
  // Scattered pinpoints, biased toward the centre (radius = maxR·u^1.4 pulls
  // samples inward) so the disc reads denser at the core. Thinned (the 3D star
  // VOLUME now carries most of the granularity + the depth) and drawn as ROUND
  // soft dots, not squares — the old square fillRect field read as pixel
  // confetti once stacked with the volume.
  const count = 1500;
  for (let i = 0; i < count; i++) {
    const rad = maxR * Math.pow(rng.next(), 1.4);
    if (rad > maxR * 0.97) continue;
    const ang = rng.next() * Math.PI * 2;
    const x = cx + Math.cos(ang) * rad;
    const y = cy + Math.sin(ang) * rad;
    const size = rng.next() < 0.92 ? 1.6 : 2.6;
    const alpha = 0.22 + rng.next() * 0.5;
    const tint = rng.next();
    const rgb = tint < 0.8 ? '255, 255, 255' : tint < 0.92 ? '200, 215, 255' : '255, 226, 196';
    softBlob(ctx, x, y, size, rgb, alpha);
  }
}

// Soft round star-blob: a radial gradient from `rgb`@alpha at the centre to
// fully transparent at the edge, filled over its bounding box.
function softBlob(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  rgb: string,
  alpha: number,
): void {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, `rgba(${rgb}, ${alpha.toFixed(3)})`);
  g.addColorStop(1, `rgba(${rgb}, 0)`);
  ctx.fillStyle = g;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

// Linear-interpolate two "r, g, b" triples, returning a new "r, g, b" string.
function mixRgb(a: string, b: string, t: number): string {
  const pa = a.split(',').map((n) => parseInt(n, 10));
  const pb = b.split(',').map((n) => parseInt(n, 10));
  const r = Math.round(lerp(pa[0]!, pb[0]!, t));
  const g = Math.round(lerp(pa[1]!, pb[1]!, t));
  const bl = Math.round(lerp(pa[2]!, pb[2]!, t));
  return `${r}, ${g}, ${bl}`;
}

function canvasToTexture(canvas: HTMLCanvasElement): CanvasTexture {
  const texture = new CanvasTexture(canvas);
  // sRGB tag against the renderer's `outputColorSpace = SRGBColorSpace`, matching
  // the picture path; otherwise output double-encodes and brightens.
  texture.colorSpace = SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}
