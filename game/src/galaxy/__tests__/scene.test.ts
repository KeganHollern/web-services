// @vitest-environment node
//
// `GalaxyScene` headless coverage. The scene is built from real
// procedural assets and the real seed factory (`seedArmistice`); the
// registerAllAssets / clearAssetRegistry + loader.disposeAll dance
// follows the same pattern the existing loader / instancedShip suites
// use.
//
// What this suite pins:
//   1. Construction with the seed galaxy state populates renderRoot with
//      the right counts of planets, lanes, fleet icons.
//   2. Planet meshes are positioned on the XZ plane at `(planet.x, 0,
//      planet.y)` — the Vec2-to-XZ mapping is the load-bearing convention
//      shared with the BattleScene's up-axis.
//   3. Docked fleet icons sit above their parent planet, at the planet's
//      x/z and the fleet-icon Y offset.
//   4. The galaxy camera is positioned high above the galaxy center,
//      angled toward it (the angled-perspective choice from
//      docs/galaxy-commands.md).
//   5. dispose() is idempotent and detaches the scene-graph subtree.
//   6. The starfield is parented to the camera so it tracks the view
//      direction (and the camera lives inside renderRoot so its children
//      participate in rendering).

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Group, Mesh, MeshBasicMaterial, Scene } from 'three';

import { clearAssetRegistry, registerAllAssets } from '@assets/index';
import { seedArmistice } from '@core/scenarios/armistice';
import type { FactionId, Fleet, GalaxyState, Hyperlane, Planet } from '@core/types';
import { disposeAll as loaderDisposeAll } from '@render/loader';

import { buildSystemAdjacency } from '../adjacency';
import { createGalaxyScene, createGalaxyCamera } from '../scene';
import { createGalaxyStore } from '../store';
import { computeVisibleSystems, isFleetVisible } from '../visibility';

// The scene fogs enemy fleets outside the local faction's sensor range, so the
// fleet-icon assertions count only the fleets that should actually render: own
// fleets plus enemy fleets within one lane of a local asset. Mirrors the
// production gate in `scene.ts` (own/charter/marshalate icon + visibility).
function renderedFleets(galaxy: GalaxyState, faction: FactionId): readonly Fleet[] {
  const visible = computeVisibleSystems(galaxy, faction, buildSystemAdjacency(galaxy.hyperlanes));
  return galaxy.fleets.filter(
    (f) =>
      (f.ownerFactionId === 'charter' || f.ownerFactionId === 'marshalate') &&
      isFleetVisible(f, faction, visible),
  );
}

// Dock a local-faction sensor fleet at `systemId` so that system (and its
// neighbours) stay in the local faction's sensor range regardless of who owns
// the planet. The owner-ring recolor tests flip a planet through enemy
// ownership; without a local presence anchoring visibility, fog would hide the
// ring the moment it turns enemy and the recolor couldn't be observed.
function withSensorFleet(galaxy: GalaxyState, systemId: string): GalaxyState {
  const sensor: Fleet = {
    id: 'fleet-test-sensor',
    ownerFactionId: LOCAL_FACTION,
    location: { kind: 'docked', systemId },
    ships: [{ id: 'sensor-s0', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 }],
  };
  return { ...galaxy, fleets: [...galaxy.fleets, sensor] };
}

// Ownership now lives on a per-planet ring (`owner-ring:<id>`), NOT on the
// biome sphere — a capture recolours the ring while the biome texture stays
// put. These helpers read the ring's colour / visibility so the recolor tests
// assert ownership without depending on the exact faction-colour constants.
function ownerRing(renderRoot: Group, planetId: string): Mesh {
  const node = renderRoot.getObjectByName(`owner-ring:${planetId}`);
  if (!(node instanceof Mesh)) {
    throw new Error(`no owner ring mesh for ${planetId}`);
  }
  return node;
}

function ringHex(ring: Mesh): number {
  return (ring.material as MeshBasicMaterial).color.getHex();
}

