// PBR material library. All factories return fresh material instances —
// callers own the disposal. Colors are sRGB literals; with the renderer's
// outputColorSpace = SRGBColorSpace and ACESFilmicToneMapping, Three's
// default ColorManagement converts these into linear-space lighting math
// automatically — no per-material flag to set.

import {
  AdditiveBlending,
  Color,
  MeshBasicMaterial,
  MeshStandardMaterial,
} from 'three';

export function createShipHullMaterial(): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color: new Color(0x8a92a3),
    metalness: 0.65,
    roughness: 0.42,
  });
}

// Weapons should pop regardless of scene lighting. MeshBasicMaterial bypasses
// the lighting pipeline entirely; toneMapped:true keeps it inside ACES so a
// vivid muzzle flash never clips to white.
export function createWeaponEmissiveMaterial(color = 0xff5533): MeshBasicMaterial {
  return new MeshBasicMaterial({
    color: new Color(color),
    toneMapped: true,
  });
}

export function createPlanetSurfaceMaterial(color = 0x4a6e8a): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color: new Color(color),
    metalness: 0.04,
    roughness: 0.88,
  });
}

// A lane is a thin cylinder Mesh, not a LineSegments — WebGL line width
// is hardware-capped at 1px on most desktop platforms, so a true thicker
// line needs either Line2 (with resize wiring for the LineMaterial.resolution)
// or just a triangulated tube. The tube is the simpler shape and lets the
// lane read as a real 3D thread.
//
// The lane reads as two coaxial cylinders: a near-opaque bright core
// (`createHyperlaneMaterial`) plus a wider, faint additive halo
// (`createHyperlaneGlowMaterial`) so routes stay legible against the disc.
// Vivid sky-cyan — saturated enough (distinct hue, not just brighter) to read
// as a lane where it crosses the pale blue-white spiral arms, not only over the
// dark void.
export function createHyperlaneMaterial(color = 0x4ec8ff): MeshBasicMaterial {
  return new MeshBasicMaterial({
    color: new Color(color),
    transparent: true,
    opacity: 0.95,
    toneMapped: true,
  });
}

// Soft outer glow for the lane — a wider, low-opacity cylinder that
// composites additively so it reads as a halo bleeding off the bright core
// rather than a second solid tube. Same default tint as the core.
export function createHyperlaneGlowMaterial(color = 0x4ec8ff): MeshBasicMaterial {
  return new MeshBasicMaterial({
    color: new Color(color),
    transparent: true,
    opacity: 0.3,
    blending: AdditiveBlending,
    depthWrite: false,
    toneMapped: true,
  });
}
