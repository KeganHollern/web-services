// `GalaxyScene` — the 2.5D galaxy map. Renders the canonical `GalaxyState`
// from the Zustand store using the registered assets (planets, fleet icons,
// lanes, starfield). Distinct from `BattleScene` (different scene graph,
// different camera, different keymap namespace) but reuses the same render
// harness — the renderer / sRGB+ACES tonemap, the asset registry and the
// per-id Group cache in `render/loader.ts`.
//
// What this module owns:
//   - The per-frame Three.js scene-graph subtree (`renderRoot`) the host
//     adds to its `Scene`. Children: lighting, planet meshes, lane
//     meshes, fleet icon meshes.
//   - The galaxy-scoped `PerspectiveCamera` (angled top-down, see
//     `createGalaxyCamera`). Per `docs/galaxy-commands.md` the choice of
//     orthographic vs angled perspective is the author's call: angled
//     perspective wins here because (a) procedural planets are 3D banded
//     spheres whose silhouette reads better with depth, (b) the existing
//     `attachResizeHandler` already targets `PerspectiveCamera`, and (c) the
//     deep-space backdrop is naturally pinned to the camera's local -Z axis.
//     The galaxy camera sits in its own scene-scoped namespace —
//     `cameraController.ts` binds WASD pan + scroll zoom to it.
//   - The deep-space backdrop (`createGalaxyBackground`), parented to the
//     galaxy camera so it tracks the view direction and always sits behind
//     every other galaxy entity (its plane's renderOrder=-1000 +
//     depthWrite:false pin draw order independent of physical distance).
//
// What this module does NOT own:
//   - The Zustand store (`createGalaxyStore` owns it; this scene is a
//     read-only consumer).
//   - The `Session` / Scheduler and the per-tick reducer; this scene only
//     draws the state they commit.
//   - Tick logic, time controls, planet / fleet panels, GPU picking (there is
//     none).
//   - The `Three.js` `Scene` / `WebGLRenderer` itself — the host adds
//     `renderRoot` to its scene graph and calls `renderer.render(scene,
//     galaxyScene.camera)` from its own render callback.
//
// Asset reuse + ownership:
//   Fleet icons + the starfield come from procedural factories via
//   `render/loader.ts` (the loader caches one Group per asset id and this
//   scene `Group.clone(true)`s per instance, sharing geometry+material with
//   the cached template — those clones are NOT disposed here). Planets are
//   different: the ~40 authored systems each get a per-instance biome sphere
//   from `createBiomePlanet` (own geometry + biome-textured material, NOT
//   loader-cached), so the scene OWNS their disposal. Ownership is shown by a
//   separate per-planet ring (own material, shared geometry), recoloured on
//   capture — the biome sphere is never swapped. Lanes are per-pair
//   `createHyperlane(from, to)` Groups (unique length/orientation), also
//   scene-owned. So at teardown the scene disposes planet groups, ring
//   materials, and lanes; fleet/starfield clones stay loader-owned.