// First seed planet matching the requested ownerId. Used by the recolor
// tests to grab a "subject" planet to flip and a separate "reference"
// planet to read the target palette off of.
function pickPlanet(galaxy: GalaxyState, owner: string | null): Planet {
  const match = galaxy.planets.find((p) => p.ownerId === owner);
  if (match === undefined) {
    throw new Error(`seed has no planet with ownerId=${String(owner)}`);
  }
  return match;
}

beforeEach(() => {
  registerAllAssets();
});

afterEach(() => {
  loaderDisposeAll();
  clearAssetRegistry();
});

// Viewing faction for the headless scene tests. Charter owns roughly half the
// seed; its own systems/fleets are always visible, while distant marshalate forces
// fall into fog (exercised explicitly in the fog suite below).
const LOCAL_FACTION: FactionId = 'charter';

function buildScene(seed = 42) {
  const galaxy = seedArmistice(seed, 'charter', 'marshalate');
  const store = createGalaxyStore({ galaxy });
  const scene = createGalaxyScene({ store, aspect: 16 / 9, localFactionId: LOCAL_FACTION });
  return { galaxy, store, scene };
}

describe('galaxy/scene — construction', () => {
  test('runs in Node with no DOM globals', () => {
    expect(typeof globalThis.window).toBe('undefined');
    expect(typeof globalThis.document).toBe('undefined');
  });

  test('renderRoot is a named Group ready to add to a parent Scene', () => {
    const { scene } = buildScene();
    expect(scene.renderRoot).toBeInstanceOf(Group);
    expect(scene.renderRoot.name).toBe('GalaxyRenderRoot');
    const parent = new Scene();
    parent.add(scene.renderRoot);
    expect(scene.renderRoot.parent).toBe(parent);
    scene.dispose();
  });

  test('builds one planet mesh per Planet with id-tagged name', () => {
    const { galaxy, scene } = buildScene();
    const planetNodes = scene.renderRoot.children.filter((c) => c.name.startsWith('planet:'));
    expect(planetNodes.length).toBe(galaxy.planets.length);
    const expectedNames = new Set(galaxy.planets.map((p) => `planet:${p.id}`));
    for (const node of planetNodes) {
      expect(expectedNames.has(node.name)).toBe(true);
    }
    scene.dispose();
  });

  test('builds one lane mesh per Hyperlane with id-tagged name', () => {
    const { galaxy, scene } = buildScene();
    const laneNodes = scene.renderRoot.children.filter((c) => c.name.startsWith('hyperlane:'));
    expect(laneNodes.length).toBe(galaxy.hyperlanes.length);
    scene.dispose();
  });

  test('builds one fleet icon per visible Fleet with id-tagged name', () => {
    const { galaxy, scene } = buildScene();
    const fleetNodes = scene.renderRoot.children.filter((c) => c.name.startsWith('fleet:'));
    const expected = renderedFleets(galaxy, LOCAL_FACTION);
    // Fog hides enemy fleets out of sensor range, so the rendered count matches
    // the visible set — strictly fewer than (or equal to) the full fleet list.
    expect(fleetNodes.length).toBe(expected.length);
    expect(fleetNodes.length).toBeLessThanOrEqual(galaxy.fleets.length);
    const expectedNames = new Set(expected.map((f) => `fleet:${f.id}`));
    for (const node of fleetNodes) {
      expect(expectedNames.has(node.name)).toBe(true);
    }
    scene.dispose();
  });
});

