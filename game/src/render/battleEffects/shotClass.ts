// Which class fired a shot. A shot doesn't say so, but its blast radius does:
// every class has its own (`core/balance.ts`).

import { weaponFor } from '@core/balance';
import type { ShipClassId } from '@core/types';

const BY_BLAST: ReadonlyMap<number, ShipClassId> = new Map(
  (['destroyer', 'cruiser', 'frigate'] as const).map((c) => [weaponFor(c).splashRadius, c]),
);

export function shotClass(shot: { readonly splashRadius: number }): ShipClassId {
  return BY_BLAST.get(shot.splashRadius) ?? 'frigate';
}