import {
  AmbientLight,
  Box3,
  BufferGeometry,
  Color,
  DirectionalLight,
  DoubleSide,
  Float32BufferAttribute,
  Group,
  Line,
  LineBasicMaterial,
  type Material,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  Object3D,
  PerspectiveCamera,
  Raycaster,
  RingGeometry,
  Vector2,
  Vector3,
} from 'three';
import { CSS2DObject, CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import type { StoreApi } from 'zustand/vanilla';

import { disposeObject3D } from '@assets/dispose';
import {
  createBiomePlanet,
  createHyperlane,
  fleetIconAssetId,
  type FactionId as AssetFactionId,
  type PlanetOwnerId,
} from '@assets/procedural';
import { GALAXY_MAP } from '@content/map';
import type { LabelSide } from '@content/map/types';
import type { EraId, Faction, FactionId, Fleet, FleetId, Planet, PlanetId } from '@core/types';
import { loadGroupSync } from '@render/loader';

import { buildSystemAdjacency } from './adjacency';
import { createGalaxyBackground, GALAXY_BACKGROUND_LOCAL_Z } from './galaxyBackground';
import { createGalaxyDisc, GALAXY_DISC_CENTER, GALAXY_DISC_Y } from './galaxyDisc';
import { GALAXY_REGIONS } from './galaxyRegions';
import { getBiome } from './systemRegistry';
import type { GalaxyStore } from './store';
import { transitDurationTicks } from './tick';
import { computeVisibleSystems, isFleetVisible } from './visibility';

// Node test env has no DOM — gate CSS2D label construction so the headless
// scene still builds (mirrors the sentinel in render/battleBackground.ts).
const HAS_DOCUMENT =
  typeof document !== 'undefined' && typeof document.createElement === 'function';

// Galaxy plane convention: planet `Vec2 (x, y)` from the scenario factory
// maps to world `Vec3 (x, 0, y)` so planets lie on the XZ plane (y=up
// matches the BattleScene's convention; sharing the up-axis means a
// future SceneManager can hand a single up-vector to any audio / camera
// pose code without per-scene branches).
const PLANET_PLANE_Y = 0;
// Visual sizes. The authored galaxy map packs ~40 systems with a minimum
// neighbour spacing of ~30 units, so a ~12-unit planet (radius 6 from the
// unit sphere) reads at a glance without colliding with its neighbour's
// silhouette or owner ring.
//
// Fleet icons are scaled to a TARGET on-screen length rather than a fixed
// multiplier, because the icon source is now the full battle-scale destroyer
// GLB (≈ 203 units) reused as a map marker, while the procedural fallback
// is a 0.5-unit cone — a single multiplier can't serve both. Normalizing each
// icon by its measured bounding-box length puts both at the same on-screen
// size (~12 units, comparable to a planet diameter and a clickable target at
// the camera's ~720-unit viewing distance) from one tunable number. Tune
// FLEET_ICON_TARGET_LENGTH in a live galaxy.
const PLANET_DISPLAY_SCALE = 6;
const FLEET_ICON_TARGET_LENGTH = 12;
// Fleet icons sit a full planet diameter above the planet plane so the
// 45°-pitched camera presents clear screen-space separation between the
// icon and its parent planet sphere. Earlier `PLANET_DISPLAY_SCALE + 2`
// (Y = 8) put the icon just 2 units above the planet pole — enough to
// clear occlusion against the sphere itself, but at the camera's pitch
// the icon still landed within a few pixels of the planet's silhouette,
// so users routinely clicked planet pixels while aiming at the icon.
// Raising to PLANET_DISPLAY_SCALE * 2 (Y = 12) gives the icon a full
// planet-radius of vertical clearance and ~2-3× more screen-space
// separation, while a leader-line is still implied by the angled view.
// The unified raycast still works correctly: ordered by ray distance,
// the icon (higher Y → closer to the overhead camera) hits first when
// the ray passes through both.
const FLEET_ICON_Y = PLANET_DISPLAY_SCALE * 2;

// Layer mask shared by every fleet-icon mesh and the dedicated icon key light
// (`fleetKeyLight` below). Three.js lights only illuminate objects they share a
// layer with, so putting the raking key light on its own layer lets it carve
// 3D form into the icons WITHOUT also re-lighting the planets/disc — those keep
// the carefully tuned global ambient/key on layer 0. Icons stay on layer 0 too
// (via `enable`, not `set`), so the camera still renders them and the global
// lights still reach them; this layer is purely additive.
const FLEET_ICON_LIGHT_LAYER = 1;

// Approximate world-space radius a fleet icon covers, used only by the label
// occlusion test (a fleet in front of a label hides it so fleets read on top).
// Generous so the icon comfortably "wins" the screen area it visually occupies.
const FLEET_ICON_OCCLUDER_RADIUS = 5;

// Route-preview polyline (the planned multi-hop path of a SELECTED fleet).
// Drawn just above the galaxy plane so it traces the ground path through the
// systems the fleet will dock at. `depthTest: false` + a high `renderOrder`
// keep it legible over planets and lanes; a vivid cyan that no faction
// owns reads as "this is your routing intent", not a faction marker.
const ROUTE_LINE_Y = PLANET_PLANE_Y + 0.5;
const ROUTE_LINE_COLOR = 0x66ddff;
const ROUTE_LINE_RENDER_ORDER = 10;

// Contested-system indicator. A flat annular ring on the planet plane (Y =
// PLANET_PLANE_Y + small lift), drawn in a bright red so it reads as
// "something is happening here" and matches the list of battles
// (`ACCENT_BATTLE` in ui/theme.ts). Not blue or amber: those are the colors
// of the two sides. Sized just outside the owner ring (below) so the planet's
// silhouette stays selectable through the centre, but tight enough not to
// overlap a neighbour. The authored galaxy map (content/map) packs ~40
// systems with a minimum neighbour spacing of ~30 units, so the radii here
// (and the owner-ring radii) were shrunk from the old 100-unit-grid values.
const CONTESTED_MARKER_INNER_RADIUS = 10.5;
const CONTESTED_MARKER_OUTER_RADIUS = 13.5;
const CONTESTED_MARKER_Y_LIFT = 0.6;
const CONTESTED_MARKER_COLOR = 0xff6a5c;
// Module-scope geometry/material — these objects are inputs to the
// per-Mesh allocation, but the underlying GPU buffers are shared across
// every contested-marker instance (one geometry, one material → many
// meshes). Disposed on the first GalaxyScene's `dispose()` call would
// leak into the second; mirror the loader-cache contract by leaving
// these alive for app lifetime.
const CONTESTED_MARKER_GEOMETRY = new RingGeometry(
  CONTESTED_MARKER_INNER_RADIUS,
  CONTESTED_MARKER_OUTER_RADIUS,
  48,
);
// Bake the lay-flat rotation into the geometry so per-mesh code stays
// allocation-free on every renderUpdate diff.
CONTESTED_MARKER_GEOMETRY.rotateX(-Math.PI / 2);
const CONTESTED_MARKER_MATERIAL = new MeshBasicMaterial({
  color: CONTESTED_MARKER_COLOR,
  side: DoubleSide,
  transparent: true,
  opacity: 0.7,
  depthWrite: false,
});

// Per-planet ownership ring. Biome textures drive each planet's sphere (see
// assets/procedural/biomeTexture.ts), so ownership can't be read off the sphere
// colour. It is shown by this thin flat ring hugging the planet silhouette,
// coloured with the owning faction's HUD colour. Unowned planets hide the ring
// entirely (no border = neutral), so the presence + colour of a ring reads
// ownership unambiguously. The geometry is shared module-scope (one buffer,
// many meshes); each planet gets its OWN MeshBasicMaterial so a capture
// recolours just that planet's ring.
const OWNER_RING_INNER_RADIUS = 7.5;
const OWNER_RING_OUTER_RADIUS = 9.5;
const OWNER_RING_Y_LIFT = 0.4;
const OWNER_RING_GEOMETRY = new RingGeometry(OWNER_RING_INNER_RADIUS, OWNER_RING_OUTER_RADIUS, 40);
OWNER_RING_GEOMETRY.rotateX(-Math.PI / 2);

// Fleet selection halo. A flat bright ring encircling a selected fleet's icon
// at the icon's Y, so the player can see at a glance which fleets are picked.
// Faction-neutral cyan (red/blue are reserved for Charter/Marshalate, amber for
// contested) so "selected" reads the same regardless of owner colour. Radii
// encircle the fleet cone (radius ≈ 2.9, length 8 at the 16× display scale). Like
// the owner/contested rings, the geometry + material are module-scope shared (one
// buffer, one material → many meshes) and are NEVER disposed — a re-mounted
// GalaxyScene reuses them.
const FLEET_SELECTION_INNER_RADIUS = 5;
const FLEET_SELECTION_OUTER_RADIUS = 6.5;
const FLEET_SELECTION_COLOR = 0x66e0ff;
const FLEET_SELECTION_GEOMETRY = new RingGeometry(
  FLEET_SELECTION_INNER_RADIUS,
  FLEET_SELECTION_OUTER_RADIUS,
  40,
);
FLEET_SELECTION_GEOMETRY.rotateX(-Math.PI / 2);
const FLEET_SELECTION_MATERIAL = new MeshBasicMaterial({
  color: FLEET_SELECTION_COLOR,
  side: DoubleSide,
  transparent: true,
  opacity: 0.9,
  depthWrite: false,
});

// Fog of war (presentation-only — see `galaxy/visibility.ts`). A system outside
// the local faction's 1-lane sensor range is "fogged": its biome sphere is
// darkened (base albedo × FOG_PLANET_DIM), its ownership ring is hidden (you
// don't know who currently holds it), and its always-on name label is dimmed.
// Lanes whose BOTH endpoints are fogged fade to FOG_HYPERLANE_OPACITY of
// their base opacity so the lit lanes trace the player's known frontier.
const FOG_PLANET_DIM = 0.35;
const FOG_LABEL_OPACITY = 0.5;
const FOG_HYPERLANE_OPACITY = 0.35;

// System name labels hang BELOW the planet sphere. Fleet icons fan out ABOVE
// the planet (FLEET_ICON_Y = 12), so an above-planet label (the old Y = 9) and
// the icons projected within a few pixels of each other under the 45°-pitched
// camera and visually collided — the player couldn't pick out fleets against
// the name text. Anchoring the label below the sphere (LABEL_Y) plus hanging
// the text downward (CSS2DObject.center.y = 0, below) gives a clean vertical
// split: fleets on top, planet, name underneath. The label is an HTML overlay,
// so sitting "below" never z-fights the flat owner ring on the plane.
const LABEL_Y = PLANET_PLANE_Y - PLANET_DISPLAY_SCALE * 2;

// Where the map is dense, a name stands beside its world instead, level with the
// sphere and just clear of the owner ring. `content/map/layout.ts` says which.
const LABEL_SIDE_GAP = 14;
const LABEL_SIDES: ReadonlyMap<string, LabelSide> = new Map(
  GALAXY_MAP.flatMap((s) => (s.label === undefined ? [] : [[s.systemId, s.label] as const])),
);

// Galaxy-view name label styling. Compact + monospace so ~40 always-on labels
// stay legible without dominating the map. The name rides in a dark, slightly
// translucent PILL: over the bright core bulge and the dense starfield a bare
// shadow/stroke washed out, but a filled chip guarantees contrast on ANY
// background without dimming the galaxy art.
function makePlanetLabel(planet: Planet, side: LabelSide | undefined): CSS2DObject {
  const { x, y } = planet.position;
  const div = document.createElement('div');
  div.className = 'galaxy-system-label';
  // Stable per-system selector so overlays (e.g. the tutorial spotlight) can
  // anchor a highlight to a planet's on-map name chip.
  div.setAttribute('data-testid', `galaxy-label-${planet.systemId}`);
  div.textContent = planet.name ?? planet.id;
  div.style.color = 'rgba(233, 241, 252, 0.98)';
  div.style.font = '11px ui-monospace, Menlo, Consolas, monospace';
  div.style.letterSpacing = '0.3px';
  div.style.whiteSpace = 'nowrap';
  div.style.padding = '1px 6px';
  div.style.borderRadius = '6px';
  div.style.background = 'rgba(6, 10, 18, 0.56)';
  div.style.border = '1px solid rgba(130, 160, 210, 0.14)';
  div.style.textShadow = '0 1px 2px rgba(0, 0, 0, 0.9)';
  // pointer-events:none so the label overlay never eats canvas pan/pick events.
  div.style.pointerEvents = 'none';
  const obj = new CSS2DObject(div);
  if (side !== undefined) {
    const right = side === 'right';
    obj.position.set(x + (right ? LABEL_SIDE_GAP : -LABEL_SIDE_GAP), PLANET_PLANE_Y, y);
    obj.center.set(right ? 0 : 1, 0.5);
    return obj;
  }
  obj.position.set(x, LABEL_Y, y);
  // Push the chip BELOW the planet. center.y < 0 translates the element down in
  // SCREEN space (CSS2DRenderer applies translate(-100*x%, -100*y%)), so the gap
  // survives the pitched camera where a pure world-Y drop foreshortens away; the
  // LABEL_Y world offset adds the zoom-proportional part on top.
  obj.center.set(0.5, -0.55);
  return obj;
}

// Invisible, fixed-size anchor centered on a planet's sphere. Carries only a
// `data-testid` so an overlay (the tutorial spotlight) can read its screen rect
// and ring the planet body. Constant screen size (CSS2D doesn't scale with
// zoom) — sized to comfortably cover the sphere at the default galaxy framing.
function makePlanetNode(systemId: string): CSS2DObject {
  const div = document.createElement('div');
  div.className = 'galaxy-system-node';
  div.setAttribute('data-testid', `galaxy-node-${systemId}`);
  div.style.width = '54px';
  div.style.height = '54px';
  div.style.pointerEvents = 'none';
  const obj = new CSS2DObject(div);
  obj.center.set(0.5, 0.5);
  return obj;
}

// Region captions read as backdrop annotations — large, wide-tracked, cool blue,
// distinct from the monospace system pills. They sit ON the disc as map
// decoration, are never fog-dimmed, and are click-through. They carry a faint
// dark pill (subtler than the system pills) so they stay LEGIBLE over a bright
// arm or a lane — a watermark you can still read, not mystery text. The trailing
// letter-spacing pads the right, so a touch of extra left padding keeps the text
// optically centred in the pill.
function makeRegionLabel(text: string): CSS2DObject {
  const div = document.createElement('div');
  div.className = 'galaxy-region-label';
  div.textContent = text.toUpperCase();
  div.style.color = 'rgba(196, 214, 244, 0.82)';
  div.style.font = '600 12px ui-sans-serif, system-ui, -apple-system, sans-serif';
  div.style.letterSpacing = '5px';
  div.style.padding = '3px 7px 3px 12px';
  div.style.borderRadius = '4px';
  div.style.background = 'rgba(7, 11, 19, 0.4)';
  div.style.textShadow = '0 1px 2px rgba(0, 0, 0, 0.95)';
  div.style.whiteSpace = 'nowrap';
  div.style.pointerEvents = 'none';
  const obj = new CSS2DObject(div);
  // Centre the text on its anchor point so it reads as a band caption.
  obj.center.set(0.5, 0.5);
  return obj;
}

// The CSS2D overlay renderer. Its domElement is an absolutely-positioned,
// click-through layer the host stacks over the WebGL canvas. Only constructed
// when a DOM exists (it calls document.createElement internally).
function createGalaxyLabelRenderer(): CSS2DRenderer {
  const r = new CSS2DRenderer();
  r.domElement.style.position = 'absolute';
  r.domElement.style.top = '0';
  r.domElement.style.left = '0';
  r.domElement.style.pointerEvents = 'none';
  return r;
}

// Colour / show / hide a planet's ownership ring. The two sides' rings take
// the owning faction's HUD colour (so the map matches the panel badges);
// unowned (or an unrecognised v2 faction) hides the ring — no border reads as
// neutral, and avoids confusing the grey-blue Charter colour with a grey ring.
function applyOwnerRing(ring: Mesh, ownerId: FactionId | null, factions: readonly Faction[]): void {
  const mat = ring.material as MeshBasicMaterial;
  if (ownerId === null) {
    ring.visible = false;
    return;
  }
  const faction = factions.find((f) => f.id === ownerId);
  if (faction === undefined) {
    ring.visible = false;
    return;
  }
  ring.visible = true;
  mat.color.set(faction.color);
}

// Camera framing. The camera looks down at 45° on the middle of the map. From
// this distance the whole main map stands between the panels at the left and
// right edge of a window from 1280×720 on. The tutorial's four worlds lie closer
// together; main.ts pulls the camera in for them, starting from its own distance.
//
// Backdrop: a deep-space vista plane parented to the camera at local
// Z = GALAXY_BACKGROUND_LOCAL_Z (see `galaxyBackground.ts`). Being a camera
// child it tracks the view at a constant distance, so a single fixed plane
// size covers the whole zoom/pan envelope with no zoom-fit cap; its
// renderOrder=-1000 + depthWrite:false keep it behind every galaxy entity.
const GALAXY_CENTER = new Vector3(250, 0, 200);
const GALAXY_CAMERA_OFFSETS: Readonly<Record<EraId, Vector3>> = {
  armistice: new Vector3(0, 530, 530),
  tutorial: new Vector3(0, 600, 600),
};
const GALAXY_CAMERA_FOV = 45;
const GALAXY_CAMERA_NEAR = 1;
const GALAXY_CAMERA_FAR = 5000;

export type GalaxySceneOptions = {
  readonly store: StoreApi<GalaxyStore>;
  readonly aspect: number;
  // The renderer's canvas, used to convert clientX/clientY into NDC for
  // raycasting (`pickPlanetAt`, `pickFleetAt`, `projectFleetIconCenter`).
  // Optional so tests / non-interactive harnesses can omit it; the pick
  // methods return `null` when no canvas is available.
  readonly canvas?: HTMLCanvasElement;
  // The viewing faction. Fog of war is computed from each peer's own
  // `localFactionId` (`galaxy/visibility.ts`): enemy fleets/garrisons outside
  // its 1-lane sensor range are hidden and fogged systems are dimmed.
  readonly localFactionId: FactionId;
  /** Hide full-galaxy annotations in focused scenarios such as the tutorial. */
  readonly showRegionLabels?: boolean;
  // Currently-selected fleet ids (from the UI-local selection store). The
  // scene draws a route-preview polyline for each selected fleet that is in
  // transit or carries a pending multi-hop `route`. Optional so headless /
  // non-interactive harnesses can omit it (no lines drawn). Read fresh every
  // frame so selection changes reflect immediately without a store edge.
  readonly getSelectedFleetIds?: () => readonly FleetId[];
};

// Screen-space point returned by `projectFleetIconCenter`. Same shape as
// `input/marquee.ts`'s `ScreenPoint` so call sites can hand it directly
// to the marquee handler's `getFleetIconCenter` predicate.
export type GalaxyScreenPoint = {
  readonly x: number;
  readonly y: number;
};

export type GalaxyScene = {
  // Add to host `Scene`: `scene.add(galaxyScene.renderRoot)`. The galaxy
  // camera is one of `renderRoot`'s children so its parented starfield
  // participates in rendering; the host still passes `galaxyScene.camera`
  // (not a different camera) to `renderer.render(scene, camera)`.
  readonly renderRoot: Group;
  readonly camera: PerspectiveCamera;
  // The world-space point the default camera looks at. Exposed so a future
  // pan/zoom controller can clamp camera moves to a sensible region around
  // the galaxy without re-deriving the bounds.
  readonly center: Vector3;
  // CSS2D overlay renderer for the system name labels. `null` in headless
  // environments (no DOM). The host appends `labelRenderer.domElement` over
  // the canvas, sizes it via `setLabelSize`, and calls `renderLabels` once
  // per galaxy frame (see main.ts).
  readonly labelRenderer: CSS2DRenderer | null;
  // Resize the label overlay to the canvas pixel size (no-op when headless).
  setLabelSize(width: number, height: number): void;
  // Draw the system labels for this frame (no-op when headless). Separate from
  // `renderUpdate` so the host can skip it while a battle is in view.
  renderLabels(camera: PerspectiveCamera): void;
  // Adjust camera aspect ratio. The host wires window-resize via
  // `attachResizeHandler(renderer, galaxyScene.camera)` from `render/renderer.ts`,
  // which mutates `camera.aspect` directly; this method is a programmatic
  // entry for tests and future SceneManager swaps that don't go through
  // the window-resize event.
  resize(aspect: number): void;
  // Per-frame hook (mirror of `BattleScene.renderUpdate`). Refreshes
  // fleet positions from the store (transit interpolation along lanes)
  // and re-tints planet meshes when ownership changes.
  renderUpdate(): void;
  // Feed the UI-local fleet selection (from `selectionStore` in main.ts) so the
  // next `renderUpdate` draws a bright halo under each selected fleet's icon.
  // Pass the empty array for a planet / none selection to clear all halos.
  // Presentation-only: never written back to `GalaxyState`, excluded from the
  // replay hash. The host calls this on every selection change.
  setSelectedFleets(ids: readonly FleetId[]): void;
  // Hit-test: client-space (clientX, clientY) → planet id under that
  // pixel, or null. Used by the input layer's `createMarqueeHandlers`
  // / `createGalaxyHandlers` predicates. Returns null when the scene
  // was constructed without a canvas (tests / headless harnesses).
  pickPlanetAt(clientX: number, clientY: number): PlanetId | null;
  // Same shape, fleet edition. `createMarqueeHandlers` falls back to
  // this when `pickPlanetAt` returned null, so planets come first and
  // fleets second.
  pickFleetAt(clientX: number, clientY: number): FleetId | null;
  // Project a fleet icon's world-space position into client-space
  // (clientX, clientY) — the marquee handler reads this to test
  // whether a fleet center falls inside the drag rectangle. Returns
  // null when the icon doesn't exist (e.g. fleet was just destroyed)
  // or when the scene has no canvas.
  projectFleetIconCenter(fleetId: FleetId): GalaxyScreenPoint | null;
  // Idempotent. Detaches owned meshes from the scene graph, disposes the
  // lane geometry/material (the only per-scene-fresh GPU resources;
  // planet / fleet-icon / starfield clones share resources with the
  // loader cache and are released by `loader.disposeAll()` at app
  // shutdown — this scene must NOT dispose them or the next galaxy scene
  // would see freed buffers).
  dispose(): void;
};

export function createGalaxyCamera(aspect: number, era: EraId = 'armistice'): PerspectiveCamera {
  const camera = new PerspectiveCamera(
    GALAXY_CAMERA_FOV,
    aspect,
    GALAXY_CAMERA_NEAR,
    GALAXY_CAMERA_FAR,
  );
  camera.position.copy(GALAXY_CENTER).add(GALAXY_CAMERA_OFFSETS[era]);
  camera.lookAt(GALAXY_CENTER);
  camera.updateMatrixWorld(true);
  return camera;
}

export function createGalaxyScene(opts: GalaxySceneOptions): GalaxyScene {
  const { store, aspect, canvas, localFactionId, getSelectedFleetIds } = opts;
  const initial = store.getState().galaxy;

  // Undirected system graph for fog-of-war sensor range. Lanes are static
  // in v1, so this is built once and reused every frame by
  // `computeVisibleSystems` (cheap: ~80 lanes / ~40 systems).
  const adjacency = buildSystemAdjacency(initial.hyperlanes);

  const renderRoot = new Group();
  renderRoot.name = 'GalaxyRenderRoot';

  // Lighting started as parity with `createDemoLighting` (battle scene) and
  // the gallery's neutral lights, so planets/icons render under conditions
  // close to what the player sees. The galaxy view diverges deliberately: its
  // bright deep-space vista backdrop (`galaxyBackground.ts`) left the planets'
  // shadowed sides reading as too dark against the lit sky, so the ambient
  // fill is raised (0.4 → 0.6) and the key light nudged up (1.0 → 1.15) to
  // lift the shadowed side while keeping the planets' form. The gallery keeps the
  // neutral 0.4/1.0 as the art-review reference.
  const ambient = new AmbientLight(0xffffff, 0.6);
  const directional = new DirectionalLight(0xffffff, 1.15);
  directional.position.set(3, 6, 5);
  renderRoot.add(ambient);
  renderRoot.add(directional);

  // Dedicated raking key light for the fleet icons only. The global key above
  // sits at (3,6,5) — nearly the same hemisphere as the camera, so
  // it lights the icons frontally ("over the shoulder") and the destroyer
  // wedges read as flat silhouettes. This light comes from the side and low
  // (+X, slightly above the map plane, slightly toward the camera) so it rakes
  // across the hull and drops the far facets into shadow-shading — the faceted
  // (flatShading) GLB then shows its panel breaks and the wedge silhouette
  // reads as 3D. Scoped to FLEET_ICON_LIGHT_LAYER so it never touches the
  // planets/disc (which only live on layer 0). No shadow maps: the form comes
  // from cross-lit diffuse shading, which is cheap and clutter-free on the
  // dense 2.5D map.
  const fleetKeyLight = new DirectionalLight(0xffffff, 1.5);
  fleetKeyLight.position.set(10, 3.5, 2.5);
  fleetKeyLight.layers.set(FLEET_ICON_LIGHT_LAYER);
  renderRoot.add(fleetKeyLight);

  // Camera lives inside renderRoot so its parented backdrop participates
  // in rendering — Three's renderer only walks objects rooted at the
  // `Scene` arg of `render(scene, camera)`. The gallery scene uses the
  // same trick (see `galleryScene.ts`); the camera being inside the
  // scene graph does not interfere with `renderer.render(scene, camera)`
  // because Three resolves the camera's world matrix the same way
  // regardless of its scene-graph parent.
  const camera = createGalaxyCamera(aspect, initial.era);
  renderRoot.add(camera);

  // Deep-space backdrop: parented to the camera so it always sits behind the
  // view at a constant distance (no parallax on pan/zoom). The scene owns the
  // local -Z offset so the camera's direct child carries it; the module sizes
  // the plane to cover the FOV with margin and pins draw order via
  // renderOrder=-1000 + depthWrite:false. Per-scene-fresh (not loader-cached),
  // so this scene disposes it in dispose() below.
  const background = createGalaxyBackground();
  background.root.position.set(0, 0, GALAXY_BACKGROUND_LOCAL_Z);
  camera.add(background.root);

  // Spiral galactic disc: a flat, world-space plane on the XZ map plane (just
  // below the planets) that the systems sit on. Unlike the camera-parented sky
  // above, this is added to renderRoot so it pans/zooms WITH the systems. Its
  // additive galaxy-on-black texture composites over the sky and is occluded
  // under the planet spheres; per-scene-fresh, so disposed in dispose() below.
  const disc = createGalaxyDisc();
  disc.root.position.set(GALAXY_DISC_CENTER.x, GALAXY_DISC_Y, GALAXY_DISC_CENTER.z);
  renderRoot.add(disc.root);

  // System id → world-space (x, z) lookup. Built once from the planet
  // list so lane and fleet-icon placement can resolve endpoints
  // without re-scanning the planets array.
  const systemPositions = new Map<string, { readonly x: number; readonly z: number }>();
  for (const planet of initial.planets) {
    systemPositions.set(planet.systemId, {
      x: planet.position.x,
      z: planet.position.y,
    });
  }

  // CSS2D overlay renderer for the system name labels. Constructed only when
  // a DOM exists; the headless scene test runs under `environment: node` with
  // no `document`, so labels are skipped there (the scene still builds).
  const labelRenderer: CSS2DRenderer | null = HAS_DOCUMENT ? createGalaxyLabelRenderer() : null;

  // Planet visuals — per-instance biome sphere + ownership ring + name label.
  //
  // Unlike the old 3-template-clone model (one shared owner-tinted Group per
  // faction), each named system gets its OWN geometry + biome-textured material
  // via `createBiomePlanet`, so the galaxy reads as distinct worlds. These
  // instances are NOT loader-cached, so the scene OWNS their disposal (inverts
  // the old "clones share loader buffers, don't dispose" contract — see
  // `dispose()`). Ownership is shown by the separate ring, not the sphere, so a
  // capture recolours just the ring and never touches the biome texture.
  const planetGroups: Group[] = []; // own geometry/material → dispose on teardown
  // Per-planet-id node lookup — mirror of `fleetIconById` — lets the hit-test
  // methods raycast against planet meshes without walking `renderRoot.children`.
  const planetById = new Map<PlanetId, Group>();
  // Per-planet ownership ring; each carries its own MeshBasicMaterial so a
  // capture recolours one ring without touching the shared geometry.
  const ownerRingById = new Map<PlanetId, Mesh>();
  // Per-planet name label (only populated when a DOM is available).
  const planetLabelById = new Map<PlanetId, CSS2DObject>();
  // Last-rendered owner per planet, so renderUpdate can diff against the
  // current GalaxyState and recolour the ring only on ownership transitions
  // (capture, recapture, neutralise). Stored as the narrowed `PlanetOwnerId`
  // so a v2 faction collapsed to 'unowned' matches the same collapse next
  // tick and does not cause a gratuitous ring update.
  const planetOwnerByIdCache = new Map<PlanetId, PlanetOwnerId>();
  // Fog of war: the biome-sphere materials of each planet (own geometry, so we
  // own these — captured at build time) plus a clone of each material's base
  // colour, so `applyPlanetVisibility` can darken on fog and restore on reveal
  // without re-deriving the albedo. Last-rendered fog state per planet lets
  // renderUpdate skip planets whose fog AND owner are unchanged.
  const planetDimById = new Map<
    PlanetId,
    readonly {
      readonly mat: Material & { color: Color; emissive?: Color };
      readonly base: Color;
      readonly baseEmissive?: Color;
    }[]
  >();
  const planetFogByIdCache = new Map<PlanetId, boolean>();

  // Build (or rebuild) the full visual for one planet: biome sphere, owner
  // ring, name label. Used at construction and for any planet that appears
  // mid-game in `renderUpdate`.
  const addPlanetVisual = (planet: Planet, factions: readonly Faction[]): void => {
    const group = createBiomePlanet(getBiome(planet.systemId, initial.era), planet.systemId);
    group.position.set(planet.position.x, PLANET_PLANE_Y, planet.position.y);
    group.scale.setScalar(PLANET_DISPLAY_SCALE);
    group.name = `planet:${planet.id}`;
    renderRoot.add(group);
    planetGroups.push(group);
    planetById.set(planet.id, group);

    // Capture the sphere's colour-bearing materials (and their base albedo) so
    // fog can darken / restore them. These are per-instance (createBiomePlanet
    // is not loader-cached), so mutating their colour is safe.
    const dimEntries: {
      readonly mat: Material & { color: Color; emissive?: Color };
      readonly base: Color;
      readonly baseEmissive?: Color;
    }[] = [];
    group.traverse((obj) => {
      if (!(obj instanceof Mesh)) return;
      const matOrArr = obj.material as Material | Material[];
      for (const m of Array.isArray(matOrArr) ? matOrArr : [matOrArr]) {
        const colored = m as Material & { color?: Color; emissive?: Color };
        if (colored.color instanceof Color) {
          dimEntries.push({
            mat: colored as Material & { color: Color },
            base: colored.color.clone(),
            baseEmissive: colored.emissive?.clone(),
          });
        }
      }
    });
    planetDimById.set(planet.id, dimEntries);

    const ring = new Mesh(
      OWNER_RING_GEOMETRY,
      new MeshBasicMaterial({
        color: 0xffffff,
        side: DoubleSide,
        transparent: true,
        opacity: 0.9,
        depthWrite: false,
      }),
    );
    ring.position.set(planet.position.x, PLANET_PLANE_Y + OWNER_RING_Y_LIFT, planet.position.y);
    ring.name = `owner-ring:${planet.id}`;
    applyOwnerRing(ring, planet.ownerId, factions);
    renderRoot.add(ring);
    ownerRingById.set(planet.id, ring);

    planetOwnerByIdCache.set(planet.id, planetOwnerKey(planet));

    if (labelRenderer !== null) {
      // The tutorial's worlds use the same ids for other places.
      const side = initial.era === 'tutorial' ? undefined : LABEL_SIDES.get(planet.systemId);
      const label = makePlanetLabel(planet, side);
      renderRoot.add(label);
      planetLabelById.set(planet.id, label);

      // Invisible anchor at the sphere CENTER so overlays (the tutorial
      // spotlight) can ring the planet body itself, not just its name chip.
      const node = makePlanetNode(planet.systemId);
      node.position.set(planet.position.x, PLANET_PLANE_Y, planet.position.y);
      renderRoot.add(node);
    }
  };

  // Apply fog-of-war presentation to one planet. Fogged: darken the biome
  // sphere, hide the ownership ring, dim the name label. Visible: restore the
  // base albedo and show the owner ring. Pure presentation — reads only the
  // captured materials + the planet's owner, never `GalaxyState`.
  const applyPlanetVisibility = (
    planet: Planet,
    fogged: boolean,
    factions: readonly Faction[],
  ): void => {
    const ring = ownerRingById.get(planet.id);
    if (ring !== undefined) {
      if (fogged) ring.visible = false;
      else applyOwnerRing(ring, planet.ownerId, factions);
    }
    const entries = planetDimById.get(planet.id);
    if (entries !== undefined) {
      for (const entry of entries) {
        entry.mat.color.copy(entry.base);
        if (fogged) entry.mat.color.multiplyScalar(FOG_PLANET_DIM);
        if (entry.mat.emissive && entry.baseEmissive) {
          entry.mat.emissive.copy(entry.baseEmissive);
          if (fogged) entry.mat.emissive.multiplyScalar(FOG_PLANET_DIM);
        }
      }
    }
    const label = planetLabelById.get(planet.id);
    if (label !== undefined) {
      (label.element as HTMLElement).style.opacity = fogged ? String(FOG_LABEL_OPACITY) : '';
    }
  };

  for (const planet of initial.planets) addPlanetVisual(planet, initial.factions);

  // Initial fog pass — compute the local faction's visible systems from the
  // seed state and dim everything outside sensor range so the first rendered
  // frame is already fogged (no one-frame flash of the full galaxy before
  // renderUpdate runs).
  const initialVisible = computeVisibleSystems(initial, localFactionId, adjacency);
  for (const planet of initial.planets) {
    const fogged = !initialVisible.has(planet.systemId);
    applyPlanetVisibility(planet, fogged, initial.factions);
    planetFogByIdCache.set(planet.id, fogged);
  }

  // Region captions, each in the open space of its region (`labelPos` in
  // content/map/regions.ts). Backdrop decor: NOT registered in planetLabelById,
  // so fog-of-war never dims them. Only built when a DOM exists.
  const regionLabels: CSS2DObject[] = [];
  if (labelRenderer !== null && opts.showRegionLabels !== false) {
    for (const region of GALAXY_REGIONS) {
      const label = makeRegionLabel(region.name);
      label.position.set(region.labelPos.x, PLANET_PLANE_Y + 0.5, region.labelPos.z);
      renderRoot.add(label);
      regionLabels.push(label);
    }
  }

  // Lanes — `createHyperlane(from, to)` builds fresh CylinderGeometry
  // per call (each lane has unique length / orientation), so we keep
  // explicit references to dispose the geometry on teardown. The
  // procedural module's registered factory returns a unit-length
  // placeholder along +X; we don't use it here because every real
  // lane needs the actual endpoint pair.
  const hyperlaneGroups: Group[] = [];
  // Fog of war: per-lane materials + base opacity + endpoint systems, so a lane
  // whose both endpoints are fogged can fade. Last-rendered fog state lets
  // renderUpdate skip lanes whose fog state is unchanged.
  const hyperlaneById = new Map<
    string,
    {
      readonly mats: readonly { readonly mat: Material; readonly baseOpacity: number }[];
      readonly aSys: string;
      readonly bSys: string;
    }
  >();
  const hyperlaneFogCache = new Map<string, boolean>();
  for (const lane of initial.hyperlanes) {
    const a = systemPositions.get(lane.endpointASystemId);
    const b = systemPositions.get(lane.endpointBSystemId);
    if (a === undefined || b === undefined) {
      // Defensive: a lane referencing a non-existent system is a
      // scenario-factory bug, not a render-time recoverable. Skip rather
      // than crash the scene — the bug surfaces as a missing edge,
      // visible in dev.
      continue;
    }
    const fromVec = new Vector3(a.x, PLANET_PLANE_Y, a.z);
    const toVec = new Vector3(b.x, PLANET_PLANE_Y, b.z);
    // Every lane renders at one uniform weight — the per-route major/minor
    // tiering read as noise, so all lanes share a single medium style.
    const laneGroup = createHyperlane(fromVec, toVec);
    laneGroup.name = `hyperlane:${lane.id}`;
    renderRoot.add(laneGroup);
    hyperlaneGroups.push(laneGroup);
    // Capture lane materials for fog dimming (the lane material is already
    // `transparent`, so adjusting opacity takes effect).
    const laneMats: { readonly mat: Material; readonly baseOpacity: number }[] = [];
    laneGroup.traverse((obj) => {
      if (!(obj instanceof Mesh)) return;
      const matOrArr = obj.material as Material | Material[];
      for (const m of Array.isArray(matOrArr) ? matOrArr : [matOrArr]) {
        m.transparent = true;
        laneMats.push({ mat: m, baseOpacity: m.opacity });
      }
    });
    hyperlaneById.set(lane.id, {
      mats: laneMats,
      aSys: lane.endpointASystemId,
      bSys: lane.endpointBSystemId,
    });
  }

  // Dim a lane to FOG_HYPERLANE_OPACITY of its base opacity when both endpoints
  // are fogged; restore otherwise.
  const applyHyperlaneFog = (laneId: string, bothFogged: boolean): void => {
    const lane = hyperlaneById.get(laneId);
    if (lane === undefined) return;
    for (const entry of lane.mats) {
      entry.mat.opacity = bothFogged
        ? entry.baseOpacity * FOG_HYPERLANE_OPACITY
        : entry.baseOpacity;
    }
  };

  // Initial lane fog pass (mirror of the planet pass above).
  for (const [laneId, lane] of hyperlaneById) {
    const bothFogged = !initialVisible.has(lane.aSys) && !initialVisible.has(lane.bSys);
    applyHyperlaneFog(laneId, bothFogged);
    hyperlaneFogCache.set(laneId, bothFogged);
  }

  // Contested-system markers. One ring mesh per active
  // `Encounter.systemId`. The pool is populated lazily inside
  // `renderUpdate` as encounters appear / disappear; the seed
  // `GalaxyState` has `encounters: []` so the initial pool is empty
  // (the marker mesh allocation cost is paid lazily, never on the hot
  // path of a galaxy without active battles).
  const contestedMarkers = new Map<string, Mesh>();

  // Fleet selection halos. `selectedFleetIds` is the desired set, fed by the
  // host via `setSelectedFleets` (UI-local selection lives in `selectionStore`,
  // not in `GalaxyState`). `fleetSelectionMarkerById` is the live halo-mesh
  // pool, diffed each frame in `renderUpdate` against
  // (selectedFleetIds ∩ fleetIconById) so a halo follows its fleet through
  // transit and disappears when the fleet is deselected, fogged, or destroyed.
  const selectedFleetIds = new Set<FleetId>();
  const fleetSelectionMarkerById = new Map<FleetId, Mesh>();

  // Fleet icons — one cloned Group per fleet, faction-tinted. The clone
  // pool is built once from the seed state; subsequent ticks reposition
  // existing clones via `renderUpdate` rather than rebuilding the pool.
  // A fleet in transit is interpolated along its lane (read from the
  // store on each render frame). For symmetry with planet clones, scale
  // and parent live here rather than in the registry factory.
  const fleetClones: Group[] = [];
  // Per-fleet-id node lookup so renderUpdate can reposition the right
  // clone without an O(N) scan of `renderRoot.children` per fleet per
  // frame. Scoped to the closure rather than `renderRoot.getObjectByName`
  // because the latter walks the entire subtree on every call.
  const fleetIconById = new Map<string, Group>();
  // Route-preview polylines, one per selected fleet that has somewhere to go.
  // The material is shared across every line (scene-owned, disposed at
  // teardown); each line owns its `BufferGeometry`, rebuilt per frame from the
  // fleet's current position + remaining waypoints.
  const routeLineMaterial = new LineBasicMaterial({
    color: ROUTE_LINE_COLOR,
    transparent: true,
    opacity: 0.9,
    depthTest: false,
  });
  const routeLineById = new Map<FleetId, Line>();

  // Faction-colour tint for galaxy fleet icons. The authored GLB icons are grey
  // metal (native materials, for the battle scene); on the map we instead want
  // them to read as their owner's colour at a glance. So each icon's material is
  // swapped for a per-faction tinted clone — low metalness so the albedo hue
  // dominates, plus a faint emissive so the colour stays legible against the
  // dark backdrop and fog. One material per faction, cached and disposed at
  // teardown (the icon Group clones themselves stay loader-owned, as before).
  const fleetTintMaterials = new Map<AssetFactionId, Material>();
  const tintFleetIcon = (
    instance: Group,
    factionKey: AssetFactionId,
    factions: readonly Faction[],
  ): void => {
    let tinted = fleetTintMaterials.get(factionKey);
    if (tinted === undefined) {
      // Clone from the template's first mesh material so the tint inherits the
      // model's map/normal/flatShading setup, then recolour.
      let source: Material | undefined;
      instance.traverse((o) => {
        const mesh = o as Mesh;
        if (source === undefined && mesh.isMesh) {
          source = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
        }
      });
      if (source === undefined) return;
      const color = new Color(factions.find((f) => f.id === factionKey)?.color ?? 0xffffff);
      const clone = source.clone();
      const std = clone as MeshStandardMaterial;
      if (std.color) std.color.copy(color);
      if (std.isMeshStandardMaterial) {
        std.metalness = 0.15;
        std.roughness = 0.55;
        std.emissive.copy(color);
        // Keep only a faint emissive floor for legibility against the dark
        // backdrop/fog. The earlier 0.3 self-illuminated the whole hull
        // uniformly, washing out the light→dark gradient the raking
        // `fleetKeyLight` now provides — so the geometry read flat. Lowered so
        // diffuse shading (which defines the form) dominates over the glow.
        std.emissiveIntensity = 0.12;
      }
      tinted = clone;
      fleetTintMaterials.set(factionKey, clone);
    }
    instance.traverse((o) => {
      const mesh = o as Mesh;
      if (mesh.isMesh) {
        mesh.material = tinted as Material;
        // Additively enroll the mesh in the icon light layer so the raking
        // `fleetKeyLight` reaches it. `enable` (not `set`) keeps layer 0, so
        // the camera still draws it and the global ambient/key still light it.
        mesh.layers.enable(FLEET_ICON_LIGHT_LAYER);
      }
    });
  };

  const initialDockedClusters = computeDockedClusters(initial.fleets);
  for (const fleet of initial.fleets) {
    const factionKey = fleetFactionKey(fleet);
    if (factionKey === null) continue; // v2 factions have no v1 icon asset
    // Fog of war: an enemy fleet outside the local faction's sensor range has
    // no icon (and is therefore unpickable). Own fleets are always shown.
    if (!isFleetVisible(fleet, localFactionId, initialVisible)) continue;
    const template = loadGroupSync(fleetIconAssetId(factionKey));
    const instance = template.clone(true);
    instance.scale.setScalar(fleetIconScale(factionKey, template));
    tintFleetIcon(instance, factionKey, initial.factions);
    instance.name = `fleet:${fleet.id}`;
    placeFleetIcon(instance, fleet, systemPositions, initialDockedClusters);
    renderRoot.add(instance);
    fleetClones.push(instance);
    fleetIconById.set(fleet.id, instance);
  }

  let disposed = false;

  // Reused across pick calls so hot-path doesn't allocate. Three's
  // Raycaster mutates ndc + ray internals between calls, but exposes a
  // pure-input API via `setFromCamera` so reuse is safe.
  const raycaster = new Raycaster();
  const ndc = new Vector2();
  // Scratch vector for `projectFleetIconCenter` so the per-frame projection
  // math stays allocation-free.
  const projectionScratch = new Vector3();

  // --- System-label occlusion -----------------------------------------------
  // CSS2D labels live in a DOM layer that always paints OVER the WebGL canvas,
  // so a planet/fleet physically in front of a label still shows through its
  // pill. Each frame we hide a label whose screen anchor is covered by a NEARER
  // planet sphere or fleet icon: planets occlude the names of planets behind
  // them, and fleet icons read on top of the pills. We toggle `visibility` (not
  // `opacity`) so this composes with the fog-of-war opacity dimming. Reused
  // scratch keeps the per-frame pass (nearly) allocation-free.
  //
  // Names keep their size while the map shrinks, so zoomed out they would pile
  // up. There a name that would lie on another one, or on a region caption, is
  // left out: captions come first, then the player's worlds, then what they can
  // see, then the rest.
  const occAnchorScratch = new Vector3();
  const occSourceScratch = new Vector3();
  type ScreenDisc = {
    sx: number;
    sy: number;
    z: number;
    r: number;
    pid: PlanetId | null;
  };
  const occluderScratch: ScreenDisc[] = [];
  const takenScratch: DOMRect[] = [];
  const labelRank = (pid: PlanetId): number => {
    if (planetFogByIdCache.get(pid) === true) return 2;
    return planetOwnerByIdCache.get(pid) === localFactionId ? 0 : 1;
  };
  const applyLabelOcclusion = (): void => {
    if (labelRenderer === null || canvas === undefined) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;
    camera.updateMatrixWorld();
    // Pixels per world-unit at unit depth: half the viewport height over
    // tan(half-FOV). A sphere of world radius R at camera distance D spans
    // ≈ R * focal / D screen pixels.
    const focal = rect.height / 2 / Math.tan((GALAXY_CAMERA_FOV * Math.PI) / 180 / 2);

    occluderScratch.length = 0;
    const pushOccluder = (pos: Vector3, worldRadius: number, pid: PlanetId | null): void => {
      occSourceScratch.copy(pos).project(camera);
      const dist = camera.position.distanceTo(pos);
      // Viewport-space (matches the label element's getBoundingClientRect).
      occluderScratch.push({
        sx: ((occSourceScratch.x + 1) / 2) * rect.width + rect.left,
        sy: ((1 - occSourceScratch.y) / 2) * rect.height + rect.top,
        z: occSourceScratch.z,
        r: (worldRadius / dist) * focal,
        pid,
      });
    };
    for (const [pid, group] of planetById) {
      pushOccluder(group.position, PLANET_DISPLAY_SCALE, pid);
    }
    for (const [, icon] of fleetIconById) {
      pushOccluder(icon.position, FLEET_ICON_OCCLUDER_RADIUS, null);
    }

    takenScratch.length = 0;
    for (const label of regionLabels) takenScratch.push(label.element.getBoundingClientRect());
    const ranked = [...planetLabelById].sort(([a], [b]) => labelRank(a) - labelRank(b));
    for (const [pid, label] of ranked) {
      const el = label.element as HTMLElement;
      // Test the pill's WHOLE rendered box, not just its anchor — so an occluder
      // covering only the leading/trailing edge of the text still counts. The
      // box reflects last frame's layout (one frame stale, imperceptible); a
      // visibility:hidden element still reports its box, so it can un-hide.
      const box = el.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) {
        el.style.visibility = 'visible';
        continue;
      }
      occAnchorScratch.copy(label.position).project(camera);
      const lz = occAnchorScratch.z;
      let occluded = false;
      for (const o of occluderScratch) {
        if (o.pid === pid) continue; // never occlude a label with its own planet
        if (o.z >= lz) continue; // occluder must be strictly nearer the camera
        // Circle (occluder) vs pill rect: clamp the circle centre to the rect,
        // then test the gap against the radius.
        const nx = o.sx < box.left ? box.left : o.sx > box.right ? box.right : o.sx;
        const ny = o.sy < box.top ? box.top : o.sy > box.bottom ? box.bottom : o.sy;
        const dx = o.sx - nx;
        const dy = o.sy - ny;
        if (dx * dx + dy * dy <= o.r * o.r) {
          occluded = true;
          break;
        }
      }
      const crowded = takenScratch.some(
        (t) => box.left < t.right && t.left < box.right && box.top < t.bottom && t.top < box.bottom,
      );
      if (!occluded && !crowded) takenScratch.push(box);
      el.style.visibility = occluded || crowded ? 'hidden' : 'visible';
    }
  };

  // Convert (clientX, clientY) into NDC ([-1, 1]) using the canvas's
  // bounding rect, OR null if the scene has no canvas (headless /
  // test). The renderer's domElement getBoundingClientRect is the
  // canonical coordinate basis Three.js raycasters expect.
  const clientToNdc = (clientX: number, clientY: number): Vector2 | null => {
    if (canvas === undefined) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    ndc.y = -(((clientY - rect.top) / rect.height) * 2 - 1);
    return ndc;
  };

  // Resolve a client-space click against the union of (planet, fleet)
  // meshes and return the closest hit. Three's `intersectObjects(...,
  // recursive)` returns hits sorted ascending by distance; we walk them
  // in order, climbing each hit's parent chain until we find a Group
  // registered in either map. The first match wins, so a docked fleet
  // icon (rendered above its parent planet at FLEET_ICON_Y) correctly
  // beats the planet behind it — which matches player intuition: "I
  // clicked the visible icon, the icon wins."
  type PickResult =
    | { readonly kind: 'planet'; readonly id: PlanetId }
    | { readonly kind: 'fleet'; readonly id: FleetId };
  const pickAt = (clientX: number, clientY: number): PickResult | null => {
    const ndcPoint = clientToNdc(clientX, clientY);
    if (ndcPoint === null) return null;
    raycaster.setFromCamera(ndcPoint, camera);
    const targets: Object3D[] = [...planetById.values(), ...fleetIconById.values()];
    if (targets.length === 0) return null;
    const hits = raycaster.intersectObjects(targets, true);
    for (const hit of hits) {
      let node: Object3D | null = hit.object;
      while (node !== null) {
        for (const [id, registered] of fleetIconById) {
          if (registered === node) return { kind: 'fleet', id };
        }
        for (const [id, registered] of planetById) {
          if (registered === node) return { kind: 'planet', id };
        }
        node = node.parent;
      }
    }
    return null;
  };

  return {
    renderRoot,
    camera,
    center: GALAXY_CENTER.clone(),
    labelRenderer,
    setLabelSize(width: number, height: number): void {
      labelRenderer?.setSize(width, height);
    },
    renderLabels(activeCamera: PerspectiveCamera): void {
      if (labelRenderer === null) return;
      // Render labels rooted at `renderRoot` (where the CSS2DObjects live),
      // not the host Scene — the renderRoot sits at world origin with no
      // transform, so its local frame is world space. CSS2DRenderer.render is
      // typed for `Scene` but only traverses the object graph, so a `Group`
      // root works at runtime; cast through the call signature to say so.
      (labelRenderer.render as unknown as (root: Object3D, cam: PerspectiveCamera) => void)(
        renderRoot,
        activeCamera,
      );
    },
    resize(nextAspect: number): void {
      camera.aspect = nextAspect;
      camera.updateProjectionMatrix();
    },
    pickPlanetAt(clientX: number, clientY: number): PlanetId | null {
      const hit = pickAt(clientX, clientY);
      return hit !== null && hit.kind === 'planet' ? hit.id : null;
    },
    pickFleetAt(clientX: number, clientY: number): FleetId | null {
      const hit = pickAt(clientX, clientY);
      return hit !== null && hit.kind === 'fleet' ? hit.id : null;
    },
    projectFleetIconCenter(fleetId: FleetId): GalaxyScreenPoint | null {
      if (canvas === undefined) return null;
      const node = fleetIconById.get(fleetId);
      if (node === undefined) return null;
      // World-space centroid → clip-space → NDC → client-space. The
      // node's position is its local origin; for icon Groups whose
      // children are centered, that's the visual centroid as far as
      // the marquee inside-rect test is concerned.
      projectionScratch.copy(node.position);
      projectionScratch.project(camera);
      const rect = canvas.getBoundingClientRect();
      const x = ((projectionScratch.x + 1) / 2) * rect.width + rect.left;
      const y = ((1 - projectionScratch.y) / 2) * rect.height + rect.top;
      return { x, y };
    },
    setSelectedFleets(ids: readonly FleetId[]): void {
      // Cheap: just replace the desired set. The halo mesh add / reposition /
      // prune happens in `renderUpdate` so a selected transit fleet's halo is
      // re-placed every frame and a fleet that fogs over / dies loses its halo
      // without the host having to re-call this.
      selectedFleetIds.clear();
      for (const id of ids) selectedFleetIds.add(id);
    },
    renderUpdate(): void {
      // Re-read the canonical galaxy state from the store and refresh:
      //   1. Planet ownership tint — diff each planet's current owner
      //      against the last-rendered owner; on change, swap the clone
      //      for one drawn from the new owner's `planet:default:<owner>`
      //      registry id (capture / recapture / neutralise all flow
      //      through this path).
      //   2. Fleet positions — docked fleets sit at their parent
      //      planet's center (Y-offset above the planet plane); transit
      //      fleets interpolate linearly along the lane between
      //      source and target system positions.
      //
      // Why swap the clone instead of mutating material.color: the
      // loader caches one Group per asset id and `Group.clone(true)`
      // shares geometry+material with the cached template (see
      // src/render/loader.ts). Mutating a clone's material.color would
      // re-tint every other clone of the same owner *and* the cached
      // template — every charter planet would shift the moment one
      // changed hands. A per-instance material clone would defeat the
      // loader cache, so we swap the Group clone instead. The asset
      // registry already publishes one template per owner; ownership
      // transitions are rare (per-game seconds, not per frame) so the
      // allocation cost is irrelevant.
      //
      // The render-side is allowed to use float math (lerp, division
      // for the interpolation factor) — the determinism contract
      // scopes to the sim layers (determinism.md), not the renderer. The
      // ownership diff itself reads only from the store snapshot, no
      // wall-clock or PRNG involvement.
      //
      // Dynamic fleet pool: deploy-garrison (galaxy-commands.md),
      // split-fleet (fleets.md), and future encounter spawns create new
      // fleets mid-game. Dead fleets (battle wipe, merge absorption)
      // disappear from `current.fleets`. We diff the live pool against
      // `fleetIconById` and add / remove icons accordingly so
      // newly-spawned fleets are visible and absorbed ones don't leave
      // stale clones in the scene graph.
      const current = store.getState().galaxy;

      // Fog of war: the systems the local faction can currently see (within one
      // lane of an owned planet or fleet). Recomputed each frame because
      // ownership / fleet positions shift; cheap over ~40 systems. Drives
      // planet dimming, enemy-fleet/garrison gating, contested markers, and
      // lane dimming below.
      const visibleSystems = computeVisibleSystems(current, localFactionId, adjacency);

      // --- Planet ownership ring + fog ----------------------------------
      // Biome textures are fixed per system; ownership lives on the ring and
      // fog lives on the sphere/label/ring-visibility. Diff each planet's owner
      // AND fog state against the last-rendered values and, on a change, update
      // just that planet — the biome sphere is never rebuilt, so a capture or a
      // fog transition is a cheap material recolour rather than a Group swap.
      // The id-tagged name on the biome sphere is preserved so pickers /
      // selection code keyed off `getObjectByName('planet:<id>')` keep working.
      // A planet new to this scene (defensive: v1 never adds planets mid-game)
      // gets its full visual built then immediately fogged.
      for (const planet of current.planets) {
        const ring = ownerRingById.get(planet.id);
        const fogged = !visibleSystems.has(planet.systemId);
        if (ring === undefined) {
          addPlanetVisual(planet, current.factions);
          applyPlanetVisibility(planet, fogged, current.factions);
          planetFogByIdCache.set(planet.id, fogged);
          continue;
        }
        const nextOwnerKey = planetOwnerKey(planet);
        const ownerChanged = planetOwnerByIdCache.get(planet.id) !== nextOwnerKey;
        const fogChanged = planetFogByIdCache.get(planet.id) !== fogged;
        if (!ownerChanged && !fogChanged) continue;
        applyPlanetVisibility(planet, fogged, current.factions);
        planetOwnerByIdCache.set(planet.id, nextOwnerKey);
        planetFogByIdCache.set(planet.id, fogged);
      }

      // --- Fleet pool diff ----------------------------------------------
      // Cluster docked fleets by system so multiple fleets sharing a
      // world get fanned out around the system marker rather than stacked
      // on the same point. Recomputed per frame because the docked set
      // shifts (capture, deploy-garrison, reinforcement, battle wipe).
      const dockedClusters = computeDockedClusters(current.fleets);
      const liveFleetIds = new Set<FleetId>();
      for (const fleet of current.fleets) {
        // Fog of war: an enemy fleet outside sensor range is omitted from the
        // live set, so the prune pass below removes its icon if it had one (it
        // moved into fog) and it never gets created while fogged. Own fleets
        // always pass.
        if (!isFleetVisible(fleet, localFactionId, visibleSystems)) continue;
        liveFleetIds.add(fleet.id);
        let node = fleetIconById.get(fleet.id);
        if (node === undefined) {
          const factionKey = fleetFactionKey(fleet);
          if (factionKey === null) continue;
          const template = loadGroupSync(fleetIconAssetId(factionKey));
          node = template.clone(true);
          node.scale.setScalar(fleetIconScale(factionKey, template));
          tintFleetIcon(node, factionKey, current.factions);
          node.name = `fleet:${fleet.id}`;
          renderRoot.add(node);
          fleetClones.push(node);
          fleetIconById.set(fleet.id, node);
        }
        placeFleetIcon(node, fleet, systemPositions, dockedClusters);
      }
      // Remove icons for fleets that no longer exist. Iteration over a
      // map snapshot (`Array.from`) so the in-place delete is safe.
      for (const [id, node] of Array.from(fleetIconById.entries())) {
        if (liveFleetIds.has(id)) continue;
        renderRoot.remove(node);
        const cloneIndex = fleetClones.indexOf(node);
        if (cloneIndex >= 0) fleetClones.splice(cloneIndex, 1);
        fleetIconById.delete(id);
        // Geometry/material is loader-cached — same disposal contract
        // as the static `fleetClones` cleanup in `dispose()`.
      }

      // --- Fleet selection halos -----------------------------------------
      // A bright flat ring under each selected fleet that currently has a live
      // icon. Position is re-derived from the icon node placed above this frame
      // (`placeFleetIcon` already set its docked-cluster offset or transit
      // interpolation), so a selected transit fleet's halo tracks it. A
      // selected fleet with no live icon (fogged, destroyed, or absorbed
      // mid-selection) gets no halo and any stale one is pruned below. Multiple
      // docked fleets selected at one system each get their own halo at their
      // fanned-out offset.
      for (const fleetId of selectedFleetIds) {
        const icon = fleetIconById.get(fleetId);
        if (icon === undefined) continue;
        let marker = fleetSelectionMarkerById.get(fleetId);
        if (marker === undefined) {
          marker = new Mesh(FLEET_SELECTION_GEOMETRY, FLEET_SELECTION_MATERIAL);
          marker.name = `fleet-selection:${fleetId}`;
          renderRoot.add(marker);
          fleetSelectionMarkerById.set(fleetId, marker);
        }
        marker.position.copy(icon.position);
      }
      // Prune halos whose fleet is no longer selected OR no longer has an icon.
      for (const [fleetId, marker] of Array.from(fleetSelectionMarkerById.entries())) {
        if (selectedFleetIds.has(fleetId) && fleetIconById.has(fleetId)) continue;
        renderRoot.remove(marker);
        fleetSelectionMarkerById.delete(fleetId);
        // Geometry+material are module-scope shared — do NOT dispose here.
      }

      // --- Contested-system markers ------------------------------- Diff
      // the live encounter set against the marker pool. A new encounter
      // spawns a fresh ring above its system; encounters removed by
      // `applyBattleResult` take their markers with them. Multiple
      // concurrent encounters at distinct systems each get their own
      // marker. The marker mesh shares module-scope geometry+material, so
      // creation is allocation-light (one `Mesh` wrapper per system, no GPU
      // upload).
      const liveContestedSystemIds = new Set<string>();
      for (const encounter of current.encounters) {
        // Fog of war: don't reveal a battle at a system the local faction can't
        // see. Omitting it from the live set lets the prune pass drop a marker
        // whose system has fogged over.
        if (!visibleSystems.has(encounter.systemId)) continue;
        liveContestedSystemIds.add(encounter.systemId);
        if (contestedMarkers.has(encounter.systemId)) continue;
        const pos = systemPositions.get(encounter.systemId);
        if (pos === undefined) continue;
        const marker = new Mesh(CONTESTED_MARKER_GEOMETRY, CONTESTED_MARKER_MATERIAL);
        marker.position.set(pos.x, PLANET_PLANE_Y + CONTESTED_MARKER_Y_LIFT, pos.z);
        marker.name = `encounter:${encounter.systemId}`;
        renderRoot.add(marker);
        contestedMarkers.set(encounter.systemId, marker);
      }
      for (const [systemId, mesh] of Array.from(contestedMarkers.entries())) {
        if (liveContestedSystemIds.has(systemId)) continue;
        renderRoot.remove(mesh);
        contestedMarkers.delete(systemId);
        // Geometry/material are module-scope shared — same disposal
        // contract as planet/fleet clones: do not dispose here.
      }

      // --- Lane fog ------------------------------------------------------
      // Fade lanes whose both endpoints are fogged so the lit lanes trace the
      // player's known frontier. Skip lanes whose fog state is unchanged.
      for (const [laneId, lane] of hyperlaneById) {
        const bothFogged = !visibleSystems.has(lane.aSys) && !visibleSystems.has(lane.bSys);
        if (hyperlaneFogCache.get(laneId) === bothFogged) continue;
        applyHyperlaneFog(laneId, bothFogged);
        hyperlaneFogCache.set(laneId, bothFogged);
      }

      // --- Route-preview lines (selected fleets) -------------------------
      // For each selected fleet with somewhere to go (in transit, or docked
      // with a pending multi-hop `route`), trace a polyline from its current
      // icon position through every system it will dock at. The start vertex
      // reuses the icon node's XZ (already interpolated this frame above), so
      // the line stays glued to the moving fleet. Lines for fleets that are
      // deselected, arrived (route emptied), or fogged out are pruned.
      const selectedIds = getSelectedFleetIds === undefined ? [] : getSelectedFleetIds();
      const desiredRouteIds = new Set<FleetId>();
      for (const id of selectedIds) {
        const node = fleetIconById.get(id);
        if (node === undefined) continue; // not present / fogged → no icon, no line
        const fleet = current.fleets.find((f) => f.id === id);
        if (fleet === undefined) continue;
        const points = buildRoutePoints(node, fleet, systemPositions);
        if (points.length < 6) continue; // fewer than two vertices → nothing to draw
        desiredRouteIds.add(id);
        const geometry = new BufferGeometry();
        geometry.setAttribute('position', new Float32BufferAttribute(points, 3));
        const existing = routeLineById.get(id);
        if (existing === undefined) {
          const line = new Line(geometry, routeLineMaterial);
          line.name = `route:${id}`;
          line.renderOrder = ROUTE_LINE_RENDER_ORDER;
          line.frustumCulled = false;
          renderRoot.add(line);
          routeLineById.set(id, line);
        } else {
          existing.geometry.dispose();
          existing.geometry = geometry;
        }
      }
      for (const [id, line] of Array.from(routeLineById.entries())) {
        if (desiredRouteIds.has(id)) continue;
        renderRoot.remove(line);
        line.geometry.dispose();
        routeLineById.delete(id);
      }

      // Hide labels behind nearer planets/fleets. Runs every frame (camera-
      // dependent) right before the host's renderLabels pass.
      applyLabelOcclusion();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      // Deep-space vista backdrop is per-scene-fresh — frees its plane
      // geometry/material/texture here.
      background.dispose();
      // Spiral disc is per-scene-fresh too — frees its plane geometry/material
      // /texture and detaches from renderRoot.
      disc.dispose();
      // Region labels own no GPU resources — detach so the labelRenderer stops
      // drawing them and the GC can reclaim the DOM nodes.
      for (const label of regionLabels) label.removeFromParent();
      regionLabels.length = 0;
      // Biome planets own their geometry+material (per-instance, NOT loader
      // cached) — dispose them. This inverts the old clone contract.
      for (const group of planetGroups) {
        renderRoot.remove(group);
        disposeObject3D(group, { textures: true });
      }
      planetGroups.length = 0;
      planetById.clear();
      // Owner rings: each carries its own material (dispose it); the geometry
      // is module-scope shared (do NOT dispose — a re-mounted scene reuses it).
      for (const ring of ownerRingById.values()) {
        renderRoot.remove(ring);
        (ring.material as MeshBasicMaterial).dispose();
      }
      ownerRingById.clear();
      // Labels own no GPU resources — just detach so the labelRenderer stops
      // drawing them and the GC can reclaim the DOM nodes.
      for (const label of planetLabelById.values()) label.removeFromParent();
      planetLabelById.clear();
      if (labelRenderer !== null) labelRenderer.domElement.remove();
      for (const clone of fleetClones) renderRoot.remove(clone);
      // Route-preview lines: each owns its geometry (per-frame rebuilt);
      // the material is shared and scene-owned. Free both.
      for (const line of routeLineById.values()) {
        renderRoot.remove(line);
        line.geometry.dispose();
      }
      routeLineById.clear();
      routeLineMaterial.dispose();
      for (const marker of contestedMarkers.values()) {
        renderRoot.remove(marker);
        // Geometry+material are module-scope shared across every
        // GalaxyScene instance; do NOT dispose them or a re-mounted
        // scene would see freed GPU buffers.
      }
      contestedMarkers.clear();
      for (const marker of fleetSelectionMarkerById.values()) {
        renderRoot.remove(marker);
        // Geometry+material are module-scope shared across every GalaxyScene
        // instance; do NOT dispose them (same contract as the contested marker).
      }
      fleetSelectionMarkerById.clear();
      selectedFleetIds.clear();
      for (const lane of hyperlaneGroups) {
        renderRoot.remove(lane);
        // Lane geometry+material is per-scene-fresh, not loader-cached.
        disposeObject3D(lane);
      }
      // Per-faction fleet-icon tint materials are scene-owned (cloned, not
      // loader-cached) so we free them here.
      for (const m of fleetTintMaterials.values()) m.dispose();
      fleetTintMaterials.clear();
      renderRoot.remove(camera);
      renderRoot.remove(ambient);
      renderRoot.remove(directional);
      renderRoot.removeFromParent();
      // Fleet-icon clones share geometry+material with loader cache entries —
      // disposing them here would leave the next GalaxyScene constructor
      // calling `loadGroupSync` and getting back a template whose GPU buffers
      // are freed. The host owns the loader cache via `loader.disposeAll()` at
      // app shutdown. (The deep-space backdrop, biome planets, and ring
      // materials are per-scene-fresh and freed above.)
    },
  };
}