describe('galaxy/scene — placement', () => {
  test('planet meshes sit on the XZ plane at (planet.x, 0, planet.y)', () => {
    const { galaxy, scene } = buildScene();
    for (const planet of galaxy.planets) {
      const node = scene.renderRoot.getObjectByName(`planet:${planet.id}`);
      expect(node).toBeDefined();
      expect(node!.position.x).toBe(planet.position.x);
      expect(node!.position.y).toBe(0);
      expect(node!.position.z).toBe(planet.position.y);
    }
    scene.dispose();
  });

  test('docked fleet icons sit above their parent planet', () => {
    const { galaxy, scene } = buildScene();
    const planetBySystem = new Map(galaxy.planets.map((p) => [p.systemId, p]));
    // Only fleets the local faction can see get an icon (fog gates the rest).
    for (const fleet of renderedFleets(galaxy, LOCAL_FACTION)) {
      // Seed factory only ships docked starting fleets — assert that
      // assumption explicitly so a future change to the factory is
      // noticed by this test rather than silently changing the rendered
      // layout.
      expect(fleet.location.kind).toBe('docked');
      if (fleet.location.kind !== 'docked') continue;
      const parent = planetBySystem.get(fleet.location.systemId);
      expect(parent).toBeDefined();
      const node = scene.renderRoot.getObjectByName(`fleet:${fleet.id}`);
      expect(node).toBeDefined();
      expect(node!.position.x).toBe(parent!.position.x);
      expect(node!.position.z).toBe(parent!.position.y);
      // Fleet icon Y must clear the planet sphere, not just the planet
      // plane — at PLANET_DISPLAY_SCALE = 6 (unit-sphere asset × 6) the
      // planet has world-space radius 6, so an icon at Y ∈ (0, 6] is
      // hidden inside the parent planet from any camera angle. The
      // earlier "Y > 0" check passed under a one-planet headless test
      // but masked an occlusion bug visible the moment two docked
      // fleets rendered against the real armistice seed.
      expect(node!.position.y).toBeGreaterThan(6);
    }
    scene.dispose();
  });
});

describe('galaxy/scene — camera', () => {
  test('createGalaxyCamera produces an angled top-down PerspectiveCamera', () => {
    const camera = createGalaxyCamera(16 / 9);
    expect(camera.aspect).toBeCloseTo(16 / 9);
    // Camera is well above the XZ plane (the planet plane is y=0).
    expect(camera.position.y).toBeGreaterThan(100);
    // Look direction (camera -Z basis after lookAt) has a substantial
    // -Y component — i.e. the camera tilts down toward the galaxy
    // center. A pure top-down ortho would have look-y = -1; an angled
    // perspective sits between -1 and 0; rule out "looks horizontal".
    const forward = camera.getWorldDirection(camera.position.clone());
    expect(forward.y).toBeLessThan(-0.3);
  });

  test('GalaxyScene exposes its camera and embeds it in renderRoot', () => {
    const { scene } = buildScene();
    expect(scene.camera).toBeDefined();
    expect(scene.camera.parent).toBe(scene.renderRoot);
    scene.dispose();
  });

  test('galaxy backdrop is parented to the camera (tracks view direction)', () => {
    const { scene } = buildScene();
    // Added via `camera.add(background.root)`; the backdrop is the sole
    // non-light child of the galaxy camera (lights go to renderRoot).
    const cameraChildren = scene.camera.children;
    expect(cameraChildren.length).toBe(1);
    // Local position is along the camera's -Z so renderOrder=-1000 +
    // depthWrite:false keep it as the backdrop behind every entity.
    expect(cameraChildren[0]!.position.z).toBeLessThan(0);
    scene.dispose();
  });

  test('resize updates camera aspect and projection matrix', () => {
    const { scene } = buildScene();
    const before = scene.camera.projectionMatrix.elements.slice();
    scene.resize(4 / 3);
    expect(scene.camera.aspect).toBeCloseTo(4 / 3);
    const after = scene.camera.projectionMatrix.elements;
    // At least one element of the projection matrix differs after a
    // real aspect-ratio change.
    let differs = false;
    for (let i = 0; i < before.length; i++) {
      if (before[i] !== after[i]) {
        differs = true;
        break;
      }
    }
    expect(differs).toBe(true);
    scene.dispose();
  });
});

