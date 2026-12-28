// `CommanderAiDriver` — the shared AI for Easy, Medium, and Hard.
// A hierarchical planner with global force management:
//
//   intel (one snapshot pass) → missions (priority objectives with exact
//   force requirements) → tasking (global fleet assignment: mass, stage,
//   split, merge, with a cross-eval commitment ledger) → production
//   (maintenance-aware counter-composition builds).
//
// Determinism guarantees:
//   - `onTickCommitted` is the ONLY clock (no wall-time, no timers);
//   - the only randomness is the seeded cadence jitter;
//   - every snapshot iteration in the commander modules is id-sorted, all
//     math is integer (margins are floor(n*num/den));
//   - the mission ledger is a pure function of committed snapshots + the
//     prior ledger, so two replays of the same session reproduce the exact
//     command stream.

import type { RngStream } from '@core/rng';
import type { FactionId, Fleet, GalaxySnapshot } from '@core/types';
import type { AiCommand, AiDriver, AiSubmitContext } from '@session/aiPeer';

import { COMMANDER_CONFIG, type CommanderConfig } from './config';
import { buildIntel } from './intel';
import { buildMissions } from './missions';
import { planBuilds } from './production';
import { assignFleets, type Ledger } from './tasking';

export const COMMANDER_DRIVER_DEFAULT_CADENCE_K = 20;
export const COMMANDER_DRIVER_DEFAULT_CADENCE_JITTER_TICKS = 0;

export type CommanderAiDriverOptions = {
  readonly factionId: FactionId;
  // One evaluation per `cadenceK` ticks, with optional seeded-RNG jitter.
  readonly cadenceK?: number;
  readonly cadenceJitterTicks?: number;
  readonly rng: RngStream;
  // Forward-compat (fog of war); no commander module branches on it in v1.
  readonly perfectInfo: boolean;
  readonly config?: CommanderConfig;
};

export class CommanderAiDriver implements AiDriver {
  readonly #factionId: FactionId;
  readonly #cadenceK: number;
  readonly #cadenceJitterTicks: number;
  readonly #rng: RngStream;
  readonly #config: CommanderConfig;
  // Stored for forward-compat; intentionally unread in v1 (ai.md).
  readonly perfectInfo: boolean;

  #ctx: AiSubmitContext | null = null;
  #attached = false;
  #lastEvaluatedTick = -1;
  #nextEvalTick = 0;
  #mintCounter = 0;
  #ledger: Ledger = new Map();

  constructor(opts: CommanderAiDriverOptions) {
    const cadenceK = opts.cadenceK ?? COMMANDER_DRIVER_DEFAULT_CADENCE_K;
    const jitter = opts.cadenceJitterTicks ?? COMMANDER_DRIVER_DEFAULT_CADENCE_JITTER_TICKS;
    if (!Number.isInteger(cadenceK) || cadenceK < 1) {
      throw new Error(`CommanderAiDriver: cadenceK must be a positive integer (got ${cadenceK})`);
    }
    if (!Number.isInteger(jitter) || jitter < 0 || jitter >= cadenceK) {
      throw new Error(
        `CommanderAiDriver: cadenceJitterTicks must be an integer in [0, cadenceK) (got ${jitter})`,
      );
    }
    this.#factionId = opts.factionId;
    this.#cadenceK = cadenceK;
    this.#cadenceJitterTicks = jitter;
    this.#rng = opts.rng;
    this.#config = opts.config ?? COMMANDER_CONFIG;
    this.perfectInfo = opts.perfectInfo;
  }

  attach(ctx: AiSubmitContext): void {
    if (this.#attached) {
      throw new Error('CommanderAiDriver: attach called twice');
    }
    this.#attached = true;
    this.#ctx = ctx;
  }

  onClose(): void {
    this.#ctx = null;
  }

  onTickCommitted(tick: number, snapshot: Readonly<GalaxySnapshot>): void {
    const ctx = this.#ctx;
    if (ctx === null) {
      throw new Error('CommanderAiDriver: driver not attached to an AiPeer');
    }
    if (tick <= this.#lastEvaluatedTick) return; // double-fire guard
    this.#lastEvaluatedTick = tick;

    // Cadence gate — committed ticks and seeded jitter only.
    if (this.#cadenceJitterTicks === 0) {
      if (tick % this.#cadenceK !== 0) return;
    } else {
      if (tick < this.#nextEvalTick) return;
      const jitter = this.#rng.int(-this.#cadenceJitterTicks, this.#cadenceJitterTicks);
      this.#nextEvalTick = tick + Math.max(1, this.#cadenceK + jitter);
    }

    // Eliminated factions issue no orders (a quiet AI is correct).
    const ownsAnything =
      snapshot.planets.some((p) => p.ownerId === this.#factionId) ||
      snapshot.fleets.some((f) => f.ownerFactionId === this.#factionId);
    if (!ownsAnything) return;

    const intel = buildIntel(snapshot, this.#factionId, this.#config.threatHorizonTicks);
    const missions = buildMissions(intel, this.#config);

    const mintId = (kind: string): string =>
      `ai-${this.#factionId}-${kind}-t${tick}-${this.#mintCounter++}`;

    const ownFleetsAll: Fleet[] = snapshot.fleets
      .filter((f) => f.ownerFactionId === this.#factionId)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const tasking = assignFleets({
      intel,
      missions,
      prevLedger: this.#ledger,
      config: this.#config,
      mintId,
      ownFleetsAll,
    });
    this.#ledger = tasking.ledger;

    const builds = planBuilds({
      intel,
      config: this.#config,
      mintId,
      commandsSoFar: tasking.commands.length,
    });

    for (const cmd of [...tasking.commands, ...builds]) {
      const wire: AiCommand = {
        scope: { kind: 'galaxy' },
        type: cmd.type,
        payload: cmd.payload,
      };
      ctx.submit(wire);
    }
  }
}
