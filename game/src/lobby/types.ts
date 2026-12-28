// The lobby → `Session` bootstrap contract (lobby.md).
//
// This module owns the *data* the lobby hands to `bootstrapSession`. It lives
// in `src/lobby/` (alongside `bootstrap.ts`) — NOT in `src/ui/lobby/` — for a
// reason: the bootstrap seam must be Node-runnable and testable without
// rendering the lobby. `src/ui/lobby/*` is the Solid component layer and
// imports `solid-js`; the contract types it produces are owned here so the
// pure boot path never reaches through the DOM layer. `ui/lobby/routes.ts`
// re-exports `LobbyResult` / `SaveSlotId` from here, so the Solid screens keep
// their existing import sites.
//
// No runtime imports from solid-js/web, three, miniplex, or the DOM.

import type { AiDifficultyPresetName } from '@ai/presets';
import type { EraId, FactionId } from '@core/types';
import type { Peer, PeerId } from '@session/peer';

// A save-slot identifier. An opaque string alias, structurally identical
// to the `SaveSlotId` in `@persistence/index`. Carried through the
// `load/*` routes and into the `load-save` `LobbyResult`.
export type SaveSlotId = string;

// The single value the lobby produces, consumed by `bootstrapSession`
// (lobby.md). A discriminated union — not a bag of side effects scattered
// through screens — so the lobby → `Session` seam stays pure and headlessly
// testable.
//
// `guestFactionId` is computed at the boundary, not chosen: for the
// two-faction v1 eras it is "the other faction". It is present on the
// `new-game` variant because the host picks one faction and the auto-assigned
// guest faction is part of the resolved result; the `load-save` variant defers
// the faction layout to the saved `GalaxyState` (and its era, from which the
// guest faction is derived after the save loads).
export type LobbyResult =
  | {
      readonly kind: 'new-game';
      readonly era: EraId;
      readonly hostFactionId: FactionId; // host's pick
      readonly guestFactionId: FactionId; // auto: the other faction in the era
      readonly mode: 'sp' | 'mp';
      // Chosen AI difficulty for the singleplayer opponent (lobby's
      // `new-game/difficulty` step). SP-only: in MP the guest faction is a
      // remote human, so the field is left absent. Absent also means "use the
      // bootstrap default" (`DEFAULT_AI_DIFFICULTY`, i.e. Medium/normal) — so
      // older results / the MP / load-save paths that never set it behave
      // exactly as before.
      readonly spDifficulty?: AiDifficultyPresetName;
    }
  | {
      readonly kind: 'load-save';
      readonly slot: SaveSlotId;
      readonly hostFactionId: FactionId; // host's pick (defaults to saved host)
      readonly mode: 'sp' | 'mp';
    };

// The peer ↔ faction binding recorded alongside the `LobbyResult` and passed
// into both the `Session` peer set and the `AiDriver` (lobby.md). The
// `Session` itself is faction-agnostic (sessions.md — peers are just
// `PeerId`s); this binding is what the `AiDriver` (which faction's commands it
// emits) and the local UI / `SimAdapter` (ownership preconditions, host-only
// time-control auth) read to map `PeerId` ↔ `FactionId`.
//
// The local player is the host for single-player and for the MP host. For an
// MP guest the host is the remote `WebRtcPeer`, so `hostPeerId` is a field of
// its own rather than assumed equal to `localPeerId`.
export type FactionBinding = {
  // Era the binding was resolved against — `result.era` for new-game, the
  // loaded `GalaxyState.era` for load-save (lobby.md). Recorded so the AI peer
  // / UI can resolve faction roster content without re-deriving the era.
  readonly era: EraId;
  readonly hostFactionId: FactionId;
  readonly guestFactionId: FactionId;
  // Which faction the LOCAL player controls. Host faction for SP / MP-host.
  readonly localFactionId: FactionId;
  // The local-human peer's id (the self-loop peer in SP — sessions.md).
  readonly localPeerId: PeerId;
  // Who owns the time controls (galaxy-commands.md, Who may do what).
  // Equals `localPeerId` for SP and MP-host.
  readonly hostPeerId: PeerId;
  // Full PeerId → FactionId map for every peer in the session. SP has two
  // entries: the local human (host faction) and the AI (guest faction).
  readonly peerToFaction: ReadonlyMap<PeerId, FactionId>;
};

// The MP hand-off the lobby passes to the boot wiring alongside the
// `LobbyResult` once the `RTCDataChannel` is open both ends (lobby.md). Carries
// everything the boot path needs to build the MP peer set + faction binding
// that BOTH clients agree on:
//   - `peer`        — the connected `WebRtcPeer` (the remote slot). Its `id` is
//                     the REMOTE peer's worker id (webrtcPeer.ts), i.e. the
//                     guest id on the host and the host id on the guest.
//   - `localPeerId` — THIS client's OWN worker id (host: `created.selfPeerId`;
//                     guest: `peer-joined.selfPeerId`). Names the local
//                     self-loop peer (sessions.md).
//   - `role`        — which side this client is. Picks the local faction (host
//                     faction for host, guest faction for guest) and which
//                     peer id is the time-control authority (`hostPeerId`).
// Absent for SP (the SP path builds `[LocalHumanPeer, AiPeer]` from the
// `FactionBinding` directly).
export type MpHandoff = {
  readonly peer: Peer;
  readonly localPeerId: PeerId;
  readonly role: 'host' | 'guest';
  // Session inputDelay (ticks) sized from the connect-time RTT probe
  // (net/rttProbe.ts), stamped on by `launchGalaxy` between connect and
  // bootstrap. Absent → DEFAULT_INPUT_DELAY. Each client carries its OWN
  // measurement; asymmetric values are lockstep-safe (the gate needs every
  // (peer, tick) packet, never agreement on a delay).
  readonly recommendedInputDelay?: number;
};
