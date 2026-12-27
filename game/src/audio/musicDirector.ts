// Music director — maps live game context to a music mood, with hysteresis so
// brief combat flicker doesn't thrash the playlist.
//
// This is render-side policy glue. It observes three signals — the viewed
// scene (galaxy vs battle), the galaxy's active-encounter count, and the
// game-victory event — resolves a desired `MusicMood` by priority, and drives
// the playlist engine (`setMusicMood`). It is fully injectable so it can be
// unit-tested with a fake engine + fake timers and manual signal getters; the
// host (`src/main.ts`) wires the real `galaxyBus` / store / SceneManager deps.
//
// Mood priority (most intense wins):
//   victory(5) > battle(4) > war(3) > tension(2) > peaceful/exploration(1) > lobby(0)
//
// Hysteresis:
//   - Upgrades (toward more intense) apply immediately, so combat onset and
//     entering a battle feel responsive.
//   - Downgrades (toward calmer) wait out `MIN_DWELL_MS` so a short lull does
//     not yank the music; the dwell boundary triggers a re-evaluation.
//   - When the last battle ends (`encounterCount` → 0) we stay in `tension`
//     for `WAR_COOLDOWN_MS` as a wind-down bridge, then re-evaluate to
//     `peaceful`. Combat re-igniting during the cooldown jumps back to `war`.
//
// Determinism boundary (audio.md): render-side only; `Date.now` and `setTimeout` are
// permitted here and never feed the sim hash.

import { setMusicMood, type MusicMood } from './music';

// Minimum time to hold a mood before honouring a downgrade (ms).
export const MIN_DWELL_MS = 12_000;
// Wind-down window after the last battle ends, spent in `tension` (ms).
export const WAR_COOLDOWN_MS = 20_000;
// At or below this many owned planets (and before any combat), the opening of
// the game plays the `exploration` mood; past it, the calm mood is `peaceful`.
export const EXPLORE_PLANET_THRESHOLD = 2;

const MOOD_PRIORITY: Readonly<Record<MusicMood, number>> = {
  lobby: 0,
  exploration: 1,
  peaceful: 1,
  tension: 2,
  war: 3,
  battle: 4,
  victory: 5,
};

export type MusicDirectorDeps = {
  // Engine entry — defaults to `setMusicMood`; tests inject a recorder.
  setMood?: (mood: MusicMood) => void;
  // Number of active encounters in the galaxy right now.
  getEncounterCount: () => number;
  // Subscribe to encounter-count changes; returns an unsubscribe.
  subscribeEncounters: (cb: () => void) => () => void;
  // Subscribe to the game-victory event; returns an unsubscribe.
  subscribeVictory: (cb: () => void) => () => void;
  // Whether the player is currently viewing the galaxy or a battle scene.
  getViewedKind: () => 'galaxy' | 'battle';
  // Player's owned-planet count, for the early-game exploration mood. If
  // omitted, exploration never triggers and `peaceful` covers the calm case.
  getOwnedPlanetCount?: () => number;
  // Wall-clock + timer seams (default Date.now / setTimeout / clearTimeout).
  now?: () => number;
  schedule?: (fn: () => void, ms: number) => unknown;
  clearScheduled?: (handle: unknown) => void;
};

export type MusicDirector = {
  // Re-evaluate after the viewed scene changes (galaxy ↔ battle). The host's
  // SceneManager music adapter calls this; the kind is read via
  // `getViewedKind`, so no argument is needed.
  notifyViewChanged(): void;
  // Current mood the director has committed (for diagnostics / tests).
  getMood(): MusicMood | null;
  // Unsubscribe from all signals and cancel any pending re-evaluation.
  dispose(): void;
};

