// Pure fleetId + owner → display-name derivation, so the UI shows a name instead
// of the raw synthetic id (`peer-A-fleet-0`). The words are per side, in
// `src/content/text/fleet-names.ts`. Same fleet ⇒ same name, always; no state, no
// RNG, no wall-clock — so every peer renders the same name for the same fleet,
// and re-renders stay stable.
//
// This is PRESENTATION ONLY. The name is never stored on the `Fleet` sim type
// and never enters `GalaxyState`, so the determinism canary and save fixtures
// are untouched — derive it at render time from the (already deterministic)
// fleet id. Fleet ids are stable for a fleet's lifetime; split mints a fresh id
// (→ fresh name) and merge keeps the survivor's id (→ keeps its name), which is
// the intuitive behaviour. A fleet never changes owner.
//
// Algorithm: FNV-1a 32-bit hash mod (|officers| × |ordinals|), then split the
// combined index across the two word lists. Same hash shape as
// `galaxy/systemBackground.ts` and `core/seedBattle.ts` so reviewers audit one
// hash implementation, not three.

import type { FactionId } from '@core/types';
import { FLEET_NAMES, type FleetNameText } from '@content/text/fleet-names';

const FNV_OFFSET_BASIS = 2166136261;
const FNV_PRIME = 16777619;

function fnv1aHash(input: string): number {
  let hash = FNV_OFFSET_BASIS >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

/** The words of a side. Unknown owners only exist in tests; they get the Charter's. */
function wordsOf(ownerId: FactionId): FleetNameText {
  return ownerId === 'marshalate' ? FLEET_NAMES.marshalate : FLEET_NAMES.charter;
}

/**
 * Deterministic display name for a fleet, derived purely from its stable id and
 * its owner. Presentation only — never persisted on sim state.
 */
export function fleetDisplayName(fleetId: string, ownerId: FactionId): string {
  const { officers, ordinals, name } = wordsOf(ownerId);
  const index = fnv1aHash(fleetId) % (officers.length * ordinals.length);
  return name({
    officer: officers[index % officers.length],
    ordinal: ordinals[Math.floor(index / officers.length) % ordinals.length],
  });
}