describe('galaxy/scene — defensive paths', () => {
  test('transit fleet renders at the source planet position', () => {
    const baseGalaxy = seedArmistice(11, 'charter', 'marshalate');
    const charterFleet = baseGalaxy.fleets.find((f) => f.ownerFactionId === 'charter')!;
    expect(charterFleet.location.kind).toBe('docked');
    if (charterFleet.location.kind !== 'docked') return;
    const sourceSystemId = charterFleet.location.systemId;
    // Pick any other system as the destination.
    const destPlanet = baseGalaxy.planets.find((p) => p.systemId !== sourceSystemId)!;
    const sourcePlanet = baseGalaxy.planets.find((p) => p.systemId === sourceSystemId)!;
    const transitFleet: Fleet = {
      ...charterFleet,
      location: {
        kind: 'transit',
        fromSystemId: sourceSystemId,
        toSystemId: destPlanet.systemId,
        transitProgress: 0,
      },
    };
    const galaxy: GalaxyState = {
      ...baseGalaxy,
      fleets: baseGalaxy.fleets.map((f) => (f.id === charterFleet.id ? transitFleet : f)),
    };
    const store = createGalaxyStore({ galaxy });
    const scene = createGalaxyScene({ store, aspect: 1, localFactionId: LOCAL_FACTION });
    const node = scene.renderRoot.getObjectByName(`fleet:${charterFleet.id}`);
    expect(node).toBeDefined();
    expect(node!.position.x).toBe(sourcePlanet.position.x);
    expect(node!.position.z).toBe(sourcePlanet.position.y);
    scene.dispose();
  });

  test('lane referencing a non-existent system is skipped (no throw)', () => {
    const baseGalaxy = seedArmistice(13, 'charter', 'marshalate');
    const ghostLane: Hyperlane = {
      id: 'lane-99-99',
      endpointASystemId: 'system-does-not-exist',
      endpointBSystemId: baseGalaxy.planets[0]!.systemId,
    };
    const galaxy: GalaxyState = {
      ...baseGalaxy,
      hyperlanes: [...baseGalaxy.hyperlanes, ghostLane],
    };
    const store = createGalaxyStore({ galaxy });
    const scene = createGalaxyScene({ store, aspect: 1, localFactionId: LOCAL_FACTION });
    // The ghost lane is silently dropped; only the real lanes get
    // hyperlane:* nodes.
    const laneNodes = scene.renderRoot.children.filter((c) => c.name.startsWith('hyperlane:'));
    expect(laneNodes.length).toBe(baseGalaxy.hyperlanes.length);
    scene.dispose();
  });

  test('planet with v2 / unknown faction owner builds a biome sphere with no ring', () => {
    const baseGalaxy = seedArmistice(17, 'charter', 'marshalate');
    // Synthesize a planet whose ownerId is neither charter/marshalate/null and
    // whose systemId is absent from the authored map. The biome lookup falls
    // back to a default biome (no crash) and an unrecognised faction hides
    // the ownership ring — a new side would register its own colours.
    const v2Planet: Planet = {
      ...baseGalaxy.planets[0]!,
      id: 'planet-v2-test',
      systemId: 'system-v2-test',
      ownerId: 'unknown',
    };
    const galaxy: GalaxyState = {
      ...baseGalaxy,
      planets: [...baseGalaxy.planets, v2Planet],
    };
    const store = createGalaxyStore({ galaxy });
    const scene = createGalaxyScene({ store, aspect: 1, localFactionId: LOCAL_FACTION });
    const node = scene.renderRoot.getObjectByName('planet:planet-v2-test');
    expect(node).toBeDefined();
    // Unknown faction → ring is built but hidden (neutral border == none).
    const ring = ownerRing(scene.renderRoot, 'planet-v2-test');
    expect(ring.visible).toBe(false);
    scene.dispose();
  });

  test('fleet owned by a v2 / unknown faction is skipped (no fleet:* node)', () => {
    const baseGalaxy = seedArmistice(19, 'charter', 'marshalate');
    const homePlanet = baseGalaxy.planets.find((p) => p.ownerId === 'charter')!;
    const v2Fleet: Fleet = {
      id: 'fleet-unknown-test',
      ownerFactionId: 'unknown',
      location: { kind: 'docked', systemId: homePlanet.systemId },
      ships: [{ id: 's1', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 }],
    };
    const galaxy: GalaxyState = {
      ...baseGalaxy,
      fleets: [...baseGalaxy.fleets, v2Fleet],
    };
    const store = createGalaxyStore({ galaxy });
    const scene = createGalaxyScene({ store, aspect: 1, localFactionId: LOCAL_FACTION });
    const node = scene.renderRoot.getObjectByName('fleet:fleet-unknown-test');
    expect(node).toBeUndefined();
    scene.dispose();
  });
});