export function createMusicDirector(deps: MusicDirectorDeps): MusicDirector {
  const setMood = deps.setMood ?? setMusicMood;
  const now = deps.now ?? (() => Date.now());
  const schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms) as unknown);
  const clearScheduled =
    deps.clearScheduled ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const ownedPlanets = deps.getOwnedPlanetCount ?? (() => Number.POSITIVE_INFINITY);

  let currentMood: MusicMood | null = null;
  let victoryLatched = false;
  let combatEverOccurred = false;
  let combatEndedAt = 0;
  let lastChangeAt = Number.NEGATIVE_INFINITY;
  let lastCount = deps.getEncounterCount();
  let pendingRecheck: unknown = null;
  let disposed = false;

  function clearPending(): void {
    if (pendingRecheck !== null) {
      clearScheduled(pendingRecheck);
      pendingRecheck = null;
    }
  }

  function resolveMood(): MusicMood {
    if (victoryLatched) return 'victory';
    if (deps.getViewedKind() === 'battle') return 'battle';
    if (deps.getEncounterCount() > 0) return 'war';
    // No active combat.
    if (combatEverOccurred && now() - combatEndedAt < WAR_COOLDOWN_MS) {
      return 'tension';
    }
    if (!combatEverOccurred && ownedPlanets() <= EXPLORE_PLANET_THRESHOLD) {
      return 'exploration';
    }
    return 'peaceful';
  }

  function commit(mood: MusicMood): void {
    currentMood = mood;
    lastChangeAt = now();
    setMood(mood);
  }

  // Single re-evaluation entry point. Applies the desired mood subject to the
  // hysteresis rules, then schedules the soonest future boundary at which the
  // resolved mood could change (dwell expiry for a deferred downgrade, or the
  // war-cooldown expiry for tension → peaceful).
  function evaluate(): void {
    if (disposed) return;
    const desired = resolveMood();

    if (desired !== currentMood) {
      const curPri = currentMood === null ? -1 : MOOD_PRIORITY[currentMood];
      const desPri = MOOD_PRIORITY[desired];
      if (desPri > curPri || now() - lastChangeAt >= MIN_DWELL_MS) {
        commit(desired);
      }
      // else: downgrade still within dwell — deferred; rescheduled below.
    }

    scheduleBoundaryRecheck();
  }

  function scheduleBoundaryRecheck(): void {
    const t = now();
    let soonest = Number.POSITIVE_INFINITY;

    // A deferred downgrade waiting on the dwell window.
    const desired = resolveMood();
    if (desired !== currentMood) {
      const curPri = currentMood === null ? -1 : MOOD_PRIORITY[currentMood];
      if (MOOD_PRIORITY[desired] <= curPri) {
        soonest = Math.min(soonest, lastChangeAt + MIN_DWELL_MS - t);
      }
    }

    // Within the war cooldown: resolveMood returns tension now, peaceful
    // (or exploration) once the window elapses — so re-check at the boundary.
    if (
      combatEverOccurred &&
      deps.getEncounterCount() === 0 &&
      deps.getViewedKind() === 'galaxy' &&
      !victoryLatched
    ) {
      const remaining = combatEndedAt + WAR_COOLDOWN_MS - t;
      if (remaining > 0) soonest = Math.min(soonest, remaining);
    }

    clearPending();
    if (soonest !== Number.POSITIVE_INFINITY && soonest > 0) {
      pendingRecheck = schedule(() => {
        pendingRecheck = null;
        evaluate();
      }, soonest);
    }
  }

  function onEncountersChanged(): void {
    if (disposed) return;
    const count = deps.getEncounterCount();
    if (count > 0) combatEverOccurred = true;
    // Stamp the wind-down start only on the >0 → 0 transition.
    if (count === 0 && lastCount > 0) combatEndedAt = now();
    lastCount = count;
    evaluate();
  }

  function onVictory(): void {
    if (disposed) return;
    victoryLatched = true;
    evaluate();
  }

  const unsubEncounters = deps.subscribeEncounters(onEncountersChanged);
  const unsubVictory = deps.subscribeVictory(onVictory);

  return {
    notifyViewChanged(): void {
      evaluate();
    },
    getMood(): MusicMood | null {
      return currentMood;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearPending();
      unsubEncounters();
      unsubVictory();
    },
  };
}