function planetOwnerKey(planet: Planet): PlanetOwnerId {
  if (planet.ownerId === null) return 'unowned';
  if (planet.ownerId === 'charter' || planet.ownerId === 'marshalate') {
    return planet.ownerId;
  }
  // v2 faction landing on a v1 planet asset registry: render as unowned
  // until it has planet variants of its own. Surfaces as a
  // visible "neutral" tint in the gallery, never a runtime crash.
  return 'unowned';
}

function fleetFactionKey(fleet: Fleet): AssetFactionId | null {
  if (fleet.ownerFactionId === 'charter' || fleet.ownerFactionId === 'marshalate') {
    return fleet.ownerFactionId;
  }
  return null;
}

// Per-faction uniform scale that brings a fleet-icon template down (or up) to
// FLEET_ICON_TARGET_LENGTH along its longest axis. Computed from the template's
// measured bounding box so it's correct for both the battle-scale destroyer GLB
// (~203 units) and the 0.5-unit procedural cone fallback. Cached per faction —
// the template geometry is loaded once and never changes.
const fleetIconScaleCache = new Map<AssetFactionId, number>();
function fleetIconScale(factionKey: AssetFactionId, template: Group): number {
  const cached = fleetIconScaleCache.get(factionKey);
  if (cached !== undefined) return cached;
  const size = new Box3().setFromObject(template).getSize(new Vector3());
  const longest = Math.max(size.x, size.y, size.z, 1e-6);
  const scale = FLEET_ICON_TARGET_LENGTH / longest;
  fleetIconScaleCache.set(factionKey, scale);
  return scale;
}

