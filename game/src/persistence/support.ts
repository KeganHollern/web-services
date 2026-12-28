// Can-this-build-load-it verdicts shared by the lobby surface (`index.ts`) and
// the idb-backed engine (`db.ts`). Pure data lookups over the era registry — no
// DOM / three / miniplex.

import { findEra, otherFactionId } from '@core/eras';
import type { EraId, FactionId } from '@core/types';

import type { SlotStatus } from './types';
import { saveVersionProblem } from './validate';

/**
 * Whether the current build can load a save with this version and era, and if
 * not, why (lobby.md / persistence.md). The version comes first: an older
 * save's era id may simply have another name now. `loadGame` returns the
 * matching typed error; the SlotPicker disables the row and shows the reason.
 */
export function slotStatus(version: number, era: EraId): SlotStatus {
  const problem = saveVersionProblem(version);
  if (problem !== null) return problem;
  return findEra(era) === undefined ? 'unsupported-era' : 'available';
}

/**
 * The other faction in the era's two-faction roster — the guest faction shown
 * alongside the host on a slot row (lobby.md). Returns `undefined` rather than
 * throwing when the era is unknown to this build or is not a two-faction pack,
 * so an unsupported-era row stays renderable (its `guestFactionId` column just
 * falls back to the host).
 */
export function guestFactionForEra(era: EraId, hostFactionId: FactionId): FactionId | undefined {
  const def = findEra(era);
  if (def === undefined) return undefined;
  try {
    return otherFactionId(def, hostFactionId);
  } catch {
    return undefined;
  }
}
