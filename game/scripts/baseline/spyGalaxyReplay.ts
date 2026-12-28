// Stands in for `@galaxy/replay` inside tests/replay/galaxyReplayVehicles.ts
// (see `spyOnReplays` in bundle.ts): same hashes, and the neutral one beside each.

import type { TickHash } from '@core/replay/hash';
import { hashGalaxyState as real } from '@galaxy/replay';

import { neutralState } from './match';
import { CURRENT_SIDES, type SideIds } from './ids';

export * from '@galaxy/replay';

const neutral = new WeakMap<TickHash, string>();
let sides: SideIds = CURRENT_SIDES;

export function setSides(next: SideIds): void {
  sides = next;
}

export function neutralHashOf(hash: TickHash): string {
  const found = neutral.get(hash);
  if (found === undefined) throw new Error('this hash was not made through the spy');
  return found;
}

export const hashGalaxyState: typeof real = (tick, snapshot, ctx) => {
  const hash = real(tick, snapshot, ctx);
  neutral.set(hash, real(tick, neutralState(snapshot, sides), ctx).hash);
  return hash;
};
