// Runs in the browser. Draws picture sheets with the game's own loading code
// (flattenModel), light rig, environment and tint, so what you see is what the
// game shows.
/* global document, window */

import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

import { flattenModel } from '/src/assets/models/normalize.ts';
import { MODEL_TINT } from '/src/content/sideColors.ts';
import { applyStudioEnvironment } from '/src/render/environment.ts';

const TINT = { cool: MODEL_TINT.charter, warm: MODEL_TINT.marshalate };
// Same number as in src/battle/scene.ts.
const BATTLE_SCALE = 0.4;
const BATTLE_PIXELS_PER_UNIT =
  900 / (2 * Math.hypot(1100, 1100) * Math.tan((22.5 * Math.PI) / 180));

const job = window.JOB ?? (await (await window.fetch('/job.json')).json());
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.setSize(job.width, job.height);
renderer.setScissorTest(true);
document.body.appendChild(renderer.domElement);

const loader = new GLTFLoader();
loader.setDRACOLoader(new DRACOLoader().setDecoderPath('/draco/'));

async function load(url, tint) {
  const model = flattenModel((await loader.loadAsync(url)).scene);
  model.traverse((o) => {
    if (!o.isMesh || !o.material.isMeshStandardMaterial) return;
    o.material.color.multiply(new THREE.Color(tint));
    o.material.metalness = Math.min(o.material.metalness, 0.62);
    o.material.roughness = Math.max(o.material.roughness, 0.46);
  });
  return model;
}

function stage(background) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(background);
  scene.add(new THREE.AmbientLight(0xffffff, 0.4));
  const sun = new THREE.DirectionalLight(0xffffff, 1);
  sun.position.set(3, 4, 5);
  scene.add(sun);
  applyStudioEnvironment(scene, renderer);
  return scene;
}

function draw(scene, camera, [x, y, w, h], label, dark) {
  renderer.setViewport(x, job.height - y - h, w, h);
  renderer.setScissor(x, job.height - y - h, w, h);
  renderer.render(scene, camera);
  if (!label) return;
  const el = document.createElement('div');
  el.className = `label${dark ? ' dark' : ''}`;
  el.style.left = `${x}px`;
  el.style.top = `${y}px`;
  el.textContent = label;
  document.body.appendChild(el);
}

// Camera from azimuth (0 = in front of the nose, 90 = starboard) and height angle.
function look(from, size, [, , w, h], { fov = 30, zoom = 1, target = [0, 0, 0] } = {}) {
  const [az, el] = from.map((d) => (d * Math.PI) / 180);
  const dir = new THREE.Vector3(
    Math.sin(az) * Math.cos(el),
    Math.sin(el),
    -Math.cos(az) * Math.cos(el),
  );
  const radius = size / 2;
  const half = (fov * Math.PI) / 360;
  const camera = new THREE.PerspectiveCamera(fov, w / h, 1, 5000);
  camera.position
    .copy(
      dir.multiplyScalar(
        radius / Math.sin(Math.min(half, Math.atan(Math.tan(half) * (w / h)))) / zoom,
      ),
    )
    .add(new THREE.Vector3(...target));
  camera.lookAt(...target);
  return camera;
}

function flat(dir, unitsHigh, [, , w, h]) {
  const camera = new THREE.OrthographicCamera(
    (-unitsHigh * w) / h / 2,
    (unitsHigh * w) / h / 2,
    unitsHigh / 2,
    -unitsHigh / 2,
    1,
    2000,
  );
  camera.position.set(...dir).multiplyScalar(600);
  camera.up.set(...(dir[1] ? [-1, 0, 0] : [0, 1, 0]));
  camera.lookAt(0, 0, 0);
  return camera;
}

function silhouette(model, background, ink) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(background);
  const copy = model.clone(true);
  copy.traverse((o) => {
    if (o.isMesh) {
      if (o.material.transparent) o.visible = false;
      else o.material = new THREE.MeshBasicMaterial({ color: ink });
    }
  });
  scene.add(copy);
  return scene;
}

const sizeOf = (model) =>
  new THREE.Box3()
    .setFromObject(model.children.find((m) => !m.material.transparent) ?? model)
    .getSize(new THREE.Vector3());

