// Capture-chime subscriber — owns the two galaxy capture bus events
// (`capture.progress`, `planet.captured`) per audio.md.
//
// What this module owns:
//   - One `Howl` per variant (capture-tick / capture-complete),
//     constructed lazily at first emit. Each Howl is registered with
//     the `sfx-galaxy` channel via `makeChannelHowl` (channels.ts) so
//     slider / mute changes flow to it.
//   - **Per-planet throttle on `capture.progress`**. Sim emits one event
//     per *advancing* tick per planet (capture.ts `CaptureProgressEvent`);
//     this subscriber plays at most one capture-tick chime per planet every
//     `CAPTURE_PROGRESS_THROTTLE_TICKS` events. Default = 30 (≈ 1 s @ the
//     30 Hz galaxy tick). Per-planet because two contested systems in
//     parallel each deserve their own audible cadence — a single global
//     throttle would mute one whenever the windows desync.
//   - **Uncapped `planet.captured` → capture-complete.** A planet flip
//     is rare and significant; the chime is louder and longer so it cuts
//     through battle SFX even at full volume.
//
// What this module does NOT own:
//   - The bus itself (`bus.ts`).
//   - Channel volume / mute (`channels.ts`).
//   - The capture rule that emits the events (`galaxy/capture.ts`).
//     `main.ts` fans the reducer-side events onto `audioBus`.
//   - Selection / route chimes (audio.md, `galaxySfx.ts`).
//   - Build chimes (audio.md, `buildSfx.ts`).
//
// Determinism boundary:
//   Render-side, never read by `core/`, `galaxy/`, or `battle/`. The
//   throttle counters live entirely in this module — sim state is
//   never consulted to decide whether to play. The reducer emits the
//   events deterministically from sim state; whether a peer's audio
//   subscriber is listening (or muted, or counted differently because
//   it joined the session late) does not feed back into the next
//   tick's state.
//
// Throttle window tunable:
//   `CAPTURE_PROGRESS_THROTTLE_TICKS` defaults to 30. Playtests may ask for
//   15. Being a constant in this file rather than a per-event sim flag
//   keeps the sim's emit cadence invariant under tuning changes.
//
// Lazy-load rationale (mirror of buildSfx.ts):
//   The default factory wraps `makeChannelHowl({ src, channel:
//   'sfx-galaxy', preload: true })`, so a Howl is built on first use
//   and reused thereafter — one Howl per asset, audio.md. Tests inject a
//   recording stub via `resetCaptureSfx({ factory })` to avoid touching
//   real audio bytes.

import { SOUNDS } from '@content/sounds';
import type { PlanetId } from '@core/types';

import { audioBus } from './bus';
import { makeChannelHowl } from './howl';

export type CaptureSfxVariant = 'tick' | 'complete';

// Default throttle window for `capture.progress` → capture-tick chimes.
// 30 ticks = ~1 s @ 30 Hz galaxy tick. Per audio.md this can drop to 15
// if playtest finds 1 chime per second too sparse for a long capture.
export const CAPTURE_PROGRESS_THROTTLE_TICKS = 30;

// Structural subset of `Howl` for the capture chime route. Capture
// chimes are not spatially panned and never need to stop / once —
// `play()` is the only call. Declared narrow so tests can pass a
// minimal recording stub.
export interface CaptureSfxHowl {
  play(): number;
}

export interface CaptureSfxFactory {
  load(variant: CaptureSfxVariant): CaptureSfxHowl;
}

const CAPTURE_SFX_SOURCES: Readonly<Record<CaptureSfxVariant, string>> = {
  tick: SOUNDS.interface.captureTick.file,
  complete: SOUNDS.interface.captureComplete.file,
};

const defaultFactory: CaptureSfxFactory = {
  load: (variant): CaptureSfxHowl =>
    makeChannelHowl({
      src: [CAPTURE_SFX_SOURCES[variant]],
      channel: 'sfx-galaxy',
      preload: true,
    }) as unknown as CaptureSfxHowl,
};

