// `time-control` reducer.
//
// Per docs/galaxy-commands.md: a `TimeControlCommand` carries a
// player-facing mode (`pause / 1× / 2× / 4×`) that maps onto the clock's
// `SpeedMultiplier`. The reducer does **not** mutate `GalaxyState` — the
// multiplier lives on `core/clock.ts`, not in the sim snapshot — but it
// is part of the per-tick reducer pass so that:
//
//   - Every peer's lockstep gate applies the same mode change at the
//     same committed tick (deterministic across the session).
//   - The change is ordered after every other command
//     (galaxy-commands.md), so no in-flight build / route / deploy
//     interleaves a clock swap.
//
// The reducer's output is the **last applied multiplier this tick** (or
// `null` when no `time-control` command was applied), surfaced on
// `GalaxyTickResult.appliedTimeMultiplier`. The host's tick callback
// reads that field and calls `clock.setMultiplier(...)`. Same input ⇒
// same output, so every peer's clock converges identically.
//
// **Authority**: host-only, gate-locally enforced. The non-host UI never
// calls `Session.submit` for `time-control`, but the reducer keeps a
// defensive assertion: any `time-control` command with `peerId !==
// hostPeerId` is dropped with a `'not-host'` trace entry. A `null`
// `hostPeerId` (e.g. a pre-bootstrap test fixture) drops every
// `time-control` command — fail-closed rather than fail-open.
//
// **Last-applied wins**: two `time-control` commands in the same
// flattened command list resolve under `(peerId asc, cmd-idx asc)`
// order; the reducer walks them in that order and the last one whose
// peerId-check passes is the multiplier that gets applied. The doc's
// invariant: only the host can submit, but the reducer doesn't assume
// that — it walks the full list defensively.
//
// **Pause vs lockstep**: `pause` halts the wall-clock-driven tick
// scheduler (`clock.setMultiplier(0)`) but **does not** affect the
// lockstep gate. Once unpaused, queued commands tick out normally. The
// Session's `submit` keeps appending commands to its `localPending`
// accumulator while paused — no broadcast happens (clock isn't firing
// per-tick callbacks), but the commands aren't lost. On resume, the next
// clock fire flushes them in one packet.
//
// **Determinism** (determinism.md): pure function. No wall-clock reads,
// no `Math.random`, no transcendentals. The mode-to-multiplier table
// below is a constant; mapping is total over `TimeControlMode`.

import type { SpeedMultiplier } from '@core/clock';

import type { CommandTraceEntry, IssuedGalaxyCommand, PeerId, TimeControlMode } from '../commands';

// Mode-to-multiplier table. The `0.2×` debug step is intentionally
// absent — `TimeControlMode` is the player-facing four-mode set, not
// the full clock multiplier domain.
const MODE_TO_MULTIPLIER: Record<TimeControlMode, SpeedMultiplier> = {
  pause: 0,
  '1x': 1,
  '2x': 2,
  '4x': 4,
};

export type ApplyTimeControlCommandsResult = {
  // The multiplier of the **last applied** `time-control` command in
  // `commands` (last-applied-wins per galaxy-commands.md). `null` means
  // no `time-control` command was applied this tick (either none were
  // issued, or every issued command was dropped by the host-only auth
  // check); the host should NOT call `clock.setMultiplier` in that
  // case.
  readonly appliedMultiplier: SpeedMultiplier | null;
  readonly trace: readonly CommandTraceEntry[];
};

/**
 * Apply every `time-control` command in `commands`, in input order
 * (which the Scheduler has already flattened in `(peerId asc, cmd-idx
 * asc)` per galaxy-commands.md).
 *
 * Pure: reads no wall-clock, no global state. The host calls this at
 * end-of-tick; the result's `appliedMultiplier` (when non-null) is the
 * value to feed into `clock.setMultiplier`.
 */
export function applyTimeControlCommands(
  commands: readonly IssuedGalaxyCommand[],
  hostPeerId: PeerId | null,
): ApplyTimeControlCommandsResult {
  if (commands.length === 0) {
    return { appliedMultiplier: null, trace: [] };
  }

  let appliedMultiplier: SpeedMultiplier | null = null;
  const trace: CommandTraceEntry[] = [];

  for (const issued of commands) {
    if (issued.command.type !== 'time-control') continue;
    if (hostPeerId === null || issued.peerId !== hostPeerId) {
      // galaxy-commands.md — defensive drop. The trace entry is
      // load-bearing: it surfaces a forked / buggy client without
      // crashing the session.
      trace.push({
        factionId: issued.factionId,
        type: 'time-control',
        outcome: 'no-op',
        reason: 'not-host',
      });
      continue;
    }
    appliedMultiplier = MODE_TO_MULTIPLIER[issued.command.payload.mode];
    trace.push({
      factionId: issued.factionId,
      type: 'time-control',
      outcome: 'applied',
    });
  }

  return { appliedMultiplier, trace };
}
