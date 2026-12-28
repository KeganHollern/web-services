// The lobby → `Session` bootstrap (lobby.md).
//
// This module is the ONE place the game wires a galaxy `Session` from a
// resolved `LobbyResult`. New games, loaded games and online games all funnel
// through here; SP / MP topology selection lives here, not scattered across the
// pickers. (Battle sub-sessions are constructed inside `BattleScene` and are a
// separate, internal concern.)
//
// Two cooperating functions:
//
//   - `resolveLobbyGalaxy(result, deps)` — owns the galaxy-state resolution:
//     the `core/scenarios/*` factory for `new-game`, `persistence.loadGame`
//     for `load-save`. It is **async** because `loadGame` reads from IDB
//     (`Promise<LoadResult>`, persistence.md). It also computes the
//     `FactionBinding` (the guest faction at the boundary, lobby.md) — for
//     `load-save` the guest faction depends on the *loaded* era, which is only
//     known after the read.
//
//   - `bootstrapSession(result, peers, deps)` — the actual construction site:
//     `createSession(peers, …)` + `session.start()`. **Synchronous**: a
//     single-player game starts without a waiting screen. All async I/O is
//     isolated upstream in `resolveLobbyGalaxy`.
//
// Splitting I/O (async) from construction (sync) keeps the construction site
// pure and is what lets a Vitest fixture drive a `Session` headlessly. The
// `Session` is fed a `SimAdapter` + snapshot getter, not a raw `GalaxyState`
// (sessions.md).
//
// No runtime imports from solid-js/web, three, miniplex, or the DOM — this
// module is Node-runnable so the headless bootstrap test can drive it.

import type { Clock } from '@core/clock';
import { findEra } from '@core/eras';
import { seedArmistice, seedTutorial } from '@core/scenarios/index';
import type { EraId, FactionId, GalaxySnapshot, GalaxyState } from '@core/types';
import { SP_AI_PEER_ID, SP_LOCAL_PEER_ID } from '@session/bootstrap';
import { isAiPeer } from '@session/aiPeer';
import type { AiPeer } from '@session/aiPeer';
import { createSelfLoopPeer } from '@session/loopback';
import type { Peer, PeerId } from '@session/peer';
import type { SimAdapter } from '@session/scheduler';
import { createSession, DEFAULT_INPUT_DELAY, type Session } from '@session/session';
import {
  loadGame as defaultLoadGame,
  type LoadError,
  type LoadResult,
  type SavedBattle,
} from '@persistence/index';

import { computeGuestFaction } from './guestFaction';
import type { FactionBinding, LobbyResult } from './types';
import type { AiDifficultyPresetName } from '@ai/presets';

// Re-export the SP peer-id constants so callers (main.ts, tests) address the
// AI / local peers through the lobby surface without reaching into `@session`.
export { SP_AI_PEER_ID, SP_LOCAL_PEER_ID };
export { computeGuestFaction };

// Default scenario RNG seed for a `new-game` SP bootstrap when the caller does
// not pin one. In MP the host generates the seed and ships it to the guest;
// here it is a fixed default so two SP runs of the same era + faction pick
// yield bit-identical galaxies.
export const DEFAULT_SCENARIO_SEED = 0xa15ed;

// -----------------------------------------------------------------------------
// Faction binding (lobby.md)
// -----------------------------------------------------------------------------

// MP binding input. The signaling layer hands the boot wiring this client's role
// + its own worker id + the remote `WebRtcPeer`'s id (the `MpHandoff`,
// lobby/types.ts). From it, BOTH clients derive the identical `{hostPeerId,
// guestPeerId}` pair and the identical `peerToFaction` map — only `localPeerId`
// / `localFactionId` flip by role. That identity is the lockstep invariant
// (sessions.md, galaxy-commands.md): a divergent pair would sort the per-tick
// command list differently on the two peers → desync.
export type MpBindingInput = {
  readonly role: 'host' | 'guest';
  // THIS client's own worker-assigned id (host: `created.selfPeerId`; guest:
  // `peer-joined.selfPeerId`).
  readonly localPeerId: PeerId;
  // The remote `WebRtcPeer.id` — the guest's id on the host, the host's id on
  // the guest (webrtcPeer.ts).
  readonly remotePeerId: PeerId;
};

