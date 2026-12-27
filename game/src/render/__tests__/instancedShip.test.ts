// render/instancedShip.ts: per-(shipClass × faction) instancer pools, manual
// per-instance frustum culling, instance-buffer disposal on teardown.
//
// What this suite pins:
//   1. Variants spawn lazily, one per (shipClass × faction) seen in the world.
//   2. The frustum cull is per-instance: off-screen entities decrement the
//      mesh.count and don't get a matrix written.
//   3. mesh.frustumCulled is false on every InstancedMesh (the manual cull
//      replaces Three's per-mesh cull, which would treat the whole instancer
//      as one bounding sphere).
//   4. Heading rotates the instance — verified by reading back the instance
//      matrix and checking the rotation column.
//   5. Capacity grows past the initial allocation without dropping ships.
//   6. dispose() removes every InstancedMesh from the scene graph and
//      disposes its instanceMatrix (leak guard); does NOT dispose the source
//      geometry / material (those belong to the loader cache).

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  BoxGeometry,
  Group,
  type InstancedMesh,
  Matrix4,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Vector3,
} from 'three';

import { clearAssetRegistry, registerAsset } from '@assets/registry';
import { createBattleWorld, type BattleWorld } from '@battle/world';

import { createInstancedShipRenderer } from '../instancedShip';
import { disposeAll as loaderDisposeAll } from '../loader';

// Track dispose events on every geometry / material we register so the leak
// test can assert what was (and wasn't) freed.
type DisposalLog = { event: string; key: string }[];

function registerFakeShip(
  shipClass: 'frigate' | 'cruiser' | 'destroyer',
  faction: string,
  log: DisposalLog,
): void {
  registerAsset(`ship:${shipClass}:${faction}`, () => {
    const g = new Group();
    const hullGeo = new BoxGeometry(1, 1, 1);
    const hullMat = new MeshStandardMaterial();
    const engineGeo = new BoxGeometry(0.4, 0.4, 0.4);
    const engineMat = new MeshStandardMaterial();
    const hullKey = `${shipClass}:${faction}:hull`;
    const engineKey = `${shipClass}:${faction}:engine`;
    hullGeo.addEventListener('dispose', () => log.push({ event: 'geo', key: hullKey }));
    hullMat.addEventListener('dispose', () => log.push({ event: 'mat', key: hullKey }));
    engineGeo.addEventListener('dispose', () => log.push({ event: 'geo', key: engineKey }));
    engineMat.addEventListener('dispose', () => log.push({ event: 'mat', key: engineKey }));
    const hull = new Mesh(hullGeo, hullMat);
    hull.name = 'hull';
    const engine = new Mesh(engineGeo, engineMat);
    engine.name = 'engine';
    g.add(hull);
    g.add(engine);
    return g;
  });
}

function camera(): PerspectiveCamera {
  // Default position (0,0,0); -Z is forward. With near=0.1 far=1000 the
  // forward half of world space (negative Z) is in frustum; positive Z is
  // behind the camera and culled.
  const c = new PerspectiveCamera(60, 16 / 9, 0.1, 1000);
  c.position.set(0, 0, 0);
  c.lookAt(0, 0, -1);
  c.updateMatrixWorld(true);
  return c;
}

function addShip(
  world: BattleWorld,
  shipClass: 'frigate' | 'cruiser' | 'destroyer',
  faction: string,
  pos: { x: number; y: number; z: number },
  heading?: { x: number; y: number; z: number },
): void {
  world.add({
    position: { x: pos.x, y: pos.y, z: pos.z },
    renderable: { meshTemplateId: shipClass },
    faction: { id: faction },
    ...(heading ? { heading: { x: heading.x, y: heading.y, z: heading.z } } : {}),
  });
}

let log: DisposalLog;

beforeEach(() => {
  log = [];
});

afterEach(() => {
  loaderDisposeAll();
  clearAssetRegistry();
});