describe('galaxy/scene — fleet selection halos', () => {
  // First visible local fleet in the seed — the subject of the halo tests.
  function firstVisibleFleet(galaxy: GalaxyState): Fleet {
    const visible = renderedFleets(galaxy, LOCAL_FACTION);
    const fleet = visible[0];
    if (fleet === undefined) throw new Error('seed has no visible local fleet');
    return fleet;
  }

  test('selecting a fleet draws a halo at its icon position', () => {
    const { galaxy, scene } = buildScene();
    const fleet = firstVisibleFleet(galaxy);
    scene.setSelectedFleets([fleet.id]);
    scene.renderUpdate();
    const marker = scene.renderRoot.getObjectByName(`fleet-selection:${fleet.id}`);
    const icon = scene.renderRoot.getObjectByName(`fleet:${fleet.id}`);
    expect(marker).toBeDefined();
    expect(icon).toBeDefined();
    // Halo tracks the icon exactly (docked-cluster offset + FLEET_ICON_Y).
    expect(marker!.position.x).toBe(icon!.position.x);
    expect(marker!.position.y).toBe(icon!.position.y);
    expect(marker!.position.z).toBe(icon!.position.z);
    scene.dispose();
  });

  test('deselecting removes the halo', () => {
    const { galaxy, scene } = buildScene();
    const fleet = firstVisibleFleet(galaxy);
    scene.setSelectedFleets([fleet.id]);
    scene.renderUpdate();
    expect(scene.renderRoot.getObjectByName(`fleet-selection:${fleet.id}`)).toBeDefined();
    scene.setSelectedFleets([]);
    scene.renderUpdate();
    expect(scene.renderRoot.getObjectByName(`fleet-selection:${fleet.id}`)).toBeUndefined();
    scene.dispose();
  });

  test('a selected fleet with no live icon (fogged / nonexistent) gets no halo', () => {
    const { scene } = buildScene();
    // An id that never had an icon — same effect as a fogged / destroyed fleet,
    // which the fleet-pool diff omits from `fleetIconById`.
    scene.setSelectedFleets(['fleet-does-not-exist']);
    scene.renderUpdate();
    expect(
      scene.renderRoot.getObjectByName('fleet-selection:fleet-does-not-exist'),
    ).toBeUndefined();
    scene.dispose();
  });

  test('halo follows a fleet through transit', () => {
    const baseGalaxy = seedArmistice(11, 'charter', 'marshalate');
    const charterFleet = baseGalaxy.fleets.find((f) => f.ownerFactionId === 'charter')!;
    if (charterFleet.location.kind !== 'docked') throw new Error('expected docked seed fleet');
    const sourceSystemId = charterFleet.location.systemId;
    const destPlanet = baseGalaxy.planets.find((p) => p.systemId !== sourceSystemId)!;
    const makeTransit = (transitProgress: number): GalaxyState => ({
      ...baseGalaxy,
      fleets: baseGalaxy.fleets.map((f) =>
        f.id === charterFleet.id
          ? {
              ...charterFleet,
              location: {
                kind: 'transit',
                fromSystemId: sourceSystemId,
                toSystemId: destPlanet.systemId,
                transitProgress,
              },
            }
          : f,
      ),
    });
    const store = createGalaxyStore({ galaxy: makeTransit(0) });
    const scene = createGalaxyScene({ store, aspect: 1, localFactionId: LOCAL_FACTION });
    scene.setSelectedFleets([charterFleet.id]);
    scene.renderUpdate();
    const marker = scene.renderRoot.getObjectByName(`fleet-selection:${charterFleet.id}`)!;
    const startX = marker.position.x;
    const startZ = marker.position.z;
    // Advance the transit and re-render; the halo must track the moved icon.
    store.getState().setGalaxy(makeTransit(3));
    scene.renderUpdate();
    const icon = scene.renderRoot.getObjectByName(`fleet:${charterFleet.id}`)!;
    expect(marker.position.x).toBe(icon.position.x);
    expect(marker.position.z).toBe(icon.position.z);
    // It actually moved (source ≠ dest, so some progress shifts position).
    expect(marker.position.x !== startX || marker.position.z !== startZ).toBe(true);
    scene.dispose();
  });

  test('dispose detaches selection halos', () => {
    const { galaxy, scene } = buildScene();
    const fleet = firstVisibleFleet(galaxy);
    scene.setSelectedFleets([fleet.id]);
    scene.renderUpdate();
    const marker = scene.renderRoot.getObjectByName(`fleet-selection:${fleet.id}`)!;
    scene.dispose();
    expect(marker.parent).toBeNull();
  });
});

