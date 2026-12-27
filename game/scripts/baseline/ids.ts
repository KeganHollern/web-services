// Side ids, and how the baseline sees through them.
//
// The side ids are part of fleet, ship and build-order ids
// (`fleet-charter-home`, `ship-ai-charter-build-t20-3`), so renaming a side
// changes every hash. A neutral fingerprint is the normal hash taken after each
// side id has been swapped for a placeholder. Same game, other ids: same
// neutral fingerprint.

export type SideIds = { readonly a: string; readonly b: string };

/** The ids in the saved results and replays. Change only together with new recordings. */
export const RECORDED_SIDES: SideIds = { a: 'charter', b: 'marshalate' };

/** The ids the code uses now. A rename changes this line and nothing else here. */
export const CURRENT_SIDES: SideIds = { a: 'charter', b: 'marshalate' };

export const NEUTRAL_SIDES: SideIds = { a: 'side-a', b: 'side-b' };

// Words that already occur in fleet, ship, order and lane ids. A side called
// one of these could not be told apart from the rest of the id.
const RESERVED = new Set(
  (
    'ai local human fleet ship home picket build split deploy frigate cruiser destroyer ' +
    'planet system sys lane encounter tick side a b vs'
  ).split(' '),
);

export function assertUsableSides(sides: SideIds): void {
  for (const id of [sides.a, sides.b]) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) throw new Error(`side id '${id}' must be one word`);
    if (RESERVED.has(id)) throw new Error(`side id '${id}' already occurs inside other ids`);
  }
  if (sides.a === sides.b) throw new Error('the two side ids must differ');
}

/** Swap whole-word side ids inside one string, both at once. */
export function renameText(text: string, from: SideIds, to: SideIds): string {
  const pattern = new RegExp(`(?<![A-Za-z0-9_])(?:${from.a}|${from.b})(?![A-Za-z0-9_])`, 'g');
  return text.replace(pattern, (id) => (id === from.a ? to.a : to.b));
}

/** Swap side ids in every string and every key of a plain value. */
export function renameDeep<T>(value: T, from: SideIds, to: SideIds): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return renameText(v, from, to);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v).map(([key, inner]) => [renameText(key, from, to), walk(inner)]),
      );
    }
    return v;
  };
  return walk(value) as T;
}
