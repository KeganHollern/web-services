// Audio unlock gate — defers AudioContext / Howler-side work until the
// first user gesture lands on the page.
//
// Why this exists
// ---------------
// Browsers refuse to start a WebAudio AudioContext (and refuse to play an
// HTMLAudioElement) until the user has interacted with the page at least
// once. Howler internally honours this via its own auto-unlock listener,
// but a few of our call sites *touch Howler before* the gesture arrives:
//
//   - `channels.ts` `bootRuntime()` (runs at module load) calls
//     `Howler.volume()` / `Howler.mute()` to apply the master defaults;
//     either of those triggers `setupAudioContext()` and an immediate
//     `console.warn` from the browser ("The AudioContext was not allowed
//     to start. It must be resumed (or created) after a user gesture").
//   - The SceneManager (constructed once when the galaxy host boots) fires
//     `setMusicScene('galaxy')` at construction so the galaxy loop starts
//     playing on view. That `play()` on a fresh html5 Howl pre-gesture
//     locks the underlying `<audio>` node; subsequent attempts hit
//     "HTML5 Audio pool exhausted, returning potentially locked audio
//     object" until the user navigates somewhere that triggers another
//     play() after Howler has unlocked.
//
// Wrapping those calls in `whenAudioUnlocked(...)` queues them until the
// gate trips. Once unlocked, the same wrapper runs callbacks synchronously
// — view-change crossfades during gameplay should still feel snappy.
//
// Determinism / sim boundary (audio.md): the unlock state is render-side
// only. Nothing in `core/`, `galaxy/`, or `battle/` imports this module;
// the audio bus is one-way. Whether a queued callback fires on tick T or
// T+1 is invisible to the sim.

import { Howler } from 'howler';

type Callback = () => void;

let unlocked = false;
const pending: Callback[] = [];
let listenerInstalled = false;
let detachListeners: (() => void) | null = null;

export function isAudioUnlocked(): boolean {
  return unlocked;
}

// Run `fn` now if audio is unlocked, otherwise queue it until the first
// user gesture trips the gate. Errors from `fn` are caught and logged so
// one bad callback doesn't strand the queue.
export function whenAudioUnlocked(fn: Callback): void {
  if (unlocked) {
    runSafely(fn);
    return;
  }
  pending.push(fn);
}

// Mark audio as unlocked, resume Howler's AudioContext if it exists in a
// suspended state, and drain any pending callbacks in FIFO order. Safe to
// call multiple times — second+ calls are no-ops.
export function unlockAudio(): void {
  if (unlocked) return;
  unlocked = true;
  // Howler creates `ctx` lazily on its first Howl-side play; if our
  // pre-gesture `bootRuntime()` already triggered creation, the context
  // is suspended. Resume it now that we're inside a gesture.
  try {
    const ctx = (Howler as unknown as { ctx?: AudioContext | null }).ctx;
    if (ctx && typeof ctx.resume === 'function' && ctx.state === 'suspended') {
      void ctx.resume();
    }
  } catch {
    // Ignore — if Howler isn't set up yet, there's nothing to resume.
  }
  // Snapshot then clear so a callback that re-queues lands on the next
  // drain rather than within this loop.
  const drained = pending.splice(0, pending.length);
  for (const fn of drained) runSafely(fn);
}

function runSafely(fn: Callback): void {
  try {
    fn();
  } catch (err) {
    console.error('audio unlock callback failed', err);
  }
}

// Install a one-shot listener on `target` that calls `unlockAudio()` after
// the first qualifying user gesture (click / pointerdown / keydown). The
// listener is registered on the BUBBLE phase so it runs *after* Howler's
// own document-level capture-phase auto-unlock has filled its HTML5 audio
// pool — that ordering matters because any deferred `play()` callbacks
// drained here will immediately `_obtainHtml5Audio()`.
//
// `target` defaults to `window`; tests pass an EventTarget stub. Repeated
// installs are no-ops.
export function installAudioUnlockListener(
  target: EventTarget = typeof window !== 'undefined'
    ? window
    : (undefined as unknown as EventTarget),
): void {
  if (listenerInstalled || unlocked) return;
  if (!target || typeof target.addEventListener !== 'function') return;
  listenerInstalled = true;

  const handler = (): void => {
    detach();
    unlockAudio();
  };
  const detach = (): void => {
    target.removeEventListener('click', handler);
    target.removeEventListener('keydown', handler);
    target.removeEventListener('pointerdown', handler);
    detachListeners = null;
  };
  detachListeners = detach;

  target.addEventListener('click', handler);
  target.addEventListener('keydown', handler);
  target.addEventListener('pointerdown', handler);
}

// Test helper — reset the gate to its pre-listener state.
export function resetAudioUnlock(): void {
  unlocked = false;
  pending.length = 0;
  listenerInstalled = false;
  if (detachListeners) {
    detachListeners();
    detachListeners = null;
  }
}