describe('galaxy/scene — lifecycle', () => {
  test('dispose detaches renderRoot and is idempotent', () => {
    const { scene } = buildScene();
    const parent = new Scene();
    parent.add(scene.renderRoot);
    expect(scene.renderRoot.parent).toBe(parent);
    scene.dispose();
    expect(scene.renderRoot.parent).toBeNull();
    // Second dispose is a no-op.
    expect(() => scene.dispose()).not.toThrow();
  });

  test('renderUpdate is callable repeatedly without throwing', () => {
    const { scene } = buildScene();
    expect(() => {
      scene.renderUpdate();
      scene.renderUpdate();
    }).not.toThrow();
    scene.dispose();
  });

  test('recolors the owner ring on owner change without rebuilding the biome sphere', () => {
    const baseGalaxy = seedArmistice(7, 'charter', 'marshalate');
    const charterPlanet = pickPlanet(baseGalaxy, 'charter');
    const galaxy = withSensorFleet(baseGalaxy, charterPlanet.systemId);
    const store = createGalaxyStore({ galaxy });
    const scene = createGalaxyScene({ store, aspect: 16 / 9, localFactionId: LOCAL_FACTION });
    // Reference marshalate ring — its colour hex is what the recoloured planet's
    // ring should match after capture. Reading it off a seed planet (not a
    // hard-coded palette constant) means this breaks loudly if the faction
    // colour binding changes, without caring about the specific numbers.
    const marshalateReference = pickPlanet(galaxy, 'marshalate');
    const marshalateHex = ringHex(ownerRing(scene.renderRoot, marshalateReference.id));

    const charterRing = ownerRing(scene.renderRoot, charterPlanet.id);
    expect(charterRing.visible).toBe(true);
    const charterHex = ringHex(charterRing);
    expect(charterHex).not.toBe(marshalateHex); // sanity: factions paint differently

    // The biome sphere is a stable per-instance Group that must NOT be rebuilt
    // on capture (that's the whole point of decoupling ownership onto the ring).
    const sphereBefore = scene.renderRoot.getObjectByName(`planet:${charterPlanet.id}`) as Group;
    const totalChildrenBefore = scene.renderRoot.children.length;

    // Flip the charter planet to marshalate and re-render.
    const next: GalaxyState = {
      ...galaxy,
      planets: galaxy.planets.map((p) =>
        p.id === charterPlanet.id ? { ...p, ownerId: 'marshalate' } : p,
      ),
    };
    store.getState().setGalaxy(next);
    scene.renderUpdate();

    const sphereAfter = scene.renderRoot.getObjectByName(`planet:${charterPlanet.id}`) as Group;
    // Same Group instance — the biome sphere was never swapped.
    expect(sphereAfter).toBe(sphereBefore);
    // Ring now wears the marshalate colour and stays visible.
    const ringAfter = ownerRing(scene.renderRoot, charterPlanet.id);
    expect(ringAfter.visible).toBe(true);
    expect(ringHex(ringAfter)).toBe(marshalateHex);
    // Net child count is unchanged (recolour, not an add/remove).
    expect(scene.renderRoot.children.length).toBe(totalChildrenBefore);

    scene.dispose();
  });

  test('does not rebuild a planet whose owner has not changed across renderUpdates', () => {
    // Diff-on-change keeps per-frame work bounded — an unchanged owner must
    // not touch the ring or the sphere.
    const { galaxy, scene } = buildScene(11);
    const stable = galaxy.planets[0]!;
    const sphereBefore = scene.renderRoot.getObjectByName(`planet:${stable.id}`) as Group;
    const ringBefore = ownerRing(scene.renderRoot, stable.id);
    scene.renderUpdate();
    scene.renderUpdate();
    expect(scene.renderRoot.getObjectByName(`planet:${stable.id}`)).toBe(sphereBefore);
    expect(ownerRing(scene.renderRoot, stable.id)).toBe(ringBefore);
    scene.dispose();
  });

  test('owner ring tracks transitions through unowned (capture → neutralise → recapture)', () => {
    // Covers all three v1 owner states: charter ring → hidden (unowned) →
    // marshalate ring → charter ring, the full capture/neutralise/recapture arc.
    const baseGalaxy = seedArmistice(13, 'charter', 'marshalate');
    const subject = pickPlanet(baseGalaxy, 'charter');
    const galaxy = withSensorFleet(baseGalaxy, subject.systemId);
    const store = createGalaxyStore({ galaxy });
    const scene = createGalaxyScene({ store, aspect: 16 / 9, localFactionId: LOCAL_FACTION });
    const charterRef = galaxy.planets.find((p) => p.ownerId === 'charter' && p.id !== subject.id);
    const marshalateRef = pickPlanet(galaxy, 'marshalate');
    if (charterRef === undefined) throw new Error('seed needs ≥2 charter planets');
    const charterHex = ringHex(ownerRing(scene.renderRoot, charterRef.id));
    const marshalateHex = ringHex(ownerRing(scene.renderRoot, marshalateRef.id));
    const subjectRing = () => ownerRing(scene.renderRoot, subject.id);

    const flipTo = (ownerId: string | null) => {
      const next: GalaxyState = {
        ...store.getState().galaxy,
        planets: store
          .getState()
          .galaxy.planets.map((p) => (p.id === subject.id ? { ...p, ownerId } : p)),
      };
      store.getState().setGalaxy(next);
      scene.renderUpdate();
    };

    expect(subjectRing().visible).toBe(true);
    expect(ringHex(subjectRing())).toBe(charterHex);
    flipTo(null);
    expect(subjectRing().visible).toBe(false); // unowned → no ring
    flipTo('marshalate');
    expect(subjectRing().visible).toBe(true);
    expect(ringHex(subjectRing())).toBe(marshalateHex);
    flipTo('charter');
    expect(subjectRing().visible).toBe(true);
    expect(ringHex(subjectRing())).toBe(charterHex);

    scene.dispose();
  });

  test('two scenes with the same seed produce the same planet placements', () => {
    // GalaxyScene is a pure projection of GalaxyState into Three.js
    // transforms — same seed in, same positions out. This is not a
    // determinism-contract test (docs/determinism.md, Where it
    // applies), but the discipline catches a class of "I forgot to read
    // the seed" bugs in the render layer.
    const a = buildScene(7);
    const b = buildScene(7);
    const pickPlanetXs = (s: ReturnType<typeof buildScene>['scene']) =>
      s.renderRoot.children
        .filter((c) => c.name.startsWith('planet:'))
        .map((c) => c.position.x)
        .sort((x, y) => x - y);
    expect(pickPlanetXs(a.scene)).toEqual(pickPlanetXs(b.scene));
    a.scene.dispose();
    b.scene.dispose();
  });
});

