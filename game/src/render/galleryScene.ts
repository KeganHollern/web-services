// Dev-only asset gallery. Renders every procedural asset in a labeled grid so a human can visually
// verify that ships, planets, projectiles, fleet icons, lanes, and the starfield all
// render correctly under the same lighting and color management used by
// production scenes (sRGB output + ACES tonemap).
//
// Mounted via `?scene=gallery` from main.ts. Not part of the production
// build path: nothing in src/galaxy or src/battle should import this.
//
// Layout (XZ plane, +Y is up, camera looks down from +Y/+Z):
//   z = -11  Charter ships     [frigate, cruiser, destroyer]   + projectile parked in front of frigate
//   z =  -3  Marshalate ships  [frigate, cruiser, destroyer]   + projectile parked in front of frigate
//   z =   3  Planets          [charter, marshalate, unowned]
//   z =   9  Misc             [fleetIcon×2, lane]
// Projectile bolts are shown at actual size next to the frigate that fires
// them — they spawn from ships and travel into target hulls in battle, so
// the honest comparison is the in-context one. Fleet icons get a 2× display
// scale because they're map-layer objects sized for screen pixels, not for
// world-space comparison with ship hulls.

import {
  AmbientLight,
  Box3,
  DirectionalLight,
  type Group,
  PerspectiveCamera,
  Scene,
  Vector3,
  type WebGLRenderer,
} from 'three';
import { CSS2DObject, CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js';
import { disposeObject3D } from '@assets/dispose';
import {
  createCruiserShip,
  createDestroyerShip,
  createFleetIcon,
  createFrigateShip,
  createHyperlane,
  createPlanet,
  createProjectileBolt,
  createStarfield,
  PLANET_OWNERS,
  SHIP_FACTIONS,
  SHIP_TIERS,
  type FactionId,
  type ShipTier,
} from '@assets/procedural';

export type GalleryScene = {
  scene: Scene;
  camera: PerspectiveCamera;
  labelRenderer: CSS2DRenderer;
  resize(width: number, height: number): void;
  render(renderer: WebGLRenderer): void;
  dispose(): void;
};

const SHIP_FACTORIES: Record<ShipTier, (f: FactionId) => Group> = {
  frigate: createFrigateShip,
  cruiser: createCruiserShip,
  destroyer: createDestroyerShip,
};

// Labels are styled inline to keep the gallery a single self-contained file —
// no separate stylesheet to wire into index.html.
function makeLabel(text: string): CSS2DObject {
  const div = document.createElement('div');
  div.className = 'gallery-label';
  div.textContent = text;
  div.style.color = '#ffffff';
  div.style.font = '11px ui-monospace, Menlo, Consolas, monospace';
  div.style.padding = '2px 6px';
  div.style.background = 'rgba(0, 0, 0, 0.55)';
  div.style.border = '1px solid rgba(255, 255, 255, 0.18)';
  div.style.borderRadius = '3px';
  div.style.whiteSpace = 'nowrap';
  // pointer-events:none is critical — the CSS2D overlay sits on top of the
  // canvas and would otherwise eat OrbitControls drag events.
  div.style.pointerEvents = 'none';
  return new CSS2DObject(div);
}

// labelHeight is in WORLD units. The label is parented to `scene`, not to
// `obj`, so the asset's local scale (e.g. the 4× display scale on tiny
// projectiles) doesn't multiply the label offset and float it into orbit.
function place(
  scene: Scene,
  labelTracker: CSS2DObject[],
  obj: Group,
  label: string,
  x: number,
  y: number,
  z: number,
  labelHeight: number,
): void {
  obj.position.set(x, y, z);
  scene.add(obj);
  const labelObj = makeLabel(label);
  labelObj.position.set(x, y + labelHeight, z);
  scene.add(labelObj);
  labelTracker.push(labelObj);
}

export function createGalleryScene(): GalleryScene {
  const scene = new Scene();

  // Lighting parity with createDemoLighting (and what GalaxyScene/BattleScene
  // will use): one soft ambient + one warm directional. If this changes in
  // production, change it here too — the whole point of the gallery is that
  // assets render under the same conditions a player will see.
  const ambient = new AmbientLight(0xffffff, 0.4);
  const directional = new DirectionalLight(0xffffff, 1.0);
  directional.position.set(3, 6, 5);
  scene.add(ambient);
  scene.add(directional);

  const camera = new PerspectiveCamera(50, 1, 0.1, 1000);
  camera.position.set(0, 14, 22);
  camera.lookAt(0, 0, 0);
  // Camera must be in the scene graph for its children (the starfield
  // backdrop, below) to participate in rendering.
  scene.add(camera);

  // Starfield as a backdrop: parented to the camera and pushed back along
  // local -Z so it always sits behind everything regardless of orbit angle.
  // The starfield's plane sets renderOrder=-2 with depthWrite=true and the
  // points renderOrder=-1 with depthWrite=false, so gallery assets at the
  // origin always pass the depth test against it.
  const starfield = createStarfield();
  starfield.position.set(0, 0, -80);
  camera.add(starfield);

  // Track every Group we own so dispose() can free GPU resources without
  // walking the scene graph and accidentally disposing camera-held nodes.
  const owned: Group[] = [starfield];
  // Labels are parented to the scene (so asset scale doesn't multiply their
  // local Y offset) — track them separately so dispose() can drop them.
  const labels: CSS2DObject[] = [];

  // ---- Ship rows: tier across X, faction across Z ----
  // Row spacing (8 units) gives the destroyer (depth ~4.25 after the
  // presenceScale bump in ships.ts) ~3.7 units of clearance between rows.
  // The simple ships are as long as the models, far too long for this grid.
  const SHIP_LENGTH: Record<ShipTier, number> = { frigate: 2, cruiser: 3.2, destroyer: 5 };
  const SHIP_X = [-6, 0, 6] as const;
  const SHIP_Z: Record<FactionId, number> = { charter: -11, marshalate: -3 };
  for (const faction of SHIP_FACTIONS) {
    SHIP_TIERS.forEach((tier, i) => {
      const ship = SHIP_FACTORIES[tier](faction);
      const { z: length } = new Box3().setFromObject(ship).getSize(new Vector3());
      ship.scale.multiplyScalar(SHIP_LENGTH[tier] / length);
      place(scene, labels, ship, `${faction} ${tier}`, SHIP_X[i], 0, SHIP_Z[faction], 1.6);
      owned.push(ship);
    });
  }

  // ---- Planet row: charter / marshalate / unowned ----
  PLANET_OWNERS.forEach((owner, i) => {
    const planet = createPlanet(owner);
    const x = (i - 1) * 4;
    place(scene, labels, planet, `planet:${owner}`, x, 0, 3, 1.5);
    owned.push(planet);
  });

  // ---- Projectiles: parked in front of each faction's frigate at actual
  // size. Bolts spawn from ships and travel into target hulls in battle, so
  // showing them next to the firing ship at 1× is the honest comparison —
  // a reviewer sees the true bolt-to-hull ratio (roughly 1/8 frigate width)
  // and can orbit-zoom for detail. The frigate hull is depth=1.2 (front
  // face at frigate_z - 0.6) plus a 0.55-long nose cone (tip at frigate_z
  // - 0.875); push the bolt another ~0.7 forward of the nose tip so close-
  // orbit views read it as "freshly fired" rather than "stuck on the nose."
  SHIP_FACTIONS.forEach((faction) => {
    const proj = createProjectileBolt(faction);
    const frigateZ = SHIP_Z[faction];
    place(scene, labels, proj, `projectile:${faction}`, -6, 0, frigateZ - 1.6, 0.3);
    owned.push(proj);
  });

  // Fleet icon is a 0.5-long arrow; 2× lifts it to roughly ship scale so the
  // silhouette comparison reads.
  const ICON_DISPLAY_SCALE = 2;
  SHIP_FACTIONS.forEach((faction, i) => {
    const icon = createFleetIcon(faction);
    icon.scale.setScalar(ICON_DISPLAY_SCALE);
    place(scene, labels, icon, `fleetIcon:${faction}`, i * 4, 0, 9, 1.2);
    owned.push(icon);
  });

  // Concrete endpoints — `createHyperlane` is the primary entry point; the
  // registered factory only exists for symmetry with the other assets.
  const hyperlane = createHyperlane(new Vector3(-1.5, 0, 0), new Vector3(1.5, 0, 0));
  place(scene, labels, hyperlane, 'lane', 8, 0, 9, 1.2);
  owned.push(hyperlane);

  // ---- CSS2D label renderer ----
  const labelRenderer = new CSS2DRenderer();
  labelRenderer.domElement.style.position = 'absolute';
  labelRenderer.domElement.style.top = '0';
  labelRenderer.domElement.style.left = '0';
  labelRenderer.domElement.style.pointerEvents = 'none';

  return {
    scene,
    camera,
    labelRenderer,
    resize(width, height) {
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      labelRenderer.setSize(width, height);
    },
    render(renderer) {
      renderer.render(scene, camera);
      labelRenderer.render(scene, camera);
    },
    dispose() {
      for (const g of owned) {
        g.removeFromParent();
        disposeObject3D(g);
      }
      // CSS2DObjects don't own GPU resources — just detach them from the
      // scene graph so the labelRenderer stops drawing them and the GC can
      // reclaim the DOM nodes once labelRenderer.domElement is gone.
      for (const l of labels) l.removeFromParent();
      scene.remove(camera);
      scene.remove(ambient);
      scene.remove(directional);
      labelRenderer.domElement.remove();
    },
  };
}
