// Galaxy-SFX subscriber — owns the selection / route galaxy bus events
// (`selection.planet`, `selection.fleet`, `route.confirmed`) per audio.md.
//
// What this module owns:
//   - One `Howl` per selection / route variant
//     (planet-select / fleet-select / fleet-route-confirm), constructed
//     lazily at first emit so a session that never opens a galaxy view
//     pays no decode cost. Each Howl is registered with the `sfx-galaxy`
//     channel via `makeChannelHowl` (channels.ts) so slider / mute changes
//     flow to it.
//   - **One chime per emission**, regardless of payload cardinality. A
//     12-fleet marquee fires one `selection.fleet` event with 12 ids; the
//     subscriber plays the fleet-select Howl once. (Stacking 12 chimes
//     into a wash is the failure mode `audio.md` button-click is also
//     calibrated against — the same rule applies on the galaxy side.)
//   - **No spatial pan**. Selection / route acks are UI feedback, not
//     world events; they play 2D on the `sfx-galaxy` channel. (The spatial
//     helper exists for battle SFX where a ship's world position matters;
//     selection has no meaningful spatial axis.)
//
// What this module does NOT own:
//   - The bus itself (`bus.ts`).
//   - Channel volume / mute (`channels.ts`).
//   - The build chimes (`buildSfx.ts`).
//   - Capture chimes.
//
// Determinism boundary:
//   This module is render-side and never read by `core/`, `galaxy/`, or
//   `battle/`. The import-graph test enforces the inverse — sim layers
//   must not import `howler`. Since selection / route events are emitted
//   by `input/` (audio.md, not by the sim or galaxy reducer), the playback
//   side has no determinism contract to honor: two peers can click at
//   different real times and still produce bit-identical `GalaxyState`.
//
// Lazy-load rationale (mirror of battleSfx.ts):
//   The default factory wraps `makeChannelHowl({ src, channel:
//   'sfx-galaxy', preload: true })`, so a Howl is built on first use and
//   reused thereafter — one Howl per asset, audio.md. Tests inject a
//   recording stub via `resetGalaxySfx({ factory })` to avoid touching
//   real audio bytes.

import { SOUNDS } from '@content/sounds';

import { audioBus } from './bus';
import { makeChannelHowl } from './howl';

// Three v1 variants per audio.md. `select-planet` / `select-fleet` are
// subtle; the route-confirm variant is louder + longer because it acks
// a deliberate command, not a passive selection.
export type GalaxySfxVariant = 'planetSelect' | 'fleetSelect' | 'routeConfirm';

// Structural subset of `Howl` for the galaxy SFX route. Selection / route
// acks are not spatially panned (no `pos()`) and never need to stop /
// once — `play()` is the only call. Declared narrow so tests can pass a
// minimal recording stub.
export interface GalaxySfxHowl {
  play(): number;
}

// Test seam: tests pass a fake factory whose `load()` returns a recording
// stub. Production binds the default that goes through `makeChannelHowl`
// so the new Howl auto-registers with `sfx-galaxy` (mirrors battleSfx.ts).
export interface GalaxySfxFactory {
  load(variant: GalaxySfxVariant): GalaxySfxHowl;
}

const GALAXY_SFX_SOURCES: Readonly<Record<GalaxySfxVariant, string>> = {
  planetSelect: SOUNDS.interface.planetSelect.file,
  fleetSelect: SOUNDS.interface.fleetSelect.file,
  routeConfirm: SOUNDS.interface.routeConfirm.file,
};

const defaultFactory: GalaxySfxFactory = {
  load: (variant): GalaxySfxHowl =>
    // Structural cast — `Howl` satisfies `GalaxySfxHowl` (its `play()`
    // returns the integer sound id Howler hands out, which we ignore on
    // this route). Declaring the narrow interface keeps the test factory
    // free of the Howl runtime dependency.
    makeChannelHowl({
      src: [GALAXY_SFX_SOURCES[variant]],
      channel: 'sfx-galaxy',
      preload: true,
    }) as unknown as GalaxySfxHowl,
};

type GalaxySfxRuntime = {
  factory: GalaxySfxFactory;
  // Lazy per-variant Howl cache; populated on first emit of that variant.
  howls: Partial<Record<GalaxySfxVariant, GalaxySfxHowl>>;
  // Set when bootstrapGalaxySfx() has subscribed to the bus; cleared on
  // dispose. Used to make repeat bootstrap calls a no-op rather than
  // double-subscribing.
  unsubscribe: (() => void) | null;
};

let runtime: GalaxySfxRuntime = bootRuntime();

function bootRuntime(factory: GalaxySfxFactory = defaultFactory): GalaxySfxRuntime {
  return {
    factory,
    howls: {},
    unsubscribe: null,
  };
}

// Tear everything down (drop loaded Howls, drop the bus subscription) and
// re-bind to the supplied factory. Tests call this in `beforeEach`;
// production calls it once at audio bootstrap if it ever needs a clean
// slate (in practice, never — production runs once per session).
export function resetGalaxySfx(deps?: { factory?: GalaxySfxFactory }): void {
  if (runtime.unsubscribe !== null) runtime.unsubscribe();
  runtime = bootRuntime(deps?.factory ?? defaultFactory);
}

function getOrLoad(variant: GalaxySfxVariant): GalaxySfxHowl {
  let howl = runtime.howls[variant];
  if (howl === undefined) {
    howl = runtime.factory.load(variant);
    runtime.howls[variant] = howl;
  }
  return howl;
}

function handlePlanetSelected(): void {
  getOrLoad('planetSelect').play();
}

function handleFleetSelected(): void {
  // One chime per emission per audio.md — a 12-fleet marquee produces
  // one `selection.fleet` event with 12 ids, and we play the
  // fleet-select Howl exactly once. The id list is unread on this route;
  // it remains on the wire for diagnostics / future per-id features.
  getOrLoad('fleetSelect').play();
}

function handleRouteConfirmed(): void {
  getOrLoad('routeConfirm').play();
}

export type GalaxySfx = {
  dispose(): void;
};

// Subscribe the SFX router to the audio bus. Call once at audio init
// (after channels.ts has been reset). Returns a `dispose()` for tests
// and shutdown paths. Calling bootstrap a second time before disposing
// is a no-op — the existing subscription is left in place and the
// returned `dispose()` removes it.
export function bootstrapGalaxySfx(): GalaxySfx {
  if (runtime.unsubscribe !== null) {
    return { dispose: runtime.unsubscribe };
  }
  audioBus.on('selection.planet', handlePlanetSelected);
  audioBus.on('selection.fleet', handleFleetSelected);
  audioBus.on('route.confirmed', handleRouteConfirmed);
  const dispose = (): void => {
    audioBus.off('selection.planet', handlePlanetSelected);
    audioBus.off('selection.fleet', handleFleetSelected);
    audioBus.off('route.confirmed', handleRouteConfirmed);
    runtime.unsubscribe = null;
  };
  runtime.unsubscribe = dispose;
  return { dispose };
}
