// Reads a GLB back (Draco included) and measures it. Also usable on its own:
//   node tools/ships/lib/inspect.mjs public/models/ships/*.glb
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import console from 'node:console';
import process from 'node:process';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import draco3d from 'draco3dgltf';

export async function createIO() {
  return new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({
    'draco3d.decoder': await draco3d.createDecoderModule(),
    'draco3d.encoder': await draco3d.createEncoderModule(),
  });
}

/** Triangles, materials, KB and world-space bounds of a GLB, as the game will see them. */
export async function measureGlb(bytes, io) {
  const doc = await (io ?? (await createIO())).readBinary(bytes);
  const box = () => ({
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
  });
  const all = box(),
    solid = box(); // solid: without see-through parts such as engine plumes
  let triangles = 0;
  let vertices = 0;
  const attributes = new Set();
  const p = [0, 0, 0];
  for (const node of doc.getRoot().listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    const m = node.getWorldMatrix();
    for (const prim of mesh.listPrimitives()) {
      for (const s of prim.listSemantics()) attributes.add(s);
      const pos = prim.getAttribute('POSITION');
      const index = prim.getIndices();
      triangles += (index ? index.getCount() : pos.getCount()) / 3;
      vertices += pos.getCount();
      for (let i = 0; i < pos.getCount(); i++) {
        pos.getElement(i, p);
        for (let a = 0; a < 3; a++) {
          const w = m[a] * p[0] + m[4 + a] * p[1] + m[8 + a] * p[2] + m[12 + a];
          for (const b of prim.getMaterial()?.getAlphaMode() === 'BLEND' ? [all] : [all, solid]) {
            if (w < b.min[a]) b.min[a] = w;
            if (w > b.max[a]) b.max[a] = w;
          }
        }
      }
    }
  }
  return {
    kb: bytes.byteLength / 1024,
    triangles,
    vertices,
    materials: doc
      .getRoot()
      .listMaterials()
      .map((m) => m.getName() || '(unnamed)'),
    attributes: [...attributes],
    size: all.max.map((v, i) => v - all.min[i]),
    hullSize: solid.max.map((v, i) => v - solid.min[i]),
    hullCentre: solid.max.map((v, i) => (v + solid.min[i]) / 2),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const io = await createIO();
  for (const file of process.argv.slice(2)) {
    const r = await measureGlb(new Uint8Array(await readFile(file)), io);
    const f = (v) => v.map((n) => n.toFixed(1)).join(' x ');
    console.log(
      `${file}: ${r.triangles} triangles, ${r.vertices} vertices, ${r.kb.toFixed(1)} KB, ` +
        `hull (x y z) ${f(r.hullSize)}, centre ${f(r.hullCentre)}, materials ${r.materials.join('+')}, ${r.attributes.join(' ')}`,
    );
  }
}
