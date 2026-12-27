// Galaxy event bus — the mitt instance the galaxy tick reducer emits
// semantic events onto, and that render-side / debug subscribers attach to.
//
// Mirrors `audio/bus.ts` (audio.md): a one-way pipe from sim to render. Sim
// emits, subscribers react. There is no return channel into the sim, so
// subscriber count and order are excluded from the per-tick state hash
// (determinism.md).
//
// v1 surface:
//   - `encounter-spawned` — emitted by the galaxy tick when a new
//     `Encounter` is created. Carries the freshly-minted `Encounter` so the
//     host can call `seedBattle(galaxy, encounter)` and
//     `SceneManager.spawnBattle`.
//   - `planet-captured` — emitted by the galaxy capture rule on any
//     `Planet.ownerId` transition, including the decapture half-step.
//     Consumed by the capture-complete SFX in audio.md and any other
//     render-side observer that needs to react to ownership changes (e.g.
//     planet re-tinting in galaxy/scene.ts).
//   - `faction-eliminated` — emitted by the galaxy tick when a faction's
//     owned-planet count transitions from >0 to 0. Carries `{ factionId }`
//     per persistence.md. Idempotent: only emitted on the transition tick.
//     Consumed by the autosave subscriber (one of the three triggers per
//     persistence.md) and any future UI / audio observer that needs to
//     react to elimination.
//   - `game-victory` — emitted by the galaxy tick when the count of
//     non-eliminated factions transitions from >1 to 1. Payload `{
//     winnerFactionId, tick }` per galaxy.md. The pathological all-zero
//     case (every remaining faction loses its last planet on the same tick)
//     emits `{ winnerFactionId: null }` — a draw, per galaxy.md.
//   - `era-started` — emitted once by the host (`main.ts`) right after a
//     galaxy `Session` starts, for both a fresh new-game and a resumed
//     load. Payload `{ era, hostFactionId }` per persistence.md
//     (`session.eraStarted`). Consumed by the autosave subscriber as the
//     "era start" trigger — it snapshots the campaign's starting point into
//     the reserved slot.
//   - `battle-ended` — emitted by the host when a `BattleResult` folds
//     back into the galaxy (`battleResultHandler` → `applyBattleResult`,
//     fleets.md). Payload `{ encounterId, outcome, durationTicks }` per
//     persistence.md (`battle.ended`). Consumed by the autosave subscriber
//     as the "battle end" trigger.
//   - `reinforcement-arrived` — emitted by the galaxy tick when a fleet's
//     transit completes at a system that currently has an active
//     `Encounter` AND the fleet's owner faction is a participant of that
//     encounter. Carries the encounter id, faction id, arriving fleet id,
//     arrival tick (the galaxy tick at which the arrival was output — used
//     as the RNG salt for the deterministic edge spawn per battle.md), and
//     the arriving ship instances. The host's
//     `bootstrapReinforcementHandoff` subscriber routes the event to
//     `SceneManager.getBattle(encounterId).addReinforcement(...)` so the
//     running battle world spawns the new entities. Defensive: skipped when
//     the encounter is freshly minted THIS tick (those ships are picked up
//     by `seedBattle` instead) or when the faction is not already a
//     participant (v1's 2-faction game makes the latter impossible by
//     construction; the guard is there for v2).
//
// Determinism: `mitt` reads no wall-clock time and uses no Math.random.
// Importing it here does not violate the no-transcendentals rule for the
// sim layer.

import mitt, { type Emitter } from 'mitt';

import type {
  BattleOutcome,
  Encounter,
  EncounterId,
  EraId,
  FactionId,
  FleetId,
  ShipInstance,
} from '@core/types';

import type { PlanetCapturedEvent } from './capture';
import type { FactionEliminatedEvent, GameVictoryEvent } from './victory';

export type EncounterSpawnedEvent = {
  readonly encounter: Encounter;
};

// Fired when a fleet's transit completes at a system with an active
// encounter and that fleet's faction is already a participant. The host
// subscriber (`bootstrapReinforcementHandoff`) calls
// `SceneManager.getBattle(encounterId).addReinforcement(factionId, ships,
// arrivalTick)` to spawn the new entities at the deterministic edge per
// battle.md. The `arrivalTick` is the galaxy tick at which the arrival was
// output — every peer derives the same edge-jitter RNG draws from
// `(battleSeed, arrivalTick, shipInstanceId)`.
export type ReinforcementArrivedEvent = {
  readonly encounterId: EncounterId;
  readonly factionId: FactionId;
  readonly fleetId: FleetId;
  readonly arrivalTick: number;
  readonly ships: readonly ShipInstance[];
};

// Emitted once per galaxy-`Session` start (new-game or resumed load). The
// autosave subscriber (persistence.md) treats it as the "era start" trigger
// and snapshots the campaign's starting point into the reserved slot.
export type EraStartedEvent = {
  readonly era: EraId;
  readonly hostFactionId: FactionId;
};

// Emitted when a `BattleResult` folds back into the galaxy
// (`battleResultHandler`, fleets.md). The autosave subscriber treats it as
// the "battle end" trigger. Carries the same summary the dev-side
// `battleResultLogger` already logs (persistence.md `battle.ended`).
export type BattleEndedEvent = {
  readonly encounterId: EncounterId;
  readonly outcome: BattleOutcome;
  readonly durationTicks: number;
};

export type GalaxyEvents = {
  'encounter-spawned': EncounterSpawnedEvent;
  'planet-captured': PlanetCapturedEvent;
  'reinforcement-arrived': ReinforcementArrivedEvent;
  'faction-eliminated': FactionEliminatedEvent;
  'game-victory': GameVictoryEvent;
  'era-started': EraStartedEvent;
  'battle-ended': BattleEndedEvent;
};

// Module-scoped singleton. Tests reset listeners via `galaxyBus.all.clear()`.
export const galaxyBus: Emitter<GalaxyEvents> = mitt<GalaxyEvents>();
