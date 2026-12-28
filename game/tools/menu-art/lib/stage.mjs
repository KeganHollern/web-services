// Takes one picture. The ships are drawn many times over: each pass moves the
// picture by a part of a pixel, the sun by a part of its own width and the light
// of the sky to another place. Added up, that gives smooth edges, soft shadows
// and dark corners that a single pass can't have.

/* global setTimeout */

import * as THREE from 'three';

import { makeBurst, makeLines, makePlume, sparksOf } from './fire.mjs';
import { average, develop, pass, run } from './film.mjs';
import { makeScraps, makeShip } from './hull.mjs';
import { halton, paintSky } from './sky.mjs';
import { ENGINE_LIGHT } from '@content/sideColors';

const vec = (v) => new THREE.Vector3(...v);

function randomFrom(seed) {
  let a = seed * 7919 + 13;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lamp(color, strength, shadow, map) {
  const light = new THREE.DirectionalLight(color, strength);
  light.castShadow = true;
  light.shadow.mapSize.set(map, map);
  const c = light.shadow.camera;
  c.left = c.bottom = -shadow.radius;
  c.right = c.top = shadow.radius;
  c.near = 1;
  c.far = shadow.radius * 8;
  light.shadow.bias = -0.0004;
  light.shadow.normalBias = 0.12;
  light.target.position.set(...shadow.at);
  const place = (dir) =>
    light.position.copy(light.target.position).addScaledVector(dir, shadow.radius * 4);
  return { light, place };
}

/** Light of the sky without the sun, for reflections on metal. */
function reflections(renderer, scene, camera) {
  const size = 256;
  const pmrem = new THREE.PMREMGenerator(renderer);
  const eye = new THREE.PerspectiveCamera(90, 1, 1, 10);
  const cube = new THREE.WebGLCubeRenderTarget(size, { type: THREE.HalfFloatType });
  const sides = [
    [
      [1, 0, 0],
      [0, -1, 0],
    ],
    [
      [-1, 0, 0],
      [0, -1, 0],
    ],
    [
      [0, 1, 0],
      [0, 0, 1],
    ],
    [
      [0, -1, 0],
      [0, 0, -1],
    ],
    [
      [0, 0, 1],
      [0, -1, 0],
    ],
    [
      [0, 0, -1],
      [0, -1, 0],
    ],
  ];
  sides.forEach(([to, up], side) => {
    eye.position.copy(camera.position);
    eye.up.set(...up);
    eye.lookAt(camera.position.clone().add(vec(to)));
    eye.updateMatrixWorld(true);
    // A cube is seen from the inside, so its sides are mirrored.
    eye.projectionMatrix.makePerspective(1, -1, 1, -1, 1, 10);
    eye.projectionMatrixInverse.copy(eye.projectionMatrix).invert();
    const shown = { ...scene, sun: { ...scene.sun, size: 0 }, sky: { ...scene.sky, stars: 0 } };
    const { target } = paintSky(THREE, renderer, shown, eye, {
      width: size,
      height: size,
      passes: 1,
      tiles: 1,
    });
    const m = pass(
      { t: { value: target.texture } },
      `uniform sampler2D t; void main() { gl_FragColor = vec4(min(texture2D(t, vUv).rgb, vec3(20.0)), 1.0); }`,
    );
    quadInto(renderer, m, cube, side);
    m.dispose();
    target.dispose();
  });
  const out = pmrem.fromCubemap(cube.texture).texture;
  pmrem.dispose();
  return out;
}

function quadInto(renderer, material, cube, side) {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
  mesh.frustumCulled = false;
  renderer.setRenderTarget(cube, side);
  renderer.render(new THREE.Scene().add(mesh), new THREE.Camera());
  renderer.setRenderTarget(null);
}

export async function shoot(renderer, scene, { width, height, passes, skyPasses }) {
  const random = randomFrom(scene.seed ?? 1);
  const view = scene.camera;
  const near = view.near ?? 2;
  const far = view.far ?? 60000;
  const camera = new THREE.PerspectiveCamera(view.fov, width / height, near, far);
  camera.position.set(...view.from);
  if (view.roll)
    camera.up.set(Math.sin((view.roll * Math.PI) / 180), Math.cos((view.roll * Math.PI) / 180), 0);
  camera.lookAt(...view.to);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  const pixel = (2 * Math.tan(THREE.MathUtils.degToRad(view.fov / 2))) / height;

  const sky = paintSky(THREE, renderer, scene, camera, { width, height, passes: skyPasses });
  const back = average(renderer, sky.target, skyPasses, true);
  sky.target.dispose();

  const haze = { color: '#000000', depth: 1e9, from: 0, sky: 1, most: 0.9, ...scene.haze };
  const shared = {
    uHazeColor: { value: new THREE.Color(haze.color).multiplyScalar(haze.strength ?? 1) },
    uHazeDepth: { value: haze.depth },
    uHazeFrom: { value: haze.from },
    uHazeSky: { value: haze.sky },
    uHazeMost: { value: haze.most },
    uBack: { value: back.texture },
    uSize: { value: new THREE.Vector2(width, height) },
  };

  // What stands in the light.
  const world = new THREE.Scene();
  world.environment = reflections(renderer, scene, camera);
  world.environmentIntensity = scene.reflect ?? 1;
  const plumes = [];
  for (const [i, spec] of scene.ships.entries()) {
    const ship = await makeShip(spec, shared, i + 1);
    world.add(ship.group);
    plumes.push(...ship.plumes);
  }
  for (const field of scene.debris ?? []) {
    const { scraps, material } = await makeScraps(
      {
        side: field.side,
        class: field.class,
        count: field.kinds ?? 14,
        size: field.size,
        seed: field.seed,
      },
      shared,
      random,
    );
    for (let i = 0; i < field.count; i++) {
      const scrap = scraps[i % scraps.length];
      const mesh = new THREE.Mesh(scrap.geometry, material());
      const turn = new THREE.Group();
      mesh.position.copy(scrap.center).negate();
      turn.add(mesh);
      const v = new THREE.Vector3(
        random() + random() - 1,
        random() + random() - 1,
        random() + random() - 1,
      );
      turn.position.set(...field.at).add(v.multiply(vec(field.spread)));
      turn.rotation.set(random() * 6.3, random() * 6.3, random() * 6.3);
      turn.scale.setScalar(0.35 + 1.1 * random() ** 3);
      mesh.castShadow = mesh.receiveShadow = true;
      world.add(turn);
    }
  }
  world.updateMatrixWorld(true);
  world.traverse((o) => {
    if (o.isMesh && o.material.userData.turn)
      o.material.userData.turn.value.setFromMatrix4(o.matrixWorld);
  });

  const { sun } = scene;
  const sunDir = vec(sun.from).normalize();
  const shadow = { at: [0, 0, 0], radius: 180, ...scene.shadow };
  const lamps = [lamp(sun.color ?? '#ffffff', sun.strength ?? 5, shadow, 4096)];
  const sky1 = { color: '#8fa6c8', strength: 0.1, ...scene.ambient };
  lamps.push(lamp(sky1.color, sky1.strength * 4, shadow, 1024));
  const bounce = scene.bounce && { spread: 0.7, ...scene.bounce };
  if (bounce) lamps.push(lamp(bounce.color, bounce.strength, shadow, 1024));
  for (const { light } of lamps) world.add(light, light.target);
  for (const p of scene.points ?? []) {
    const light = new THREE.PointLight(p.color, p.strength, 0, 2);
    light.position.set(...p.at);
    world.add(light);
  }

  // What shines through.
  const depth = new THREE.DepthTexture(width, height, THREE.FloatType);
  const solid = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    depthTexture: depth,
  });
  const forward = camera.getWorldDirection(new THREE.Vector3());
  const glow = {
    uDepth: { value: depth },
    uSize: shared.uSize,
    uNear: { value: near },
    uFar: { value: far },
    uPass: { value: 0 },
    uForward: { value: forward },
    uSunFrom: { value: sunDir },
    uSunLit: {
      value: new THREE.Color(sun.color ?? '#ffffff').multiplyScalar(sun.strength ?? 5),
    },
  };
  const shining = new THREE.Scene();
  for (const [i, b] of (scene.bursts ?? []).entries()) shining.add(makeBurst(b, glow, i));
  for (const [i, p] of plumes.entries())
    shining.add(makePlume({ power: scene.plumePower, ...p }, glow, i));
  const lines = [];
  for (const s of scene.shots ?? []) {
    const head = vec(s.at);
    const way = vec(s.way).normalize();
    lines.push({
      head: head.toArray(),
      tail: head.clone().addScaledVector(way, -s.long).toArray(),
      width: s.width ?? 0.5,
      power: s.power ?? 14,
      soft: s.soft ?? 0.8,
      light: ENGINE_LIGHT[s.side],
    });
  }
  for (const s of scene.sparks ?? []) lines.push(...sparksOf(s, random));
  if (lines.length) shining.add(makeLines(lines, glow, pixel));

  const layer = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.HalfFloatType,
    depthBuffer: false,
  });
  const sum = new THREE.WebGLRenderTarget(width, height, {
    type: THREE.FloatType,
    depthBuffer: false,
  });
  const behind = pass(
    { t: { value: back.texture } },
    `uniform sampler2D t; void main() { gl_FragColor = vec4(textureLod(t, vUv, 0.0).rgb, 1.0); }`,
  );
  const add = pass(
    { a: { value: solid.texture }, b: { value: layer.texture } },
    `uniform sampler2D a, b; void main() {
      vec4 s = texture2D(b, vUv);
      gl_FragColor = vec4(min(texture2D(a, vUv).rgb * (1.0 - s.a) + s.rgb, vec3(2000.0)), 1.0);
    }`,
    {
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      transparent: true,
    },
  );
  renderer.setClearColor(0x000000, 0);
  renderer.setRenderTarget(sum);
  renderer.clear();
  renderer.autoClear = false;
  const side = new THREE.Vector3()
    .crossVectors(sunDir, new THREE.Vector3(0.3, 0.9, 0.2))
    .normalize();
  const up = new THREE.Vector3().crossVectors(sunDir, side);
  const dir = new THREE.Vector3();
  for (let i = 1; i <= passes; i++) {
    camera.setViewOffset(width, height, halton(i, 2) - 0.5, halton(i, 3) - 0.5, width, height);
    const r = Math.sqrt(halton(i, 5)) * (sun.soft ?? 0.012);
    const a = halton(i, 7) * Math.PI * 2;
    lamps[0].place(
      dir
        .copy(sunDir)
        .addScaledVector(side, r * Math.cos(a))
        .addScaledVector(up, r * Math.sin(a)),
    );
    const z = 1 - 2 * halton(i, 11);
    const b = halton(i, 13) * Math.PI * 2;
    const flatPart = Math.sqrt(1 - z * z);
    dir.set(flatPart * Math.cos(b), z, flatPart * Math.sin(b));
    lamps[1].place(dir);
    if (bounce) {
      const z2 = 1 - 2 * halton(i, 17);
      const b2 = halton(i, 19) * Math.PI * 2;
      const f2 = Math.sqrt(1 - z2 * z2);
      dir.set(f2 * Math.cos(b2), z2, f2 * Math.sin(b2)).multiplyScalar(bounce.spread);
      lamps[2].place(dir.add(vec(bounce.from).normalize()).normalize());
    }
    glow.uPass.value = i;
    renderer.setRenderTarget(solid);
    renderer.clear();
    run(renderer, behind, solid, false);
    renderer.setRenderTarget(solid);
    renderer.render(world, camera);
    renderer.setRenderTarget(layer);
    renderer.clear();
    renderer.render(shining, camera);
    run(renderer, add, sum, false);
    // Give the desktop its turn.
    if (i % 4 === 0) {
      renderer.getContext().finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  camera.clearViewOffset();
  renderer.setRenderTarget(null);
  develop(renderer, sum, passes, scene.film);
  for (const t of [sum, layer, solid, back]) t.dispose();
}