/**
 * Build the flat (XZ) vertex list for a fleet's route-preview polyline:
 * `[currentIconPos, (toSystem if in transit), ...remaining route systems]`,
 * each lifted to `ROUTE_LINE_Y`. Returns a flat `[x,y,z, x,y,z, …]` array for
 * a `Float32BufferAttribute`. The first vertex reuses the icon node's
 * already-interpolated XZ so the line tracks the moving fleet exactly.
 * A missing system position is skipped (defensive against scenario gaps).
 */
function buildRoutePoints(
  node: Object3D,
  fleet: Fleet,
  systemPositions: ReadonlyMap<string, { readonly x: number; readonly z: number }>,
): number[] {
  const points: number[] = [node.position.x, ROUTE_LINE_Y, node.position.z];
  if (fleet.location.kind === 'transit') {
    const to = systemPositions.get(fleet.location.toSystemId);
    if (to !== undefined) points.push(to.x, ROUTE_LINE_Y, to.z);
  }
  const route = fleet.route;
  if (route !== undefined) {
    for (const systemId of route) {
      const pos = systemPositions.get(systemId);
      if (pos !== undefined) points.push(pos.x, ROUTE_LINE_Y, pos.z);
    }
  }
  return points;
}

function placeFleetIcon(
  instance: Group,
  fleet: Fleet,
  systemPositions: ReadonlyMap<string, { readonly x: number; readonly z: number }>,
  dockedClusters: ReadonlyMap<string, readonly FleetId[]>,
): void {
  if (fleet.location.kind === 'docked') {
    const pos = systemPositions.get(fleet.location.systemId);
    if (pos !== undefined) {
      const offset = dockedClusterOffset(fleet.id, fleet.location.systemId, dockedClusters);
      instance.position.set(pos.x + offset.dx, FLEET_ICON_Y, pos.z + offset.dz);
      // Docked fleets get a stable yaw derived from the fleet id so
      // multiple fleets docked at the same system fan out rather than
      // stack pointing in identical directions. Pure function of
      // `fleet.id`, no PRNG or Map-iteration order — see `dockedFleetYaw`.
      instance.rotation.set(0, dockedFleetYaw(fleet.id), 0);
    }
    return;
  }
  // Transit: linearly interpolate between source and target system on the
  // XZ plane using `transitProgress / duration` as the t parameter. The
  // duration is the same deterministic per-route function the sim reducer
  // uses (`transitDurationTicks`), so the visible position is consistent
  // with the tick at which the fleet will arrive. If either endpoint is
  // missing (scenario-factory bug), fall back to the source so a transit
  // fleet stays at least visible.
  const fromPos = systemPositions.get(fleet.location.fromSystemId);
  const toPos = systemPositions.get(fleet.location.toSystemId);
  if (fromPos === undefined) return;
  if (toPos === undefined) {
    instance.position.set(fromPos.x, FLEET_ICON_Y, fromPos.z);
    return;
  }
  const duration = transitDurationTicks({ x: fromPos.x, y: fromPos.z }, { x: toPos.x, y: toPos.z });
  // `duration` is finite when both endpoints exist (handled above); the
  // clamp on `t` covers the boundary tick where progress equals duration
  // and the sim has not yet replaced the fleet's location.
  const t = duration === 0 ? 1 : Math.min(1, fleet.location.transitProgress / duration);
  const dx = toPos.x - fromPos.x;
  const dz = toPos.z - fromPos.z;
  const x = fromPos.x + dx * t;
  const z = fromPos.z + dz * t;
  instance.position.set(x, FLEET_ICON_Y, z);
  // Orient along the travel direction. The cone tip points -Z by default
  // (fleetIcon.ts); under Three's right-handed Y-rotation matrix, the
  // local vector (0,0,-1) maps to (-sin θ, 0, -cos θ). Setting that equal
  // to the normalised travel vector (dx, _, dz) gives θ = atan2(-dx, -dz)
  // — i.e. the cone tip leads along the from→to direction. Derived from
  // the endpoint delta (not current vs target) so the boundary tick where
  // t==1 and current==toPos still yields a well-defined heading rather
  // than the degenerate "look at self" case `Object3D.lookAt` would fall
  // back to.
  instance.rotation.set(0, Math.atan2(-dx, -dz), 0);
}