describe('galaxy/scene — fog of war', () => {
  // Read the (single) biome-sphere material colour of a planet. In the Node
  // test env biome textures are null, so the sphere wears its solid base
  // colour — fog multiplies that toward black.
  function sphereHex(renderRoot: Group, planetId: string): number {
    const group = renderRoot.getObjectByName(`planet:${planetId}`) as Group;
    let hex = -1;
    group.traverse((o) => {
      if (o instanceof Mesh) hex = (o.material as MeshBasicMaterial).color.getHex();
    });
    return hex;
  }

  test('hides enemy ownership + fleets outside the local sensor range', () => {
    const baseGalaxy = seedArmistice(7, 'charter', 'marshalate');
    const visBase = computeVisibleSystems(
      baseGalaxy,
      LOCAL_FACTION,
      buildSystemAdjacency(baseGalaxy.hyperlanes),
    );

    // A marshalate-owned planet the charter viewer can't see. Dock a marshalate fleet
    // there so the test deterministically exercises an out-of-range enemy fleet
    // (seed geography alone doesn't guarantee a fogged enemy fleet exists).
    const fogged = baseGalaxy.planets.find(
      (p) => p.ownerId === 'marshalate' && !visBase.has(p.systemId),
    );
    expect(fogged).toBeDefined();
    const hiddenFleet: Fleet = {
      id: 'fleet-hidden-marshalate',
      ownerFactionId: 'marshalate',
      location: { kind: 'docked', systemId: fogged!.systemId },
      ships: [{ id: 'hr-s0', shipClass: 'frigate', hp: { current: 80, max: 80 }, xp: 0 }],
    };
    const galaxy: GalaxyState = { ...baseGalaxy, fleets: [...baseGalaxy.fleets, hiddenFleet] };
    const store = createGalaxyStore({ galaxy });
    const scene = createGalaxyScene({ store, aspect: 1, localFactionId: LOCAL_FACTION });

    // The fogged marshalate planet's ring is hidden — can only be fog (ownership
    // alone would paint it; distinct from the "unowned hides the ring" path).
    expect(ownerRing(scene.renderRoot, fogged!.id).visible).toBe(false);
    // An owned (always-visible) charter planet keeps its ring.
    const ownVisible = galaxy.planets.find((p) => p.ownerId === 'charter')!;
    expect(ownerRing(scene.renderRoot, ownVisible.id).visible).toBe(true);
    // The out-of-range enemy fleet has no icon.
    expect(scene.renderRoot.getObjectByName('fleet:fleet-hidden-marshalate')).toBeUndefined();

    // Fleet icons exist exactly for the visible set.
    const renderedIds = new Set(renderedFleets(galaxy, LOCAL_FACTION).map((f) => f.id));
    const iconNames = new Set(
      scene.renderRoot.children.filter((c) => c.name.startsWith('fleet:')).map((c) => c.name),
    );
    for (const f of galaxy.fleets) {
      expect(iconNames.has(`fleet:${f.id}`)).toBe(renderedIds.has(f.id));
    }
    scene.dispose();
  });

  test('darkens the biome sphere of a fogged system', () => {
    const galaxy = seedArmistice(7, 'charter', 'marshalate');
    const visCharter = computeVisibleSystems(
      galaxy,
      'charter',
      buildSystemAdjacency(galaxy.hyperlanes),
    );
    const subject = galaxy.planets.find(
      (p) => p.ownerId === 'marshalate' && !visCharter.has(p.systemId),
    );
    expect(subject).toBeDefined();

    // Same galaxy, two viewers: charter (subject fogged) vs marshalate (subject
    // owned → visible). The fogged sphere is strictly darker per channel.
    const charterStore = createGalaxyStore({ galaxy });
    const charterScene = createGalaxyScene({
      store: charterStore,
      aspect: 1,
      localFactionId: 'charter',
    });
    const marshalateStore = createGalaxyStore({ galaxy });
    const marshalateScene = createGalaxyScene({
      store: marshalateStore,
      aspect: 1,
      localFactionId: 'marshalate',
    });

    const foggedHex = sphereHex(charterScene.renderRoot, subject!.id);
    const clearHex = sphereHex(marshalateScene.renderRoot, subject!.id);
    expect(foggedHex).toBeGreaterThanOrEqual(0);
    expect(foggedHex).toBeLessThan(clearHex);

    charterScene.dispose();
    marshalateScene.dispose();
  });
});
