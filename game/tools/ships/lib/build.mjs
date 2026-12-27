// Loads a design from tools/ships/designs, builds it and checks it against its limits.
import { URL } from 'node:url';

import { measureGlb } from './inspect.mjs';
import { shipToGlb } from './glb.mjs';

/** Sizes are in authored units (the battle shows them at 0.4x). */
export const LIMITS = {
  all: { triangles: 25000, kb: 60, materials: 2 },
  frigate: { length: [35, 95] },
  cruiser: { length: [100, 160] },
  destroyer: { length: [150, 210] },
};

export async function loadDesign(name) {
  return (await import(new URL(`../designs/${name}.mjs`, import.meta.url))).default;
}

export async function buildShip(name, variant) {
  const design = await loadDesign(name);
  const make = variant ? design.variants[variant] : design.build;
  if (!make) throw new Error(`${name} has no ${variant ? `variant "${variant}"` : 'build()'}`);
  const glb = await shipToGlb(make(), design.export);
  const report = await measureGlb(glb);
  return { design, glb, report, problems: variant ? [] : check(design, report) };
}

function check(design, r) {
  const limits = { ...LIMITS.all, ...LIMITS[design.class], ...design.limits };
  const problems = [];
  const over = (what, value, max) =>
    value > max && problems.push(`${what}: ${value} is over the limit of ${max}`);
  over('triangles', r.triangles, limits.triangles);
  over('size in KB', Number(r.kb.toFixed(1)), limits.kb);
  over('materials', r.materials.length, limits.materials);
  if (!limits.length)
    problems.push(`class "${design.class}" is not one of frigate, cruiser, destroyer`);
  else if (r.hullSize[2] < limits.length[0] || r.hullSize[2] > limits.length[1])
    problems.push(
      `length: ${r.hullSize[2].toFixed(1)} is outside ${limits.length.join(' to ')} for a ${design.class}`,
    );
  if (r.hullSize[0] > r.hullSize[2])
    problems.push('the ship is wider than it is long: is the nose really at -Z?');
  if (r.hullCentre.some((v) => Math.abs(v) > 0.5))
    problems.push(`the hull is not centred: ${r.hullCentre.map((v) => v.toFixed(1)).join(', ')}`);
  return problems;
}

export const summary = (r) => {
  const f = (v) => v.toFixed(1);
  return `${r.triangles} triangles, ${r.vertices} vertices, ${r.materials.length} materials (${r.materials.join(', ')}), ${f(r.kb)} KB, ${f(r.hullSize[0])} wide x ${f(r.hullSize[1])} high x ${f(r.hullSize[2])} long`;
};
