// Apart from bootstrap.ts because the menu needs it too, and the menu must not bring the scenarios and
// the Session into the first download.

import { findEra, otherFactionId } from '@core/eras';
import type { EraId, FactionId } from '@core/types';

/**
 * The auto-assigned guest faction for an era + host pick: a Charter host gets a
 * Marshalate guest, and vice versa. Computed at the boundary, never chosen.
 *
 * @throws if the era is not in this build's registry, or `hostFactionId` is
 *   not one of its (exactly two, v1) factions.
 */
export function computeGuestFaction(era: EraId, hostFactionId: FactionId): FactionId {
  const def = findEra(era);
  if (def === undefined) {
    throw new Error(`computeGuestFaction: era '${era}' is not in the current build's registry`);
  }
  return otherFactionId(def, hostFactionId);
}