type CaptureSfxRuntime = {
  factory: CaptureSfxFactory;
  howls: Partial<Record<CaptureSfxVariant, CaptureSfxHowl>>;
  // Per-planet count of `capture.progress` events seen since the last
  // tick chime played for that planet. Initialized lazily on first
  // emit. Initial state = "infinite" (i.e. ≥ window) so the first
  // event for a freshly-observed planet plays immediately, then the
  // counter resets to 1 and increments on each subsequent emit until
  // it again reaches the window.
  progressSinceLastPlay: Map<PlanetId, number>;
  unsubscribe: (() => void) | null;
  throttleWindow: number;
};

let runtime: CaptureSfxRuntime = bootRuntime();

function bootRuntime(
  factory: CaptureSfxFactory = defaultFactory,
  throttleWindow: number = CAPTURE_PROGRESS_THROTTLE_TICKS,
): CaptureSfxRuntime {
  return {
    factory,
    howls: {},
    progressSinceLastPlay: new Map(),
    unsubscribe: null,
    throttleWindow,
  };
}

export function resetCaptureSfx(deps?: {
  factory?: CaptureSfxFactory;
  // Test seam — lets unit tests verify the throttle behaviour at a
  // smaller window without driving 30 events per assertion.
  throttleWindow?: number;
}): void {
  if (runtime.unsubscribe !== null) runtime.unsubscribe();
  runtime = bootRuntime(
    deps?.factory ?? defaultFactory,
    deps?.throttleWindow ?? CAPTURE_PROGRESS_THROTTLE_TICKS,
  );
}

function getOrLoad(variant: CaptureSfxVariant): CaptureSfxHowl {
  let howl = runtime.howls[variant];
  if (howl === undefined) {
    howl = runtime.factory.load(variant);
    runtime.howls[variant] = howl;
  }
  return howl;
}

function handleCaptureProgress(payload: { readonly planetId: PlanetId }): void {
  const window = runtime.throttleWindow;
  // Treat unseen planets as "ready to play" — the very first
  // `capture.progress` event for a planet plays a tick chime, then
  // throttling kicks in. A planet that captures, completes, then
  // starts capturing again later will play its first new tick
  // immediately (the previous capture's transition cleared the
  // listener-relevant state, but since we key on planetId across
  // capture cycles the counter is preserved — both behaviours
  // produce a chime on resume because by then `since >= window`).
  const since = runtime.progressSinceLastPlay.get(payload.planetId) ?? window;
  if (since >= window) {
    getOrLoad('tick').play();
    runtime.progressSinceLastPlay.set(payload.planetId, 1);
    return;
  }
  runtime.progressSinceLastPlay.set(payload.planetId, since + 1);
}

function handlePlanetCaptured(): void {
  // Uncapped per audio.md — capture-complete is a rare, significant cue
  // and is intentionally allowed to overlap any in-flight tick chime.
  // Both half-steps of an X → Unowned → Y flip emit a
  // `planet.captured`, so the player hears two distinct complete cues
  // across the two affected ticks.
  getOrLoad('complete').play();
}

export type CaptureSfx = {
  dispose(): void;
};

// Subscribe the capture-chime router to the audio bus. Call once at
// audio init (after channels.ts has been reset). Returns a `dispose()`
// for tests and shutdown paths. Calling bootstrap a second time before
// disposing is a no-op — the existing subscription is left in place
// and the returned `dispose()` removes it.
export function bootstrapCaptureSfx(): CaptureSfx {
  if (runtime.unsubscribe !== null) {
    return { dispose: runtime.unsubscribe };
  }
  audioBus.on('capture.progress', handleCaptureProgress);
  audioBus.on('planet.captured', handlePlanetCaptured);
  const dispose = (): void => {
    audioBus.off('capture.progress', handleCaptureProgress);
    audioBus.off('planet.captured', handlePlanetCaptured);
    runtime.unsubscribe = null;
  };
  runtime.unsubscribe = dispose;
  return { dispose };
}