describe('createInstancedShipRenderer — variant lifecycle', () => {
  test('spawns one variant per unique (shipClass × faction) seen in the world', () => {
    registerFakeShip('frigate', 'charter', log);
    registerFakeShip('cruiser', 'charter', log);
    registerFakeShip('frigate', 'marshalate', log);

    const world = createBattleWorld();
    addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: -10 });
    addShip(world, 'cruiser', 'charter', { x: 5, y: 0, z: -10 });
    addShip(world, 'frigate', 'marshalate', { x: -5, y: 0, z: -10 });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());

    expect(renderer.variantCount()).toBe(3);
    // 3 variants × 2 sub-meshes (hull + engine) per variant = 6 InstancedMeshes
    expect(renderer.root.children.length).toBe(6);
    renderer.dispose();
  });

  test('every InstancedMesh has frustumCulled=false (manual cull replaces it)', () => {
    registerFakeShip('frigate', 'charter', log);
    const world = createBattleWorld();
    addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: -10 });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());

    for (const child of renderer.root.children) {
      expect((child as { frustumCulled: boolean }).frustumCulled).toBe(false);
    }
    renderer.dispose();
  });

  test('reuses variants across update() calls — second update does not allocate new pools', () => {
    registerFakeShip('frigate', 'charter', log);
    const world = createBattleWorld();
    addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: -10 });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());
    const childrenAfterFirst = renderer.root.children.length;
    renderer.update(camera());
    expect(renderer.root.children.length).toBe(childrenAfterFirst);
    renderer.dispose();
  });

  test("variants without entities this frame have mesh.count = 0 (don't render stale survivors)", () => {
    registerFakeShip('frigate', 'charter', log);

    const world = createBattleWorld();
    const ship = world.add({
      position: { x: 0, y: 0, z: -10 },
      renderable: { meshTemplateId: 'frigate' },
      faction: { id: 'charter' },
    });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());
    for (const child of renderer.root.children) {
      expect((child as { count: number }).count).toBe(1);
    }

    world.remove(ship);
    renderer.update(camera());
    for (const child of renderer.root.children) {
      expect((child as { count: number }).count).toBe(0);
    }
    renderer.dispose();
  });
});

describe('createInstancedShipRenderer — manual frustum culling', () => {
  test('skips entities outside the camera frustum (count reflects only visible ships)', () => {
    registerFakeShip('frigate', 'charter', log);

    const world = createBattleWorld();
    // Three in front of the camera (visible)
    addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: -10 });
    addShip(world, 'frigate', 'charter', { x: 2, y: 0, z: -15 });
    addShip(world, 'frigate', 'charter', { x: -2, y: 0, z: -20 });
    // Two behind the camera (culled)
    addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: 50 });
    addShip(world, 'frigate', 'charter', { x: 5, y: 0, z: 100 });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());

    for (const child of renderer.root.children) {
      expect((child as { count: number }).count).toBe(3);
    }
    renderer.dispose();
  });

  test('all ships visible → count equals world entity count', () => {
    registerFakeShip('cruiser', 'marshalate', log);

    const world = createBattleWorld();
    for (let i = 0; i < 5; i++) {
      addShip(world, 'cruiser', 'marshalate', { x: i * 2 - 4, y: 0, z: -10 });
    }

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());

    for (const child of renderer.root.children) {
      expect((child as { count: number }).count).toBe(5);
    }
    renderer.dispose();
  });

  test('all ships culled → count is 0 (no stale matrices written)', () => {
    registerFakeShip('frigate', 'charter', log);

    const world = createBattleWorld();
    for (let i = 0; i < 4; i++) {
      addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: 50 + i * 10 });
    }

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());

    for (const child of renderer.root.children) {
      expect((child as { count: number }).count).toBe(0);
    }
    renderer.dispose();
  });
});

describe('createInstancedShipRenderer — instance matrix writes', () => {
  test('instance matrix translation matches entity position', () => {
    registerFakeShip('frigate', 'charter', log);
    const world = createBattleWorld();
    addShip(world, 'frigate', 'charter', { x: 3, y: -1, z: -10 });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());

    const m = new Matrix4();
    const inst = renderer.root.children[0] as InstancedMesh;
    inst.getMatrixAt(0, m);

    const translation = new Vector3().setFromMatrixPosition(m);
    expect(translation.x).toBeCloseTo(3, 5);
    expect(translation.y).toBeCloseTo(-1, 5);
    expect(translation.z).toBeCloseTo(-10, 5);
    renderer.dispose();
  });

  test('heading orients the instance: ship at origin facing -X has its local -Z mapped to (-1, 0, 0)', () => {
    registerFakeShip('frigate', 'charter', log);

    const world = createBattleWorld();
    // Heading along -X. Object3D.lookAt aligns local -Z to the target — so
    // applying the matrix to the local forward vector (0, 0, -1) should
    // yield (-1, 0, 0) in world space. Use a position in front of the camera
    // so the entity isn't culled.
    addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: -10 }, { x: -1, y: 0, z: 0 });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());

    const m = new Matrix4();
    const inst = renderer.root.children[0] as InstancedMesh;
    inst.getMatrixAt(0, m);

    // Decompose: extract rotation by removing translation.
    const localForward = new Vector3(0, 0, -1);
    const worldForward = localForward.clone().transformDirection(m);
    expect(worldForward.x).toBeCloseTo(-1, 5);
    expect(worldForward.y).toBeCloseTo(0, 5);
    expect(worldForward.z).toBeCloseTo(0, 5);
    renderer.dispose();
  });

  test('faction asset id resolver maps battle FactionId to asset faction', () => {
    registerFakeShip('frigate', 'charter', log);

    const world = createBattleWorld();
    addShip(world, 'frigate', 'charter-in-battle', { x: 0, y: 0, z: -10 });

    const renderer = createInstancedShipRenderer(world, {
      resolveFactionAssetId: (id) => (id === 'charter-in-battle' ? 'charter' : id),
    });
    renderer.update(camera());

    expect(renderer.variantCount()).toBe(1);
    for (const child of renderer.root.children) {
      expect((child as { count: number }).count).toBe(1);
    }
    renderer.dispose();
  });
});

