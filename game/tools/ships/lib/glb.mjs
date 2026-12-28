// Turns a finished kit ship into a Draco-compressed GLB with two materials:
// "Hull" (lit, vertex colours) and "Light" (unlit, vertex colours with alpha).

import { Document } from '@gltf-transform/core';
import { KHRDracoMeshCompression, KHRMaterialsUnlit } from '@gltf-transform/extensions';

import { occlusion } from './ao.mjs';
import { createIO } from './inspect.mjs';

export const EXPORT_DEFAULTS = {
  metalness: 0.4,
  roughness: 0.55,
  /** How dark a fully closed-in spot gets (1 = no occlusion). */
  shade: 0.3,
  aoReach: 26,
  /** Shades of openness that are kept. Every extra step costs file size. */
  aoSteps: [0.15, 0.45, 0.65, 0.8, 0.92],
  bits: { POSITION: 12, NORMAL: 6, COLOR: 8 },
  centre: true,
};

const nearest = (steps, v) => steps.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));

function merge(parts) {
  const count = parts.reduce((n, p) => n + p.geometry.getAttribute('position').count, 0);
  const position = new Float32Array(count * 3),
    normal = new Float32Array(count * 3),
    color = new Float32Array(count * 4);
  let o = 0;
  for (const { geometry, color: flat } of parts) {
    const n = geometry.getAttribute('position').count;
    position.set(geometry.getAttribute('position').array, o * 3);
    normal.set(geometry.getAttribute('normal').array, o * 3);
    const own = geometry.getAttribute('color');
    for (let i = 0; i < n; i++)
      color.set(own ? own.array.subarray(i * 4, i * 4 + 4) : flat, (o + i) * 4);
    o += n;
  }
  return { count, position, normal, color };
}

// Drops duplicate corners. `channels`: 3 (no alpha) or 4.
function weld(m, channels, withNormal) {
  const seen = new Map();
  const index = [],
    position = [],
    normal = [],
    color = [];
  for (let i = 0; i < m.count; i++) {
    const p = m.position.subarray(i * 3, i * 3 + 3),
      n = m.normal.subarray(i * 3, i * 3 + 3);
    const c = Array.from(m.color.subarray(i * 4, i * 4 + channels), (v) =>
      Math.round(Math.min(1, Math.max(0, v)) * 255),
    );
    const key = `${Array.from(p, (v) => Math.round(v * 200))}|${withNormal ? Array.from(n, (v) => Math.round(v * 40)) : ''}|${c}`;
    let k = seen.get(key);
    if (k === undefined) {
      k = seen.size;
      seen.set(key, k);
      position.push(...p);
      normal.push(...n);
      color.push(...c);
    }
    index.push(k);
  }
  // Tiny triangles can collapse when corners are joined.
  const kept = [];
  for (let i = 0; i < index.length; i += 3) {
    const [a, b, c] = [index[i], index[i + 1], index[i + 2]];
    if (a !== b && b !== c && a !== c) kept.push(a, b, c);
  }
  return {
    index: new Uint32Array(kept),
    position: new Float32Array(position),
    normal: new Float32Array(normal),
    color: new Uint8Array(color),
  };
}

export async function shipToGlb(ship, options = {}) {
  const o = { ...EXPORT_DEFAULTS, ...options, bits: { ...EXPORT_DEFAULTS.bits, ...options.bits } };
  const solid = merge(ship.parts.filter((p) => !p.lit));
  const lit = merge(ship.parts.filter((p) => p.lit));

  // Centre on the hull's bounding box; plumes do not count.
  if (o.centre) {
    const min = [Infinity, Infinity, Infinity],
      max = [-Infinity, -Infinity, -Infinity];
    solid.position.forEach((v, i) => {
      min[i % 3] = Math.min(min[i % 3], v);
      max[i % 3] = Math.max(max[i % 3], v);
    });
    const c = min.map((v, a) => (v + max[a]) / 2);
    for (const m of [solid, lit])
      m.position.forEach((v, i) => {
        m.position[i] = v - c[i % 3];
      });
  }

  if (o.shade < 1) {
    const open = occlusion(solid.position, solid.normal, { reach: o.aoReach });
    for (let i = 0; i < solid.count; i++) {
      const k = o.shade + (1 - o.shade) * nearest(o.aoSteps, open[i]);
      for (let a = 0; a < 3; a++) solid.color[i * 4 + a] *= k;
    }
  }

  const doc = new Document();
  const buffer = doc.createBuffer();
  const hull = doc
    .createMaterial('Hull')
    .setMetallicFactor(o.metalness)
    .setRoughnessFactor(o.roughness);
  const light = doc
    .createMaterial('Light')
    .setAlphaMode('BLEND')
    .setMetallicFactor(0)
    .setRoughnessFactor(1);
  light.setExtension('KHR_materials_unlit', doc.createExtension(KHRMaterialsUnlit).createUnlit());
  const mesh = doc.createMesh('Ship');
  for (const [m, material, channels, withNormal] of [
    [solid, hull, 3, true],
    [lit, light, 4, false],
  ]) {
    if (!m.count) continue;
    const w = weld(m, channels, withNormal);
    const accessor = (array, type) =>
      doc.createAccessor().setArray(array).setType(type).setBuffer(buffer);
    const prim = doc
      .createPrimitive()
      .setMaterial(material)
      .setIndices(accessor(w.index, 'SCALAR'))
      .setAttribute('POSITION', accessor(w.position, 'VEC3'));
    if (withNormal) prim.setAttribute('NORMAL', accessor(w.normal, 'VEC3'));
    prim.setAttribute(
      'COLOR_0',
      accessor(w.color, channels === 4 ? 'VEC4' : 'VEC3').setNormalized(true),
    );
    mesh.addPrimitive(prim);
  }
  doc
    .getRoot()
    .setDefaultScene(doc.createScene('Ship').addChild(doc.createNode('Ship').setMesh(mesh)));
  doc.createExtension(KHRDracoMeshCompression).setRequired(true).setEncoderOptions({
    method: KHRDracoMeshCompression.EncoderMethod.EDGEBREAKER,
    encodeSpeed: 0,
    decodeSpeed: 0,
    quantizationBits: o.bits,
    quantizationVolume: 'scene',
  });
  return (await createIO()).writeBinary(doc);
}
