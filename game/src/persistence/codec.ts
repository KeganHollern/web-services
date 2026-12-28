// Pure save codec — builds the versioned envelope, encodes it to the stored
// record, decodes a stored blob back to a typed `LoadResult`, and derives the
// cheap-path `SlotPreview` (persistence.md).
//
// Split out of `db.ts` so the encode / validate / preview logic is
// fully Node-testable without any IndexedDB. No DOM / three / miniplex; the
// only wall-clock read (`savedAtMs`) is injected by the caller, never read
// here.

import type { EraId, FactionId, GalaxyState } from '@core/types';
import type { AiDifficultyPresetName } from '@ai/presets';

import { guestFactionForEra, slotStatus } from './support';
import {
  CURRENT_SAVE_VERSION,
  type LoadResult,
  type SavedBattle,
  type SavedGame,
  type SaveSlotId,
  type SlotPreview,
} from './types';
import { validateSavedGame } from './validate';

// -----------------------------------------------------------------------------
// Stored record shape (the on-disk value, persistence.md)
// -----------------------------------------------------------------------------

// The cheap-path index stored alongside the full JSON blob. `listSlots` reads
// ONLY this — never the payload — so listing N slots never pays for N payload
// parses (persistence.md). Derived from the same `SavedGame` as the blob, so
// it cannot drift.
export type SaveMeta = {
  readonly version: number;
  readonly savedAtTick: number;
  readonly savedAtMs: number;
  readonly era: EraId;
  readonly hostFactionId: FactionId;
  readonly guestFactionId: FactionId;
  readonly tick: number;
  readonly ownedPlanetCount: Readonly<Record<FactionId, number>>;
};

// One IDB record per slot: the small `meta` sidecar (cheap `listSlots`) plus
// the full envelope as a JSON string (`blob`). The blob is the load-time
// source of truth, and a check: `JSON.stringify` throws on BigInts and
// cycles before the write transaction opens.
export type StoredRecord = {
  readonly meta: SaveMeta;
  readonly blob: string;
};

// -----------------------------------------------------------------------------
// Owned-planet tally (preview)
// -----------------------------------------------------------------------------

/** Owned-planet count per faction (every faction gets an entry, even 0).
 *  Order-independent, so deterministic regardless of planet iteration order. */
export function ownedPlanetCount(state: GalaxyState): Record<FactionId, number> {
  const counts: Record<FactionId, number> = {};
  for (const f of state.factions) counts[f.id] = 0;
  for (const p of state.planets) {
    if (p.ownerId !== null) counts[p.ownerId] = (counts[p.ownerId] ?? 0) + 1;
  }
  return counts;
}

// -----------------------------------------------------------------------------
// Encode
// -----------------------------------------------------------------------------

/** Wrap end-of-tick sim state in the versioned envelope (persistence.md).
 *  `savedAtMs` is injected (the wall-clock read lives at the call site, never
 *  in the sim — persistence.md determinism note). */
export function buildSavedGame(
  state: GalaxyState,
  activeBattles: readonly SavedBattle[],
  hostFactionId: FactionId,
  savedAtMs: number,
  spDifficulty?: AiDifficultyPresetName,
): SavedGame {
  return {
    ...(spDifficulty === undefined ? {} : { spDifficulty }),
    version: CURRENT_SAVE_VERSION,
    savedAtTick: state.tick,
    savedAtMs,
    payload: state,
    activeBattles,
    hostFactionId,
  };
}

/** Encode an envelope to its stored record. `JSON.stringify` throws on
 *  BigInts and cycles, which `saveGame` lets reject the call before any IDB
 *  transaction opens (persistence.md). */
export function encodeStoredRecord(save: SavedGame): StoredRecord {
  const blob = JSON.stringify(save);
  return { meta: buildMeta(save), blob };
}

function buildMeta(save: SavedGame): SaveMeta {
  const era = save.payload.era;
  return {
    version: save.version,
    savedAtTick: save.savedAtTick,
    savedAtMs: save.savedAtMs,
    era,
    hostFactionId: save.hostFactionId,
    guestFactionId: guestFactionForEra(era, save.hostFactionId) ?? save.hostFactionId,
    tick: save.payload.tick,
    ownedPlanetCount: ownedPlanetCount(save.payload),
  };
}

// -----------------------------------------------------------------------------
// Decode (load path)
// -----------------------------------------------------------------------------

/**
 * Decode a stored blob to a typed `LoadResult` (persistence.md): JSON-parse →
 * version check → validate shape → era-support check. Never throws on a
 * known-bad blob.
 */
export function decodeBlob(blob: string): LoadResult {
  let raw: unknown;
  try {
    raw = JSON.parse(blob);
  } catch {
    return { ok: false, error: { kind: 'corrupt', detail: 'JSON.parse failed' } };
  }

  const validated = validateSavedGame(raw);
  if (!validated.ok) return { ok: false, error: validated.error };

  const save = validated.save;
  // Era check (persistence.md `unsupported-era`): a save whose era is not in
  // this build cannot be opened.
  if (slotStatus(save.version, save.payload.era) === 'unsupported-era') {
    return { ok: false, error: { kind: 'unsupported-era', eraId: save.payload.era } };
  }
  return { ok: true, save };
}

// -----------------------------------------------------------------------------
// Preview
// -----------------------------------------------------------------------------

/** Build a SlotPreview straight from the `meta` sidecar — the cheap path; the
 *  payload blob is never touched (persistence.md). */
export function previewFromMeta(slotId: SaveSlotId, meta: SaveMeta): SlotPreview {
  return {
    slotId,
    era: meta.era,
    hostFactionId: meta.hostFactionId,
    guestFactionId: meta.guestFactionId,
    tick: meta.tick,
    ownedPlanetCount: meta.ownedPlanetCount,
    savedAtMs: meta.savedAtMs,
    status: slotStatus(meta.version, meta.era),
  };
}