async function sheet() {
  const model = await load(job.ships[0].url, TINT[job.tint ?? 'cool']);
  const size = sizeOf(model),
    long = Math.max(size.x, size.z);
  const scene = stage(0x0a0d14);
  scene.add(model);
  const r = {
    hero: [0, 0, 1040, 620],
    rear: [1040, 0, 560, 310],
    front: [1040, 310, 560, 310],
    side: [0, 620, 800, 300],
    top: [800, 620, 800, 300],
    s1: [0, 920, 400, 280],
    s2: [400, 920, 400, 280],
    battle: [800, 920, 440, 280],
    near: [1240, 920, 360, 280],
  };
  const high = Math.max((long * 1.12 * 300) / 800, size.y * 1.12); // tall ships too
  draw(
    scene,
    look([-38, 26], long, r.hero, { zoom: 1.42, fov: 28 }),
    r.hero,
    `${job.ships[0].name}   ${job.ships[0].info ?? ''}`,
  );
  draw(scene, look([-148, 24], long, r.rear, { zoom: 1.5 }), r.rear, 'rear three-quarter');
  draw(scene, flat([0, 0, -1], size.y * 1.35, r.front), r.front, 'front');
  draw(scene, flat([1, 0, 0], high, r.side), r.side, 'side (starboard)');
  draw(scene, flat([0, 1, 0], high, r.top), r.top, 'top');
  const ink = silhouette(model, 0xe9e6df, 0x000000);
  draw(ink, flat([0, 1, 0], long * 0.8, r.s1), r.s1, 'silhouettes', true);
  draw(ink, look([-38, 24], long, r.s2, { zoom: 1.35 }), r.s2);
  // True size in a 900 px high battle view: four headings, both tints, then the closest zoom.
  const warm = await load(job.ships[0].url, TINT.warm);
  const battle = (list, [, , w, h], zoom) => {
    const world = stage(0x05070d);
    for (const [model, x, z, turn] of list) {
      const m = model.clone(true);
      m.scale.setScalar(BATTLE_SCALE);
      m.position.set(x, 0, z);
      m.rotation.y = (turn * Math.PI) / 180;
      world.add(m);
    }
    const far = Math.hypot(1100, 1100),
      tall = h / BATTLE_PIXELS_PER_UNIT / far;
    const camera = new THREE.PerspectiveCamera(
      (Math.atan(tall / 2) * 360) / Math.PI,
      w / h,
      1,
      5000,
    );
    camera.position.set(0, far * zoom * Math.SQRT1_2, far * zoom * Math.SQRT1_2);
    camera.lookAt(0, 0, 0);
    return [world, camera];
  };
  draw(
    ...battle(
      [
        [model, -170, -60, -90],
        [warm, 80, -60, 90],
        [model, -150, 90, -20],
        [warm, 90, 90, 160],
        [model, -30, 10, -90],
      ],
      r.battle,
      1,
    ),
    r.battle,
    'battle, normal zoom, real pixels',
  );
  draw(
    ...battle(
      [
        [model, -36, -20, -90],
        [warm, 36, 16, 90],
      ],
      r.near,
      0.35,
    ),
    r.near,
    'battle, closest zoom',
  );
}

async function silhouettes() {
  const n = job.ships.length,
    w = Math.floor(job.width / n);
  for (const [i, ship] of job.ships.entries()) {
    const model = await load(ship.url, TINT.cool);
    const ink = silhouette(model, i % 2 ? 0xe2dfd8 : 0xe9e6df, 0x000000);
    const size = sizeOf(model),
      long = Math.max(size.x, size.z),
      x = i * w;
    draw(
      ink,
      look([-38, 28], long, [x, 0, w, 330], { zoom: 1.25 }),
      [x, 0, w, 330],
      ship.name,
      true,
    );
    draw(
      ink,
      flat([0, 1, 0], (long * 1.15 * 250) / w, [x, 330, w, 250]),
      [x, 330, w, 250],
      'top',
      true,
    );
    draw(
      ink,
      flat([1, 0, 0], (long * 1.15 * 170) / w, [x, 580, w, 170]),
      [x, 580, w, 170],
      'side',
      true,
    );
    const scene = stage(0x0a0d14);
    scene.add(model);
    draw(scene, look([-38, 28], long, [x, 750, w, 350], { zoom: 1.35 }), [x, 750, w, 350]);
  }
}

async function shots() {
  const model = await load(job.ships[0].url, TINT[job.tint ?? 'cool']);
  const size = sizeOf(model),
    long = Math.max(size.x, size.z);
  const scene = stage(0x0a0d14);
  scene.add(model);
  const n = job.views.length,
    cols = Math.ceil(Math.sqrt(n)),
    rowsN = Math.ceil(n / cols);
  job.views.forEach(([az, el, zoom = 1.4, x = 0, y = 0, z = 0], i) => {
    const w = Math.floor(job.width / cols),
      h = Math.floor(job.height / rowsN);
    const r = [(i % cols) * w, Math.floor(i / cols) * h, w, h];
    draw(
      scene,
      look([az, el], long, r, { zoom, target: [x, y, z] }),
      r,
      `azimuth ${az}, height ${el}, zoom ${zoom}`,
    );
  });
}

await { sheet, silhouettes, shots }[job.mode]();
window.READY = true;