export type ResolveFactionBindingOptions = {
  // Era to bind against. Omit for `new-game` (taken from `result.era`);
  // REQUIRED for `load-save` (the era comes from the loaded `GalaxyState`,
  // which the caller has after `loadGame`).
  readonly era?: EraId;
  // The non-local peer's id for the SP (AI) path. Defaults to the SP AI peer
  // id. Ignored when `mp` is set.
  readonly remotePeerId?: PeerId;
  // MP role + peer ids. When set, builds the role-aware MP binding (the guest
  // sits in the guest faction; the host id is whichever client is the host).
  readonly mp?: MpBindingInput;
};

/**
 * Build the peer ↔ faction binding for a `LobbyResult` (lobby.md).
 *
 *   - SP / MP-host (no `mp`, or `mp.role==='host'`): local player is the HOST
 *     faction and owns time controls (`hostPeerId === localPeerId`).
 *   - MP-guest (`mp.role==='guest'`): local player is the GUEST faction;
 *     `hostPeerId` is the remote host's id (the host keeps time-control
 *     authority, galaxy-commands.md), so the guest's time-control bar
 *     gate-locally disables.
 *
 * The `peerToFaction` map and `hostPeerId` are byte-identical across both MP
 * clients by construction — see `MpBindingInput`.
 */
export function resolveFactionBinding(
  result: LobbyResult,
  opts: ResolveFactionBindingOptions = {},
): FactionBinding {
  const era = opts.era ?? (result.kind === 'new-game' ? result.era : undefined);
  if (era === undefined) {
    throw new Error(
      "resolveFactionBinding: era is required for 'load-save' (pass the loaded GalaxyState.era)",
    );
  }
  const hostFactionId = result.hostFactionId;
  const guestFactionId = computeGuestFaction(era, hostFactionId);

  if (opts.mp !== undefined) {
    const { role, localPeerId, remotePeerId } = opts.mp;
    if (localPeerId === remotePeerId) {
      throw new Error(`resolveFactionBinding: MP local/remote peer ids collide ('${localPeerId}')`);
    }
    // Both clients name the SAME pair: the host peer owns the host faction +
    // time controls regardless of which client is computing this binding.
    const hostPeerId = role === 'host' ? localPeerId : remotePeerId;
    const guestPeerId = role === 'host' ? remotePeerId : localPeerId;
    const peerToFaction = new Map<PeerId, FactionId>([
      [hostPeerId, hostFactionId],
      [guestPeerId, guestFactionId],
    ]);
    return {
      era,
      hostFactionId,
      guestFactionId,
      localFactionId: role === 'host' ? hostFactionId : guestFactionId,
      localPeerId,
      hostPeerId,
      peerToFaction,
    };
  }

  const localPeerId = SP_LOCAL_PEER_ID;
  const remotePeerId = opts.remotePeerId ?? SP_AI_PEER_ID;
  // SP sits the local player in the host faction and lets the local peer own
  // time controls (galaxy-commands.md).
  const peerToFaction = new Map<PeerId, FactionId>([
    [localPeerId, hostFactionId],
    [remotePeerId, guestFactionId],
  ]);

  return {
    era,
    hostFactionId,
    guestFactionId,
    localFactionId: hostFactionId,
    localPeerId,
    hostPeerId: localPeerId,
    peerToFaction,
  };
}

// -----------------------------------------------------------------------------
// Peer construction by branch (lobby.md)
// -----------------------------------------------------------------------------

/**
 * The single-player peer set (lobby.md — `[LocalHumanPeer, AiPeer]`). The
 * local human is a self-loop peer (sessions.md); the AI peer is
 * caller-constructed (it owns its driver, RNG fork, cadence, and faction
 * binding — built from `binding.guestFactionId` via `@ai`'s
 * `createCommanderAiPeer`) and passed in.
 *
 * @throws if `aiPeer` is not an AI peer, or its id is not the non-local peer
 *   recorded in `binding.peerToFaction` (a mismatch would desync the
 *   Scheduler's flatten order — galaxy-commands.md).
 */