describe('createInstancedShipRenderer — capacity growth', () => {
  test('grows past initialCapacity without dropping ships', () => {
    registerFakeShip('frigate', 'charter', log);

    const world = createBattleWorld();
    for (let i = 0; i < 10; i++) {
      // Spread across X so the cull radius doesn't merge them; all in front.
      addShip(world, 'frigate', 'charter', { x: (i - 5) * 0.5, y: 0, z: -10 });
    }

    const renderer = createInstancedShipRenderer(world, { initialCapacity: 4 });
    renderer.update(camera());

    for (const child of renderer.root.children) {
      expect((child as { count: number }).count).toBe(10);
    }
    renderer.dispose();
  });
});

describe('createInstancedShipRenderer — dispose / leak guard', () => {
  test('dispose() removes every InstancedMesh from the scene graph', () => {
    registerFakeShip('frigate', 'charter', log);
    registerFakeShip('cruiser', 'marshalate', log);

    const world = createBattleWorld();
    addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: -10 });
    addShip(world, 'cruiser', 'marshalate', { x: 2, y: 0, z: -10 });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());
    expect(renderer.root.children.length).toBeGreaterThan(0);

    renderer.dispose();
    expect(renderer.root.children.length).toBe(0);
  });

  test('dispose() fires the InstancedMesh dispose event (WebGLRenderer hook frees the GPU instance buffer)', () => {
    // three.js 0.184 dispatches 'dispose' on the InstancedMesh itself in
    // InstancedMesh.dispose(); the WebGLAttributes layer listens for that
    // event to release the underlying instance buffer. Earlier three.js
    // dispatched on `instanceMatrix` directly — this test pins the seam at
    // the version we're shipping with.
    registerFakeShip('frigate', 'charter', log);

    const world = createBattleWorld();
    addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: -10 });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());

    let meshDisposes = 0;
    for (const child of renderer.root.children) {
      (child as { addEventListener: (e: string, cb: () => void) => void }).addEventListener(
        'dispose',
        () => {
          meshDisposes++;
        },
      );
    }
    const expectedMeshes = renderer.root.children.length;
    renderer.dispose();
    expect(meshDisposes).toBe(expectedMeshes);
  });

  test('dispose() does NOT dispose source geometry/material (loader owns those)', () => {
    registerFakeShip('frigate', 'charter', log);

    const world = createBattleWorld();
    addShip(world, 'frigate', 'charter', { x: 0, y: 0, z: -10 });

    const renderer = createInstancedShipRenderer(world);
    renderer.update(camera());

    // Snapshot the log right before disposal — anything added by dispose()
    // would be a leak (instancer reaching into shared loader resources).
    log.length = 0;
    renderer.dispose();
    expect(log).toEqual([]);

    // Sanity: the loader's disposeAll is what frees the source resources.
    loaderDisposeAll();
    const seen = log.map((e) => `${e.event}:${e.key}`).sort();
    expect(seen).toEqual([
      'geo:frigate:charter:engine',
      'geo:frigate:charter:hull',
      'mat:frigate:charter:engine',
      'mat:frigate:charter:hull',
    ]);
  });

  test('capacity grow disposes the obsolete InstancedMesh and replaces it', () => {
    registerFakeShip('frigate', 'charter', log);

    const world = createBattleWorld();
    for (let i = 0; i < 3; i++) {
      addShip(world, 'frigate', 'charter', { x: (i - 1) * 0.5, y: 0, z: -10 });
    }

    const renderer = createInstancedShipRenderer(world, { initialCapacity: 2 });

    // Hook the original InstancedMesh objects — growth should dispose them
    // (which frees their instance buffer at WebGLRenderer level) as it swaps
    // in larger ones.
    const originals = renderer.root.children.slice();
    let originalDisposes = 0;
    for (const child of originals) {
      (child as { addEventListener: (e: string, cb: () => void) => void }).addEventListener(
        'dispose',
        () => {
          originalDisposes++;
        },
      );
    }

    renderer.update(camera());

    expect(originalDisposes).toBe(originals.length);
    for (const child of renderer.root.children) {
      expect((child as { count: number }).count).toBe(3);
    }
    renderer.dispose();
  });
});
