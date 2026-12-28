// Audio event bus — the single `mitt` instance the sim layers
// (`battle/`, `galaxy/`) emit semantic events onto, and that the Howler
// subscribers in `audio/` attach to. See docs/audio.md.
//
// Why this file exists ahead of the Howler harness:
//   The bus is a typed mitt seam without `howler`, because the sim must not
//   import `howler` (audio.md, The line between rules and sound). Every
//   sound module subscribes to this one instance.
//
// Determinism contract:
//   - The bus is a one-way pipe: sim emits, render-side subscribers react.
//     There is no return channel from a subscriber back into sim state, so
//     subscriber count and order are excluded from the per-tick state hash.
//   - `mitt` itself is allocation-free on `emit` once subscribers are
//     registered (it iterates a `Set`), and never reads wall-clock or
//     `Math.random`. Importing it from `battle/` does not violate the
//     no-transcendentals / no-wall-clock rules (`battle.md`, eslint
//     `no-restricted-properties` config in the repo root).
//
// Singleton rationale:
//   v1 has one audio context per session — one `Howler` master, one mute
//   blob in `localStorage`, one set of streamed music loops. A module-scoped
//   singleton matches that. Tests reset listeners via `audioBus.all.clear()`
//   in `beforeEach` to avoid cross-test bleed (mitt's `Emitter.all` is the
//   underlying `Map<event, Set<handler>>`).

import mitt, { type Emitter } from 'mitt';

import type { FactionId, FleetId, PlanetId, ShipClassId } from '@core/types';

// Identifier for any UI panel that emits open / close events on the bus.
// Free-form string rather than a closed union so a new panel can land
// without round-tripping a type bump through `audio/`. The subscriber
// treats it as opaque payload — same Howl plays regardless of which
// panel opens / closes — but the field is preserved so a future
// "different chime per panel" feature has a load-bearing key already on
// the wire.
export type PanelId = string;

// Free-form reason string for `ui.error` emissions. Same opaque-payload
// rationale as `PanelId` — the error-tone subscriber plays one Howl, but
// tests / future logging can read the string to distinguish "build
// rejected (no credits)" from "split rejected (fleet in transit)".
export type UiErrorReason = string;

// Position snapshot included in spatial-pan events. Read-only because the
// payload is a snapshot of the firer / hit / death position at the moment
// the event was emitted — subscribers must not mutate it (the sim entity it
// was sourced from has already moved on / been removed).
export type AudioEventPosition = {
  readonly x: number;
  readonly y: number;
  readonly z: number;
};