export function buildSinglePlayerPeers(binding: FactionBinding, aiPeer: AiPeer): readonly Peer[] {
  if (!isAiPeer(aiPeer)) {
    throw new Error('buildSinglePlayerPeers: second peer must be an AiPeer');
  }
  if (aiPeer.id === binding.localPeerId) {
    throw new Error(
      `buildSinglePlayerPeers: aiPeer.id '${aiPeer.id}' collides with the local peer id`,
    );
  }
  if (!binding.peerToFaction.has(aiPeer.id)) {
    throw new Error(
      `buildSinglePlayerPeers: aiPeer.id '${aiPeer.id}' is not in the faction binding ` +
        `(expected one of ${[...binding.peerToFaction.keys()].join(', ')})`,
    );
  }
  return [createSelfLoopPeer(binding.localPeerId), aiPeer];
}

// -----------------------------------------------------------------------------
// Galaxy-state resolution (lobby.md — scenario factory / loadGame)
// -----------------------------------------------------------------------------

export type ResolveLobbyGalaxyDeps = {
  // `new-game` scenario seed. Defaults to `DEFAULT_SCENARIO_SEED`. In MP BOTH
  // clients must resolve with the SAME seed (and the same era + faction pair,
  // which ride on the host-authoritative `LobbyResult`) so the seeded
  // `GalaxyState` is byte-identical on both sides — the lockstep precondition.
  // v1 leaves this at the shared default; shipping a host-generated seed over
  // signaling is a post-v1 nicety.
  readonly rngSeed?: number;
  // The non-local peer's id for the SP (AI) path, forwarded into the binding.
  // Ignored when `mp` is set.
  readonly remotePeerId?: PeerId;
  // MP role + peer ids. Forwarded to `resolveFactionBinding` so the guest
  // binds to the guest faction and both clients agree on the peer pair.
  readonly mp?: MpBindingInput;
  // Injectable for tests; defaults to `persistence.loadGame`.
  readonly loadGame?: (slot: string) => Promise<LoadResult>;
};

export type ResolvedLobbyGalaxy = {
  readonly spDifficulty?: AiDifficultyPresetName;
  readonly galaxy: GalaxyState;
  readonly binding: FactionBinding;
  // Battles that were mid-fight when a loaded save was written
  // (persistence.md). Empty for a `new-game`; the host (`runGalaxyHost`)
  // rehydrates each into a running BattleScene so a saved fight resumes.
  readonly activeBattles: readonly SavedBattle[];
};

/** A save that can't be loaded. `loadError.kind` picks the text the player sees
 *  (`LOAD_ERROR_STRINGS`). */
export class SaveLoadError extends Error {
  readonly loadError: LoadError;
  constructor(slot: string, loadError: LoadError) {
    super(
      `loadGame('${slot}') failed: ${loadError.kind}` +
        (loadError.detail === undefined ? '' : ` (${loadError.detail})`),
    );
    this.name = 'SaveLoadError';
    this.loadError = loadError;
  }
}

/**
 * Resolve a `LobbyResult` to a fresh-or-loaded `GalaxyState` plus its faction
 * binding (lobby.md).
 *
 *   - `new-game`: calls the era's `core/scenarios/*` factory (v1:
 *     `seedArmistice(rngSeed, hostFactionId, guestFactionId)`), which
 *     returns a fresh `GalaxyState` with `tick = 0` and `era` stamped.
 *   - `load-save`: calls `loadGame(slot)` (persistence.md) and substitutes
 *     NOTHING in the returned state — not the host faction, not the tick. The
 *     host's faction pick affects only which peer slot the local player sits
 *     in (the binding), never the saved galaxy.
 *
 * Async because `loadGame` reads from IDB. The construction half
 * (`bootstrapSession`) stays synchronous.
 *
 * @throws on an unknown new-game era, or a `SaveLoadError` when the save can't
 *   be loaded (the SlotPicker disables such rows, so that is exceptional).
 */
