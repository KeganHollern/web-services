// Galaxy-init handshake — the host transfers the AUTHORITATIVE starting
// `GalaxyState` (plus any mid-fight saved battles) to the guest over the
// fresh data channel, before either side constructs its Session.
//
// Why a transfer instead of "both sides seed identically":
//   - It is the only way MP-from-a-loaded-save can work at all — the save
//     lives in the HOST's IndexedDB; the guest has nothing to load.
//   - It also removes the new-game fragility where both clients must seed
//     from a shared default constant: the host seeds (or loads) once and
//     ships the result, so the lockstep precondition ("bit-identical
//     starting state") holds by construction rather than by convention.
//
// Wire shape: the serialized `{ galaxy, activeBattles }` JSON is split into
// CHUNKS (`{ gi: <version>, seq, total, data }`, each itself JSON over the reliable
// ordered channel). Chunking matters: a long campaign save can exceed the
// single-message SCTP limits some browser pairs negotiate (~256 KB), while
// 48 KB chunks are universally safe. The frames share the channel with the
// RTT probe and (later) lockstep packets — every consumer ignores shapes it
// doesn't own (the Scheduler drops frames without a top-level `tick`; the
// probe ignores frames without `rtt`; this module ignores frames without
// `gi`).
//
// `net/` is OUTSIDE the determinism boundary (signaling.md): the receive timeout
// uses injectable wall-clock timers.

import type { GalaxyState } from '@core/types';
import type { SavedBattle } from '@persistence/index';
import type { Peer } from '@session/peer';

export type GalaxyInitPayload = {
  readonly galaxy: GalaxyState;
  readonly activeBattles: readonly SavedBattle[];
};

// 48 KB of serialized JSON per frame — safely under every browser pair's
// negotiated SCTP message ceiling.
export const GALAXY_INIT_CHUNK_CHARS = 48_000;

// Schema tag — bump on incompatible payload changes so a mismatched build
// pair fails loud instead of desyncing.
export const GALAXY_INIT_VERSION = 2;

type GalaxyInitFrame = {
  readonly gi: number;
  readonly seq: number;
  readonly total: number;
  readonly data: string;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function parseFrame(bytes: Uint8Array): GalaxyInitFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null; // not ours (probe frame, lockstep packet, garbage)
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const f = parsed as Partial<GalaxyInitFrame>;
  if (
    f.gi !== GALAXY_INIT_VERSION ||
    typeof f.seq !== 'number' ||
    typeof f.total !== 'number' ||
    typeof f.data !== 'string'
  ) {
    return null;
  }
  return f as GalaxyInitFrame;
}

/**
 * Serialize and send the starting state to the far end. Synchronous — the
 * reliable ordered channel guarantees delivery and order; chunk frames
 * simply queue.
 */
export function sendGalaxyInit(peer: Peer, payload: GalaxyInitPayload): void {
  const json = JSON.stringify(payload);
  const total = Math.max(1, Math.ceil(json.length / GALAXY_INIT_CHUNK_CHARS));
  for (let seq = 0; seq < total; seq++) {
    const frame: GalaxyInitFrame = {
      gi: GALAXY_INIT_VERSION,
      seq,
      total,
      data: json.slice(seq * GALAXY_INIT_CHUNK_CHARS, (seq + 1) * GALAXY_INIT_CHUNK_CHARS),
    };
    peer.send(encoder.encode(JSON.stringify(frame)));
  }
}

export type ReceiveGalaxyInitOptions = {
  /** Overall deadline. Default 30 s — covers a slow host still loading. */
  readonly timeoutMs?: number;
  /** Injectable timer pair for tests. */
  readonly setTimer?: (cb: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
};

/**
 * Await the host's starting state. Subscribe BEFORE the host could start
 * sending (i.e. first thing after connect resolves). Rejects on timeout,
 * malformed payload, or the peer closing first. Ignores every frame shape
 * it doesn't own, so it coexists with the RTT probe on the same channel.
 */
export function receiveGalaxyInit(
  peer: Peer,
  opts: ReceiveGalaxyInitOptions = {},
): Promise<GalaxyInitPayload> {
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const setTimer = opts.setTimer ?? ((cb: () => void, ms: number): unknown => setTimeout(cb, ms));
  const clearTimer = opts.clearTimer ?? ((h: unknown): void => clearTimeout(h as number));

  return new Promise<GalaxyInitPayload>((resolve, reject) => {
    const chunks = new Map<number, string>();
    let expectedTotal: number | null = null;
    let settled = false;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      unsubMessage();
      unsubClose();
      clearTimer(timer);
      fn();
    };

    const unsubMessage = peer.onMessage((bytes) => {
      const frame = parseFrame(bytes);
      if (frame === null) return;
      if (expectedTotal === null) expectedTotal = frame.total;
      if (frame.total !== expectedTotal) {
        settle(() => reject(new Error('galaxy-init: inconsistent chunk totals')));
        return;
      }
      chunks.set(frame.seq, frame.data);
      if (chunks.size < expectedTotal) return;
      let json = '';
      for (let seq = 0; seq < expectedTotal; seq++) {
        const part = chunks.get(seq);
        if (part === undefined) return; // duplicate seq filled the count; keep waiting
        json += part;
      }
      try {
        const payload = JSON.parse(json) as GalaxyInitPayload;
        if (payload === null || typeof payload !== 'object' || payload.galaxy === undefined) {
          throw new Error('missing galaxy field');
        }
        settle(() => resolve(payload));
      } catch (e) {
        settle(() => reject(new Error(`galaxy-init: malformed payload: ${String(e)}`)));
      }
    });

    const unsubClose = peer.onClose(() => {
      settle(() => reject(new Error('galaxy-init: peer closed before the transfer completed')));
    });

    const timer = setTimer(() => {
      settle(() => reject(new Error(`galaxy-init: timed out after ${timeoutMs}ms`)));
    }, timeoutMs);
  });
}
