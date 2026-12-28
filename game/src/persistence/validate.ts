// What a stored save must look like before the game touches it: the version it
// was written with, then its shape (persistence.md).
//
// A save with another version is refused, never converted: its ids may mean
// nothing to this build. It stays in its slot until the player deletes it.
// Pure — no DOM / three / miniplex / wall-clock.

import type { GalaxyState } from '@core/types';

import { CURRENT_SAVE_VERSION, type LoadError, type SavedGame } from './types';

type Dict = Record<string, unknown>;

function isObject(v: unknown): v is Dict {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Why a save with this version can't be loaded, or `null` if it can. A save
 * without a version is older than the first one that had any.
 */
export function saveVersionProblem(version: unknown): 'version-too-old' | 'version-too-new' | null {
  if (version === CURRENT_SAVE_VERSION) return null;
  return typeof version === 'number' && version > CURRENT_SAVE_VERSION
    ? 'version-too-new'
    : 'version-too-old';
}

// -----------------------------------------------------------------------------
// Version, then shape
// -----------------------------------------------------------------------------

export type ValidateResult =
  | { readonly ok: true; readonly save: SavedGame }
  | { readonly ok: false; readonly error: LoadError };

function corrupt(detail: string): { readonly ok: false; readonly error: LoadError } {
  return { ok: false, error: { kind: 'corrupt', detail } };
}

/**
 * Defensively validate a parsed envelope. Another version is reported first,
 * because nothing else can be expected to fit then. Any further mismatch is
 * `corrupt` (persistence.md): the envelope is missing required fields, the
 * payload is not a `GalaxyState`, the redundant `savedAtTick` disagrees with
 * `payload.tick`, or a `SavedBattle.battleSeed` does not match its
 * `Encounter.battleSeed`.
 */
export function validateSavedGame(raw: unknown): ValidateResult {
  if (!isObject(raw)) return corrupt('envelope is not an object');
  const problem = saveVersionProblem(raw.version);
  if (problem !== null) {
    return { ok: false, error: { kind: problem, detail: `version ${String(raw.version)}` } };
  }
  if (typeof raw.savedAtTick !== 'number') return corrupt('missing savedAtTick');
  if (typeof raw.savedAtMs !== 'number') return corrupt('missing savedAtMs');
  if (typeof raw.hostFactionId !== 'string') return corrupt('missing hostFactionId');
  if (
    raw.spDifficulty !== undefined &&
    raw.spDifficulty !== 'easy' &&
    raw.spDifficulty !== 'normal' &&
    raw.spDifficulty !== 'hard'
  ) {
    return corrupt('invalid single-player difficulty');
  }
  if (!Array.isArray(raw.activeBattles)) return corrupt('activeBattles is not an array');
  if (!isGalaxyState(raw.payload)) return corrupt('payload is not a GalaxyState');

  // savedAtTick is redundant with payload.tick by design (persistence.md);
  // the redundancy is a cheap corrupt detector.
  if (raw.savedAtTick !== raw.payload.tick) {
    return corrupt(`savedAtTick ${raw.savedAtTick} !== payload.tick ${raw.payload.tick}`);
  }

  const seedError = validateBattleSeeds(raw.activeBattles, raw.payload);
  if (seedError !== null) return { ok: false, error: seedError };

  return { ok: true, save: raw as unknown as SavedGame };
}

// Minimal structural check — enough to reject a truncated / wrong-shaped
// payload without re-deriving every reducer's invariants (those are the sim's
// job, not the loader's).
function isGalaxyState(v: unknown): v is GalaxyState {
  return (
    isObject(v) &&
    typeof v.tick === 'number' &&
    typeof v.rngSeed === 'number' &&
    typeof v.era === 'string' &&
    typeof v.victoryRule === 'string' &&
    Array.isArray(v.factions) &&
    Array.isArray(v.planets) &&
    Array.isArray(v.fleets) &&
    Array.isArray(v.hyperlanes) &&
    Array.isArray(v.encounters) &&
    isObject(v.techState)
  );
}

// Each SavedBattle must correspond to a row in payload.encounters with a
// matching battleSeed (persistence.md — recorded twice so drift is
// detectable).
function validateBattleSeeds(battles: readonly unknown[], payload: GalaxyState): LoadError | null {
  const encounterSeed = new Map<string, number>();
  for (const enc of payload.encounters) {
    encounterSeed.set(enc.id, enc.battleSeed);
  }
  for (const b of battles) {
    if (!isObject(b) || typeof b.encounterId !== 'string' || typeof b.battleSeed !== 'number') {
      return { kind: 'corrupt', detail: 'malformed SavedBattle' };
    }
    const known = encounterSeed.get(b.encounterId);
    if (known === undefined) {
      return {
        kind: 'corrupt',
        detail: `SavedBattle '${b.encounterId}' has no matching encounter`,
      };
    }
    if (known !== b.battleSeed) {
      return {
        kind: 'corrupt',
        detail: `SavedBattle '${b.encounterId}' battleSeed ${b.battleSeed} !== encounter ${known}`,
      };
    }
  }
  return null;
}
