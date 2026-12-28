// GLB ship-model lifecycle + asset-registry wiring.
//
// Registers the same asset ids as the procedural ship / fleet-icon factories
// (`ship:<tier>:<faction>`, `fleetIcon:<faction>`), but each factory returns a
// clone of the loaded GLB model when available, falling back to the procedural
// placeholder when the model hasn't loaded (or failed to load).
//
// The models come in two sets: the fleet markers, which the map shows, and the
// ships, which only a battle needs. Each set is fetched on its own.
//
// Load ordering contract: GLB parsing is async (GLTFLoader) but the render
// loader (src/render/loader.ts) caches the FIRST factory result per id
// forever. So a set MUST be loaded before any loadShipSync/loadGroupSync asks
// for one of its models, else the procedural fallback gets cached permanently.
// The game waits for `loadModels('markers')` before it builds the map and for
// `loadModels('ships')` before it draws a battle (see src/app/). In headless
// tests no preload runs, so factories return the procedural fallback — keeping
// the registry ids + Group shape identical.
//
// Determinism: render-only module, excluded from the sim hash.

import { Color, Mesh, MeshStandardMaterial, type Group } from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

import { MODEL_TINT } from '@content/sideColors';
import { disposeObject3D } from '../dispose';
import { registerAsset } from '../registry';
import { publicUrl } from '../url';
import { SHIP_MODEL_CONFIGS, type ModelSet, type ShipModelConfig } from './modelConfig';
import { flattenModel } from './normalize';

// assetId -> flattened, instancer-ready Group. Populated by loadModels.
const modelStore = new Map<string, Group>();

// The download of each set, so that several callers share one. Forgotten when it
// fails, so that the next call tries again.
const downloads = new Map<ModelSet, Promise<void>>();
// The sets that may be drawn: loaded, or given up on by `preloadShipModels`.
const ready = new Set<ModelSet>();

// Registers GLB-backed factories for every ship + fleet-icon slot. Call this
// from registerAllAssets INSTEAD of registerShipAssets + registerFleetIconAssets
// (registering both would trip registerAsset's duplicate-id guard).
export function registerShipModelFactories(): void {
  for (const cfg of SHIP_MODEL_CONFIGS) {
    registerAsset(cfg.assetId, () => {
      const model = modelStore.get(cfg.assetId);
      // clone(true) shares geometry + material with the modelStore source; the
      // render loader caches this clone and instancedShip borrows its
      // geometry/material. The source stays the disposal owner (see
      // disposeShipModels).
      if (model) return model.clone(true);
      return cfg.fallback();
    });
  }
}

// Fetches and prepares one set. Idempotent and concurrency-safe. Rejects when a
// model can't be loaded; the ones that did load are kept for the next try.
export function loadModels(set: ModelSet): Promise<void> {
  let download = downloads.get(set);
  if (download === undefined) {
    download = fetchModels(SHIP_MODEL_CONFIGS.filter((cfg) => cfg.set === set)).then(
      () => void ready.add(set),
      (err: unknown) => {
        downloads.delete(set);
        throw err;
      },
    );
    downloads.set(set, download);
  }
  return download;
}

// Draco geometry decompression. The decoder (wasm + glue) is self-hosted
// under public/draco/ — first-party, works offline, and version-matched to
// our three install (no gstatic CDN dependency). It is only fetched when a model
// actually declares KHR_draco_mesh_compression. Both sets share it, so that it is
// fetched once.
let unpacker: DRACOLoader | null = null;
let unpackerUsers = 0;

function takeUnpacker(): DRACOLoader {
  if (unpacker === null) {
    unpacker = new DRACOLoader();
    unpacker.setDecoderPath(publicUrl('draco/'));
  }
  unpackerUsers++;
  return unpacker;
}

// Frees the worker pool / wasm module once every model is unpacked. Also after a
// failure: a decoder that couldn't be fetched is remembered by its loader, so the
// next try needs a new one.
function returnUnpacker(failed: boolean): void {
  unpackerUsers--;
  if (unpackerUsers > 0) return;
  if (!failed && modelStore.size < SHIP_MODEL_CONFIGS.length) return;
  unpacker?.dispose();
  unpacker = null;
}

async function fetchModels(configs: readonly ShipModelConfig[]): Promise<void> {
  const loader = new GLTFLoader();
  loader.setDRACOLoader(takeUnpacker());
  // Dedupe by address, so that slots that share a file fetch it once.
  const rawByFile = new Map<string, ReturnType<typeof loader.loadAsync>>();
  const results = await Promise.allSettled(
    configs
      .filter((cfg) => !modelStore.has(cfg.assetId))
      .map(async (cfg) => {
        let raw = rawByFile.get(cfg.file);
        if (!raw) {
          raw = loader.loadAsync(cfg.file);
          rawByFile.set(cfg.file, raw);
        }
        const gltf = await raw;
        const model = flattenModel(gltf.scene);
        // The authored hulls are all the same glossy grey. Restrained warm/cool
        // alloys make faction silhouettes readable and diffuse detail survives
        // the dark battle environment. Every flattened model owns its materials.
        model.traverse((obj) => {
          if (!(obj instanceof Mesh)) return;
          const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const material of materials) {
            if (!(material instanceof MeshStandardMaterial)) continue;
            material.color.multiply(new Color(MODEL_TINT[cfg.faction]));
            material.metalness = Math.min(material.metalness, 0.62);
            material.roughness = Math.max(material.roughness, 0.46);
          }
        });
        modelStore.set(cfg.assetId, model);
      }),
  );
  // Flattening cloned geometry/materials, so source GLTF CPU buffers can go.
  for (const raw of await Promise.allSettled(rawByFile.values())) {
    if (raw.status === 'fulfilled') disposeObject3D(raw.value.scene);
  }
  const failed = results.find((result) => result.status === 'rejected');
  returnUnpacker(failed !== undefined);
  if (failed !== undefined) throw failed.reason;
}

// Loads both sets and never rejects: a model that can't be loaded is replaced by
// its procedural placeholder. For the developer scenes, which show everything.
export async function preloadShipModels(): Promise<void> {
  const sets: readonly ModelSet[] = ['markers', 'ships'];
  await Promise.all(
    sets.map((set) =>
      loadModels(set).catch((err: unknown) => {
        console.warn(`[shipModels] some ${set} failed to load; using the simple shapes`, err);
        ready.add(set);
      }),
    ),
  );
}

// Frees the modelStore source Groups (geometry + GLB materials/textures). The
// render loader's cached clones share these GPU buffers, so call this AFTER
// loader.disposeAll() at teardown — three's dispose is a no-op on an
// already-freed resource.
export function disposeShipModels(): void {
  for (const group of modelStore.values()) disposeObject3D(group, { textures: true });
  modelStore.clear();
  downloads.clear();
  ready.clear();
}

// Sync check for render callbacks that can't await: may this set be drawn? The
// loader caches the first result, so pulling a procedural fallback before the
// GLBs land would pin it permanently.
export function modelsReady(set: ModelSet): boolean {
  return ready.has(set);
}
