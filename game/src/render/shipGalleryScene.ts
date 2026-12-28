// Dev-only GLB ship-model gallery. Renders the 6 authored ship models
// (frigate/cruiser/destroyer × charter/marshalate) plus the 2 galaxy fleet-icon
// models on a labeled grid so a human can verify orientation, relative scale,
// materials/textures, and that the flatten/bake (src/assets/models/normalize.ts)
// produced no offset artifacts. This is the tuning surface for the two scale
// knobs (SHIP_RENDER_SCALE, FLEET_ICON_TARGET_LENGTH).
//
// Mounted via `?scene=shipgallery` from main.ts, AFTER preloadShipModels()
// resolves (the loader returns the GLB clone only once the model is in the
// store). Not part of the production build path.
//
// The models are authored at their own (unknown-to-us) scale, so the layout is
// bounding-box-aware: each model is spaced by its own footprint and the camera
// is framed to the overall bounds. A red +Z / green forward(-Z) gnomon is
// drawn at each slot so "which way does the nose point" is unambiguous.

import {
  AmbientLight,
  ArrowHelper,
  Box3,
  Color,
  DirectionalLight,
  type Group,
  PerspectiveCamera,
  Scene,
  Vector3,
  type WebGLRenderer,
} from 'three';
import { CSS2DObject, CSS2DRenderer } from 'three/examples/jsm/renderers/CSS2DRenderer.js';

import {
  fleetIconAssetId,
  shipAssetId,
  SHIP_FACTIONS,
  SHIP_TIERS,
  type FactionId,
} from '@assets/procedural';
import { loadGroupSync } from './loader';

export type ShipGalleryScene = {
  scene: Scene;
  camera: PerspectiveCamera;
  labelRenderer: CSS2DRenderer;
  resize(width: number, height: number): void;
  render(renderer: WebGLRenderer): void;
  dispose(): void;
};

function makeLabel(text: string): CSS2DObject {
  const div = document.createElement('div');
  div.textContent = text;
  div.style.color = '#ffffff';
  div.style.font = '11px ui-monospace, Menlo, Consolas, monospace';
  div.style.padding = '2px 6px';
  div.style.background = 'rgba(0, 0, 0, 0.55)';
  div.style.border = '1px solid rgba(255, 255, 255, 0.18)';
  div.style.borderRadius = '3px';
  div.style.whiteSpace = 'nowrap';
  div.style.pointerEvents = 'none';
  return new CSS2DObject(div);
}

type Slot = { assetId: string; label: string };

export function createShipGalleryScene(): ShipGalleryScene {
  const scene = new Scene();
  // Dark space-like backdrop. The ships are grey metal reflecting a neutral
  // studio environment, so a grey background camouflages them — a dark backdrop
  // (as in the battle scene) gives the silhouettes contrast.
  scene.background = new Color(0x07070f);

  const ambient = new AmbientLight(0xffffff, 0.5);
  const directional = new DirectionalLight(0xffffff, 1.0);
  directional.position.set(3, 6, 5);
  scene.add(ambient);
  scene.add(directional);

  const camera = new PerspectiveCamera(50, 1, 0.1, 100000);
  scene.add(camera);

  const owned: Group[] = [];
  const labels: CSS2DObject[] = [];
  const gnomons: ArrowHelper[] = [];

  // Three rows: charter ships, marshalate ships, fleet icons (the two destroyer
  // models reused as map icons).
  const rows: Slot[][] = [
    SHIP_TIERS.map((tier) => ({
      assetId: shipAssetId(tier, 'charter'),
      label: `charter ${tier}`,
    })),
    SHIP_TIERS.map((tier) => ({
      assetId: shipAssetId(tier, 'marshalate'),
      label: `marshalate ${tier}`,
    })),
    SHIP_FACTIONS.map((faction: FactionId) => ({
      assetId: fleetIconAssetId(faction),
      label: `fleetIcon:${faction}`,
    })),
  ];

  const sceneBounds = new Box3();
  // Gap between adjacent models, as a fraction of the running max footprint.
  // Computed once we know the largest model so spacing reads consistently.
  let maxFootprint = 1;
  const placed: { group: Group; box: Box3; slot: Slot }[][] = [];

  // First pass: instantiate + measure every model so we can size spacing/gnomons
  // relative to the largest authored model.
  for (const row of rows) {
    const placedRow: { group: Group; box: Box3; slot: Slot }[] = [];
    for (const slot of row) {
      const group = loadGroupSync(slot.assetId).clone(true);
      const box = new Box3().setFromObject(group);
      const size = box.getSize(new Vector3());
      maxFootprint = Math.max(maxFootprint, size.x, size.z);
      placedRow.push({ group, box, slot });
      owned.push(group);
    }
    placed.push(placedRow);
  }

  const gap = maxFootprint * 0.6;
  const rowGap = maxFootprint * 1.2;
  const gnomonLen = maxFootprint * 0.7;

  // Second pass: lay each row out along X (centered), rows stacked along Z.
  placed.forEach((placedRow, rowIndex) => {
    // Row width = sum of footprints + gaps; center it on X=0.
    const widths = placedRow.map((p) => p.box.getSize(new Vector3()).x);
    const totalWidth = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, placedRow.length - 1);
    const z = rowIndex * rowGap;
    let cursor = -totalWidth / 2;
    placedRow.forEach((p, i) => {
      const size = p.box.getSize(new Vector3());
      const center = p.box.getCenter(new Vector3());
      const x = cursor + widths[i] / 2;
      // Re-center the model in X/Z at its slot, sit it on the y=0 plane.
      p.group.position.set(x - center.x, -p.box.min.y, z - center.z);
      scene.add(p.group);
      cursor += widths[i] + gap;

      const labelObj = makeLabel(p.slot.label);
      labelObj.position.set(x, size.y + maxFootprint * 0.25, z);
      scene.add(labelObj);
      labels.push(labelObj);

      // Forward gnomon: ship-forward is -Z. Green arrow = nose direction.
      const fwd = new ArrowHelper(
        new Vector3(0, 0, -1),
        new Vector3(x, size.y * 0.5, z),
        gnomonLen,
        0x33ff66,
      );
      scene.add(fwd);
      gnomons.push(fwd);

      sceneBounds.expandByObject(p.group);
    });
  });

  // Frame the camera to the overall bounds, looking down the -Z forward axis
  // from above so the whole grid is visible and the nose gnomons read.
  const center = sceneBounds.getCenter(new Vector3());
  const size = sceneBounds.getSize(new Vector3());
  const span = Math.max(size.x, size.y, size.z, 1);
  // OrbitControls targets the origin. Center the gallery itself there so its
  // first update does not swing away from the fitted grid and crop the ships.
  for (const node of [...owned, ...labels, ...gnomons]) node.position.sub(center);
  camera.position.set(0, span * 0.65, span * 1.1);
  camera.lookAt(0, 0, 0);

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
        // Clones borrow loader geometry/materials; the loader owns disposal.
      }
      for (const l of labels) l.removeFromParent();
      for (const a of gnomons) {
        a.removeFromParent();
        a.dispose();
      }
      scene.remove(camera);
      scene.remove(ambient);
      scene.remove(directional);
      labelRenderer.domElement.remove();
    },
  };
}