export async function resolveLobbyGalaxy(
  result: LobbyResult,
  deps: ResolveLobbyGalaxyDeps = {},
): Promise<ResolvedLobbyGalaxy> {
  if (result.kind === 'new-game') {
    const era = findEra(result.era);
    if (era === undefined) {
      throw new Error(`resolveLobbyGalaxy: new-game era '${result.era}' is not in this build`);
    }
    const binding = resolveFactionBinding(result, {
      era: result.era,
      remotePeerId: deps.remotePeerId,
      mp: deps.mp,
    });
    const galaxy = seedNewGameGalaxy(
      result.era,
      deps.rngSeed ?? DEFAULT_SCENARIO_SEED,
      binding.hostFactionId,
      binding.guestFactionId,
    );
    // A fresh galaxy has no battles in flight.
    return { galaxy, binding, activeBattles: [] };
  }

  // load-save
  const load = deps.loadGame ?? defaultLoadGame;
  const res = await load(result.slot);
  if (!res.ok) {
    throw new SaveLoadError(result.slot, res.error);
  }
  const galaxy = res.save.payload;
  const binding = resolveFactionBinding(result, {
    era: galaxy.era,
    remotePeerId: deps.remotePeerId,
    mp: deps.mp,
  });
  // Carry the saved mid-battle worlds through so `runGalaxyHost` can resume
  // them (persistence.md). Usually empty (most ticks have no battle).
  return {
    galaxy,
    binding,
    activeBattles: res.save.activeBattles,
    ...(res.save.spDifficulty === undefined ? {} : { spDifficulty: res.save.spDifficulty }),
  };
}

// The era → scenario-factory dispatch; a new era is one more case here. Kept
// private — `resolveLobbyGalaxy` is the entry.
function seedNewGameGalaxy(
  era: EraId,
  rngSeed: number,
  hostFactionId: FactionId,
  guestFactionId: FactionId,
): GalaxyState {
  switch (era) {
    case 'armistice':
      return seedArmistice(rngSeed, hostFactionId, guestFactionId);
    case 'tutorial':
      return seedTutorial(rngSeed, hostFactionId, guestFactionId);
  }
}

// -----------------------------------------------------------------------------
// Session construction (lobby.md — the only construction site)
// -----------------------------------------------------------------------------

export type BootstrapSessionDeps = {
  readonly clock: Clock;
  // The sim driver — the galaxy reducer wrapped behind `SimAdapter.onTick`
  // (sessions.md). The caller builds it over the resolved `GalaxyState`
  // (typically a store created from `resolveLobbyGalaxy(...).galaxy`) and the
  // `FactionBinding` (peer → faction for command lift / host auth).
  readonly sim: SimAdapter;
  // Read-only galaxy snapshot getter forwarded to `AiDriver.onTickCommitted`.
  readonly getSnapshot: () => Readonly<GalaxySnapshot>;
  // Defaults to `DEFAULT_INPUT_DELAY` (sessions.md). MUST match the value
  // the passed AI peer was constructed with so the warmup prologues align.
  readonly inputDelay?: number;
  // Defaults to 0. `load-save` passes the restored galaxy's tick so the
  // Scheduler resumes gating at the right number (sessions.md).
  readonly startTick?: number;
};

/**
 * The single galaxy-`Session` construction site (lobby.md). Constructs the `Session`
 * over the (already topology-correct) peer set and starts it. The peer set differs
 * by branch (lobby.md, `buildSinglePlayerPeers` for SP); everything below this seam
 * is identical across SP / MP per sessions.md.
 *
 * Soft-pause: derived from `result.mode`. Single-player has no remote peer, so
 * the Scheduler may hold the lockstep gate for the PauseMenu (`softPausable: true`);
 * MP leaves it false and the menu is overlay-only (galaxy-commands.md).
 */
export function bootstrapSession(
  result: LobbyResult,
  peers: readonly Peer[],
  deps: BootstrapSessionDeps,
): Session {
  const session = createSession({
    peers,
    clock: deps.clock,
    sim: deps.sim,
    getSnapshot: deps.getSnapshot,
    inputDelay: deps.inputDelay ?? DEFAULT_INPUT_DELAY,
    startTick: deps.startTick ?? 0,
    softPausable: result.mode === 'sp',
    // MP keeps the jitter budget constant in wall-clock terms when the host
    // raises the speed multiplier (sessions.md); SP leaves the send
    // schedule fixed so replay fixtures stay byte-identical.
    scaleInputDelayWithMultiplier: result.mode === 'mp',
  });
  session.start();
  return session;
}
