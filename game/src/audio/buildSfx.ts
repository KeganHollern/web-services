// Build-chime subscriber — owns the two galaxy build-queue bus events
// (`build.queued`, `build.complete`) per audio.md.
//
// What this module owns:
//   - One `Howl` per variant (build-queued / build-complete), constructed
//     lazily at first emit. Each Howl is registered with the `sfx-galaxy`
//     channel via `makeChannelHowl` (channels.ts) so slider / mute changes
//     flow to it.
//   - One chime per emission. The build queue already splits a `quantity:
//     N` enqueue into N distinct `build.queued` events (one per appended
//     `BuildOrder`); the subscriber renders one chime per event so a
//     five-ship enqueue is audibly different from a one-ship enqueue.
//   - **No spatial pan**. A queued / completed build is bound to a planet
//     id but the chime is a HUD ack, not a world event — it plays 2D on
//     `sfx-galaxy`, same routing as the selection / route chimes.
//
// What this module does NOT own:
//   - The bus itself (`bus.ts`).
//   - Channel volume / mute (`channels.ts`).
//   - The build-queue reducer that emits the events
//     (`galaxy/buildQueue.ts` + `galaxy/tick.ts`); main.ts fans those
//     reducer-side events onto `audioBus` so this subscriber sees them.
//   - Selection / route chimes (audio.md, `galaxySfx.ts`).
//   - Capture chimes.
//
// Determinism boundary:
//   Render-side, never read by `core/`, `galaxy/`, or `battle/`. The
//   import-graph test asserts the inverse — sim layers must not import
//   `howler`. The reducer emits the events deterministically from sim
//   state; whether a peer's audio subscriber is listening (or muted, or
//   capped) does not feed back into the next tick's state.
//
// Lazy-load rationale (mirror of galaxySfx.ts / uiSfx.ts):
//   The default factory wraps `makeChannelHowl({ src, channel:
//   'sfx-galaxy', preload: true })`, so a Howl is built on first use and
//   reused thereafter — one Howl per asset, audio.md. Tests inject a
//   recording stub via `resetBuildSfx({ factory })` to avoid touching real
//   audio bytes.

import { SOUNDS } from '@content/sounds';

import { audioBus } from './bus';
import { makeChannelHowl } from './howl';

export type BuildSfxVariant = 'queued' | 'complete';

// Structural subset of `Howl` for the build-chime route. Build chimes
// are not spatially panned and never need to stop / once — `play()` is
// the only call. Declared narrow so tests can pass a minimal recording
// stub.
export interface BuildSfxHowl {
  play(): number;
}

// Test seam: tests pass a fake factory whose `load()` returns a recording
// stub. Production binds the default that goes through `makeChannelHowl`
// so the new Howl auto-registers with `sfx-galaxy`.
export interface BuildSfxFactory {
  load(variant: BuildSfxVariant): BuildSfxHowl;
}

const BUILD_SFX_SOURCES: Readonly<Record<BuildSfxVariant, string>> = {
  queued: SOUNDS.interface.buildQueued.file,
  complete: SOUNDS.interface.buildComplete.file,
};

const defaultFactory: BuildSfxFactory = {
  load: (variant): BuildSfxHowl =>
    makeChannelHowl({
      src: [BUILD_SFX_SOURCES[variant]],
      channel: 'sfx-galaxy',
      preload: true,
    }) as unknown as BuildSfxHowl,
};

type BuildSfxRuntime = {
  factory: BuildSfxFactory;
  howls: Partial<Record<BuildSfxVariant, BuildSfxHowl>>;
  unsubscribe: (() => void) | null;
};

let runtime: BuildSfxRuntime = bootRuntime();

function bootRuntime(factory: BuildSfxFactory = defaultFactory): BuildSfxRuntime {
  return {
    factory,
    howls: {},
    unsubscribe: null,
  };
}

export function resetBuildSfx(deps?: { factory?: BuildSfxFactory }): void {
  if (runtime.unsubscribe !== null) runtime.unsubscribe();
  runtime = bootRuntime(deps?.factory ?? defaultFactory);
}

function getOrLoad(variant: BuildSfxVariant): BuildSfxHowl {
  let howl = runtime.howls[variant];
  if (howl === undefined) {
    howl = runtime.factory.load(variant);
    runtime.howls[variant] = howl;
  }
  return howl;
}

function handleBuildQueued(): void {
  getOrLoad('queued').play();
}

function handleBuildComplete(): void {
  getOrLoad('complete').play();
}

export type BuildSfx = {
  dispose(): void;
};

// Subscribe the build-chime router to the audio bus. Call once at audio
// init (after channels.ts has been reset). Returns a `dispose()` for
// tests and shutdown paths. Calling bootstrap a second time before
// disposing is a no-op — the existing subscription is left in place and
// the returned `dispose()` removes it.
export function bootstrapBuildSfx(): BuildSfx {
  if (runtime.unsubscribe !== null) {
    return { dispose: runtime.unsubscribe };
  }
  audioBus.on('build.queued', handleBuildQueued);
  audioBus.on('build.complete', handleBuildComplete);
  const dispose = (): void => {
    audioBus.off('build.queued', handleBuildQueued);
    audioBus.off('build.complete', handleBuildComplete);
    runtime.unsubscribe = null;
  };
  runtime.unsubscribe = dispose;
  return { dispose };
}