// Group docked fleets by their system id. Each cluster's fleet-id list is
// sorted lexicographically so the within-cluster index of any fleet is
// deterministic and stable across re-renders (no Map-iteration-order
// dependency). Transit fleets are excluded — their position already comes
// from the source/target interpolation, not the cluster.
function computeDockedClusters(fleets: readonly Fleet[]): ReadonlyMap<string, readonly FleetId[]> {
  const clusters = new Map<string, FleetId[]>();
  for (const fleet of fleets) {
    if (fleet.location.kind !== 'docked') continue;
    const systemId = fleet.location.systemId;
    let list = clusters.get(systemId);
    if (list === undefined) {
      list = [];
      clusters.set(systemId, list);
    }
    list.push(fleet.id);
  }
  for (const list of clusters.values()) list.sort();
  return clusters;
}

// Cluster layout constants. The authored galaxy map packs ~40 systems with a
// minimum neighbour spacing of ~30 units, so the cluster ring must stay well
// inside ~half that spacing to avoid clipping into a neighbouring system
// (shrunk from the old 100-unit-grid values). Base radius still clears the
// planet sphere (radius 6) plus the fleet icon footprint (~4-unit half-length
// at scale 16). For N ≥ 3 the radius grows so the per-icon arc length stays
// above `CLUSTER_MIN_SEPARATION`, then clamps to `CLUSTER_MAX_RADIUS`.
const CLUSTER_BASE_RADIUS = 11;
const CLUSTER_MAX_RADIUS = 22;
const CLUSTER_MIN_SEPARATION = 8;

