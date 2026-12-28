// Runs in the browser, for render.mjs. Draws one scene and hands it back.

/* global document, window, performance */

import * as THREE from 'three';

import { shoot } from './lib/stage.mjs';

const scenes = import.meta.glob('./scenes/*.mjs');

const renderer = new THREE.WebGLRenderer({ preserveDrawingBuffer: true, antialias: false });
// Colors stay light until film.mjs turns them into a picture.
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.BasicShadowMap;
renderer.getContext().getExtension('EXT_float_blend');
renderer.getContext().getExtension('OES_texture_float_linear');
document.body.appendChild(renderer.domElement);

window.draw = async (name, size) => {
  const { default: scene } = await scenes[`./scenes/${name}.mjs`]();
  renderer.setSize(size.width, size.height, false);
  const start = performance.now();
  await shoot(renderer, scene, size);
  const picture = renderer.domElement.toDataURL('image/png');
  return { picture, seconds: (performance.now() - start) / 1000 };
};
window.READY = true;
