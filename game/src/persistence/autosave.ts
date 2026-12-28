// Autosave subscriber (persistence.md).
//
// Listens on the galaxy mitt bus and writes the current sim state to the single
// reserved `'autosave'` slot on three significant events (persistence.md, Saving
// by itself):
//
//   - `era-started`     — a new conquest begins (or a resumed load starts).
//   - `battle-ended`    — a `BattleResult` folded back into the galaxy.
//   - `faction-eliminated` — a faction lost its last system.
//
// Debounce: a burst of triggers within `debounceMs` collapses to ONE save. This
// is a TRAILING-edge debounce — each event cancels the in-flight timer and
// restarts it, so the save fires `debounceMs` after the LAST event and reads
// state lazily at that point: earlier triggers are dropped, the latest state
// wins.
//
// This subscriber lives OUTSIDE the sim (determinism.md): it reacts to bus events
// but never feeds back into the reducer, so its wall-clock `setTimeout` and its
// `saveGame` I/O are not part of the per-tick state hash. That is precisely why
// it may use the wall clock where the sim may not — `persistence/` is not a sim
// directory.
//
// Fire-and-forget: the debounced save is never awaited, so it never blocks the
// sim; a write failure is logged, not surfaced (a player-visible toast-on-failure
// is post-v1 polish).
//
// Win-condition halt (BUGFIX): on `game-victory` the subscriber LATCHES off —
// it cancels any in-flight debounced save and ignores every later trigger for
// the rest of this session. This guarantees the last autosave always predates
// the win. Two facts make the halt necessary rather than cosmetic:
//   1. The winning tick emits BOTH `faction-eliminated` (the loser's last
//      planet) AND `game-victory`. The elimination would otherwise arm a save
//      capturing the already-decided galaxy.
//   2. `flush` reads state LAZILY (line below), so even a save armed by an
//      EARLIER trigger would, if it fired after the win, snapshot the post-win
//      galaxy. Cancelling on victory is the only way to keep the slot pre-win.
// Loading a post-win autosave is unrecoverable: `detectVictory` only fires on
// ownership *transitions*, so a resumed already-won galaxy never re-emits
// `game-victory` and the game runs on with nothing to end it. The latch is
// per-subscriber and resets naturally — return-to-lobby disposes this
// subscriber and a fresh one (gameOver = false) is created on the next
// new-game or resumed load.
//
// The debounce uses a wall-clock `setTimeout`: the subscriber lives outside the
// sim, so it may.

import type { Emitter } from 'mitt';

import type { FactionId, GalaxyState } from '@core/types';
import type { GalaxyEvents } from '@galaxy/bus';

import { saveGame as defaultSaveGame } from './db';
import { RESERVED_AUTOSAVE_SLOT, type SavedBattle } from './types';

// The default quiet window (ms) a burst of triggers collapses into. ~1s —
// comfortably longer than a tick (33 ms) yet short enough that the autosave
// reflects the triggering event near-instantly.
export const AUTOSAVE_DEBOUNCE_MS = 1000;

// The persistence write the subscriber drives. Matches `@persistence/db`'s
// `saveGame` so production needs no plumbing; tests inject a spy.
export type AutosaveWrite = (
  slot: string,
  state: GalaxyState,
  activeBattles: readonly SavedBattle[],
  hostFactionId: FactionId,
) => Promise<void>;

export type AutosaveDeps = {
  // The galaxy event bus to subscribe to (the `galaxyBus` singleton in
  // production; a fresh `mitt()` in tests).
  readonly bus: Emitter<GalaxyEvents>;
  // Snapshot accessor — read LAZILY at flush time so the debounced save always
  // captures the latest committed galaxy, not the state at trigger time.
  readonly getGalaxy: () => GalaxyState;
  // The host's faction id, stamped into the envelope (lobby.md).
  readonly hostFactionId: FactionId;
  // Active battle snapshots to persist alongside the galaxy. Read lazily at
  // flush time. Defaults to none, for tests; the game passes `battleCodec.ts`
  // snapshots.
  readonly getActiveBattles?: () => readonly SavedBattle[];
  // The persistence write. Defaults to `@persistence/db`'s `saveGame`.
  readonly saveGame?: AutosaveWrite;
  // Debounce window (ms). Defaults to `AUTOSAVE_DEBOUNCE_MS`.
  readonly debounceMs?: number;
  // Timer seam — tests inject a synchronous fake so the debounce runs without
  // real wall-clock. Defaults to `globalThis.setTimeout` / `clearTimeout`.
  readonly setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  readonly clearTimeoutFn?: (handle: unknown) => void;
};