// Per-fleet position offset within its docked cluster. Returns (0, 0)
// when the fleet is alone at its system, so single-fleet systems render
// at the exact planet centre (preserves the existing render contract).
// N=2 places the pair on opposite sides of a horizontal axis; N≥3 spaces
// them evenly on a ring whose radius scales with N up to the clamp.
function dockedClusterOffset(
  fleetId: FleetId,
  systemId: string,
  clusters: ReadonlyMap<string, readonly FleetId[]>,
): { readonly dx: number; readonly dz: number } {
  const list = clusters.get(systemId);
  if (list === undefined || list.length < 2) return { dx: 0, dz: 0 };
  const index = list.indexOf(fleetId);
  if (index < 0) return { dx: 0, dz: 0 };
  const n = list.length;
  if (n === 2) {
    const dx = (index === 0 ? -1 : 1) * CLUSTER_BASE_RADIUS;
    return { dx, dz: 0 };
  }
  // Solve for the ring radius that keeps the chord between adjacent
  // icons at or above CLUSTER_MIN_SEPARATION: chord = 2 R sin(π/N).
  const requiredRadius = CLUSTER_MIN_SEPARATION / (2 * Math.sin(Math.PI / n));
  const radius = Math.min(CLUSTER_MAX_RADIUS, Math.max(CLUSTER_BASE_RADIUS, requiredRadius));
  const angle = (index / n) * Math.PI * 2;
  return { dx: Math.cos(angle) * radius, dz: Math.sin(angle) * radius };
}

// FNV-1a 32-bit hash of a fleet id, mapped to a yaw in [0, 2π). Pure
// function of `fleetId` — same id always hashes to the same yaw, so
// docked-fleet rotation stays stable across re-renders and platforms
// without Math.random or Map-iteration order. Used only for docked
// orientation; transit orientation comes from the travel vector.
function dockedFleetYaw(fleetId: string): number {
  let hash = 2166136261;
  for (let i = 0; i < fleetId.length; i++) {
    hash ^= fleetId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) / 0x100000000) * Math.PI * 2;
}