// The audio events (audio.md, Events):
//   - `weapon.fired` — emitted by WeaponSystem after a successful fire
//     (battle.md). Routed by `audio/battleSfx.ts` to a tier-specific Howl
//     on `sfx-battle` with the 32-voice cap.
//   - `ship.destroyed` — emitted from the damage sub-step of
//     ProjectileSystem.
//   - `projectile.hit`, `projectile.nearMiss` — emitted from
//     ProjectileSystem (battle/systems/projectile.ts): `projectile.hit`
//     when a sphere-vs-sphere intersection resolves, `projectile.nearMiss`
//     when a projectile crosses inside a configurable padding band around
//     its recorded target without intersecting (at most once per
//     projectile lifetime, gated by `projectile.nearMissEmitted`).
//   - the galaxy and UI events below.
//
// Adding a key here is a typed contract: subscribers (mostly in `audio/`,
// but tests and the future HUD may also subscribe) get full type checking
// on `audioBus.on(eventName, handler)`.
export type AudioEvents = {
  // Emitted on every successful WeaponSystem fire (battle.md + audio.md).
  // `shipClass` selects the per-tier SFX asset (frigate / cruiser /
  // destroyer per economy.md / audio.md); `position` is the firer's
  // world-space position at fire time, consumed by the spatial-pan helper
  // (`audio/spatial.ts`).
  'weapon.fired': {
    readonly shipClass: ShipClassId;
    readonly position: AudioEventPosition;
  };
  // Emitted exactly once per ship death — a hit that reduces `Hp.current`
  // to 0 (battle.md + audio.md). `position` is the death position
  // snapshot; `shipClass` selects the explosion-asset variant (audio.md:
  // small for frigate / cruiser, large for destroyer).
  'ship.destroyed': {
    readonly shipClass: ShipClassId;
    readonly position: AudioEventPosition;
  };
  // Emitted on every projectile-target sphere-vs-sphere intersection
  // (battle.md + audio.md). `position` is the projectile's world-space
  // position at impact (captured before the entity is removed) — the
  // spatial-pan helper folds it through `Camera.matrixWorldInverse` and
  // calls `Howl.pos()`.
  'projectile.hit': {
    readonly position: AudioEventPosition;
  };
  // Emitted at most once per projectile lifetime when the projectile passes
  // within `nearMissRadius` (core/balance.ts) padding band around its
  // recorded target's hull sphere without intersecting any enemy. The
  // single-emit guard lives on the projectile component
  // (`projectile.nearMissEmitted`) so a projectile that lingers in the
  // band across ticks does not spam the bus. `position` is the projectile's
  // position at the moment the band is crossed.
  'projectile.nearMiss': {
    readonly position: AudioEventPosition;
  };
  // Emitted by the galaxy build-queue reducer (economy.md) once per
  // `BuildOrder` appended to a planet's queue. A `quantity: 5` enqueue
  // emits one event per appended order; the build-chime subscriber
  // (audio.md) renders one chime per emission.
  'build.queued': {
    readonly planetId: PlanetId;
    readonly shipClass: ShipClassId;
  };
  // Emitted by the galaxy build-queue reducer (economy.md) when a queue
  // head's `ticksRemaining` reaches 0 and the resulting `ShipInstance` is
  // appended to the planet's garrison. Pairs with `build.queued` for the
  // chime — distinct asset so a player listening to several systems at
  // once can tell queue / complete apart.
  'build.complete': {
    readonly planetId: PlanetId;
    readonly shipClass: ShipClassId;
  };
  // Emitted by the galaxy capture rule (advance branch) once per planet
  // whose capture progress advanced this tick. Sim emits at full
  // cadence (one event per advancing tick per planet); the audio
  // subscriber in `audio/captureSfx.ts` throttles per-planet to at most
  // one tick chime every 30 sim ticks (~1 s @ 30 Hz, audio.md).
  // Per-planet because two systems contesting in parallel each get
  // their own ~1 s clock cadence; collapsing to one global throttle
  // would mute one of them whenever the windows desync.
  'capture.progress': {
    readonly planetId: PlanetId;
    readonly progress: number;
  };
  // Emitted by the galaxy capture rule on every ownerId transition,
  // including the Owned(X) → Unowned decapture half-step. The
  // capture-complete chime is uncapped: louder than the ticks, and rare
  // enough not to need a throttle. Both half-steps of a Charter → Unowned
  // → Marshalate flip emit one event each, so the player hears two
  // distinct capture-complete cues across the two affected ticks.
  'planet.captured': {
    readonly planetId: PlanetId;
    readonly fromOwnerId: FactionId | null;
    readonly toOwnerId: FactionId | null;
  };
  // Emitted by `input/` (UI seam, NOT the sim or galaxy reducer) on a
  // single LMB pick of a planet. Per audio.md the event fires at the
  // click instant rather than after a committed tick: a planet click
  // acks at the UI seam well before the next gate-open, and a sim-routed
  // cue would feel laggy on a non-zero-RTT MP session. Payload mirrors
  // the `Selection` discriminant (galaxy/selectionStore) so a subscriber
  // that wanted to highlight the picked planet on the map (a future
  // tactical-overlay feature) has the id at hand.
  'selection.planet': {
    readonly planetId: PlanetId;
  };
  // Emitted by `input/` on a single fleet pick OR a marquee resolve
  // (`createMarqueeHandlers`). `fleetIds` carries the same
  // ascending-sorted array shape the selection store enforces
  // (selectionStore.ts header) — single-id click and multi-id marquee
  // both surface here. The subscriber renders one fleet-select chime
  // per emission, regardless of `fleetIds.length` (a 12-fleet marquee
  // should not stack 12 chimes into a wash).
  'selection.fleet': {
    readonly fleetIds: readonly FleetId[];
  };
  // Emitted by `input/` immediately on `RouteFleetCommand` submission,
  // NOT by the galaxy reducer at apply time (audio.md).
  // `targetSystemId` is the destination *system*, derived from the
  // clicked planet's `systemId` (the wire payload carries
  // `destinationPlanetId`, but audio only cares about the system since
  // multi-planet systems share a transit endpoint per
  // galaxy-commands.md).
  'route.confirmed': {
    readonly fleetIds: readonly FleetId[];
    readonly targetSystemId: string;
  };
  // Emitted by every player-facing UI button on activation (planet
  // panel build / cancel-build / set / clear rally; fleet panel split /
  // split-half / merge / transfer / cancel-route / commit /
  // picker-cancel; time-control bar). One chime per button click.
  // Payload is empty per audio.md; if a future "different chime per
  // button" affordance lands the field can be added without a new event
  // name. The lil-gui debug panel is a developer tool and is
  // intentionally outside this contract.
  'ui.button': Record<string, never>;
  // SFX addition — emitted only by lobby/main-menu buttons (never in-game
  // panels or HUD). Renders the distinct menu-button-click.ogg
  // asset so the main menu has its own click SFX, separate from the
  // general in-game `ui.button` / button-click.ogg.
  'ui.menuButton': Record<string, never>;
  // Emitted by a panel mount when it transitions from hidden to visible
  // (the planet panel and fleet panel surface as soon as their
  // selection becomes non-empty; the merge / transfer pickers open
  // inside the fleet panel). `panelId` is opaque to the audio router
  // but useful for diagnostics.
  'ui.panel.open': {
    readonly panelId: PanelId;
  };
  // Emitted on the inverse transition (visible → hidden).
  // Selection-clear → panel close pairs the `selection.*` and
  // `ui.panel.close` events so a player who hits ESC hears both the
  // panel slide away and (on the next click) a selection ack.
  'ui.panel.close': {
    readonly panelId: PanelId;
  };
  // Emitted at the UI seam when a button click would no-op (the
  // rejection-flash path in PlanetPanel.ts / FleetPanel.ts). `reason`
  // is a short opaque string the subscriber renders the same Howl
  // regardless; tests / logging can read it to distinguish
  // "build-rejected" from "split-rejected".
  'ui.error': {
    readonly reason: UiErrorReason;
  };
};

// The bus instance. Module-scoped singleton — one bus per process, shared
// by every emitter and every subscriber. Tests that need a clean bus call
// `audioBus.all.clear()` in `beforeEach`.
export const audioBus: Emitter<AudioEvents> = mitt<AudioEvents>();