export type AutosaveSubscription = {
  // Detach the bus listeners and cancel any pending debounced save. Idempotent.
  readonly dispose: () => void;
  // Write the autosave slot NOW, bypassing the debounce (and cancelling any
  // in-flight timer — the immediate write reads the same latest state a
  // pending flush would have). Respects the game-over latch: a post-win
  // flushNow is a no-op for the same reason post-win triggers are. Used by
  // the MP connection-lost path, where the session is already dead and there
  // is no later event to debounce against.
  readonly flushNow: () => void;
};

/**
 * Subscribe an autosave writer to the galaxy bus (persistence.md). Returns
 * a handle whose `dispose()` detaches the listeners and cancels any pending
 * save — call it from the session teardown (return-to-lobby).
 */
export function createAutosaveSubscriber(deps: AutosaveDeps): AutosaveSubscription {
  const {
    bus,
    getGalaxy,
    hostFactionId,
    getActiveBattles,
    saveGame = defaultSaveGame,
    debounceMs = AUTOSAVE_DEBOUNCE_MS,
  } = deps;
  const setTimeoutFn =
    deps.setTimeoutFn ?? ((fn: () => void, ms: number): unknown => globalThis.setTimeout(fn, ms));
  const clearTimeoutFn =
    deps.clearTimeoutFn ??
    ((handle: unknown): void =>
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>));

  // Handle of the in-flight debounce timer, or null when idle.
  let pending: unknown = null;
  // Latched true on `game-victory`. Once set, `schedule` is a no-op so no
  // trigger can ever arm a post-win save (see "Win-condition halt" above).
  let gameOver = false;

  // Fire-and-forget the save with the LATEST state. Failures are logged, never
  // thrown — the subscriber must not break the bus fan-out (persistence.md).
  const flush = (): void => {
    pending = null;
    const galaxy = getGalaxy();
    const activeBattles = getActiveBattles?.() ?? [];
    void saveGame(RESERVED_AUTOSAVE_SLOT, galaxy, activeBattles, hostFactionId).catch(
      (err: unknown) => {
        console.error('[autosave] write to reserved slot failed', err);
      },
    );
  };

  // Trailing-edge debounce: restart the timer on every trigger so a burst
  // within `debounceMs` collapses to one save that reads state after the burst.
  // No-op once the game is won — the last autosave must predate the win.
  const schedule = (): void => {
    if (gameOver) return;
    if (pending !== null) clearTimeoutFn(pending);
    pending = setTimeoutFn(flush, debounceMs);
  };

  // Win-condition halt: latch off and drop any in-flight save (which, read
  // lazily at flush time, would otherwise capture the already-decided galaxy).
  const halt = (): void => {
    gameOver = true;
    if (pending !== null) {
      clearTimeoutFn(pending);
      pending = null;
    }
  };

  bus.on('era-started', schedule);
  bus.on('battle-ended', schedule);
  bus.on('faction-eliminated', schedule);
  bus.on('game-victory', halt);

  return {
    dispose: (): void => {
      bus.off('era-started', schedule);
      bus.off('battle-ended', schedule);
      bus.off('faction-eliminated', schedule);
      bus.off('game-victory', halt);
      if (pending !== null) {
        clearTimeoutFn(pending);
        pending = null;
      }
    },
    flushNow: (): void => {
      if (gameOver) return;
      if (pending !== null) {
        clearTimeoutFn(pending);
        pending = null;
      }
      flush();
    },
  };
}
