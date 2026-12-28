// Public AI module. Every game difficulty uses the commander planner.
// Factories attach a driver to its AiPeer transport in the required order,
// returning the outer peer that participates in the Session's lockstep gate.

import { createAiPeer, type AiPeer } from '@session/aiPeer';
import type { PeerId } from '@session/peer';
import { CommanderAiDriver, type CommanderAiDriverOptions } from './commander/driver';

export {
  CommanderAiDriver,
  COMMANDER_DRIVER_DEFAULT_CADENCE_K,
  COMMANDER_DRIVER_DEFAULT_CADENCE_JITTER_TICKS,
  type CommanderAiDriverOptions,
} from './commander/driver';
export { COMMANDER_CONFIG, type CommanderConfig } from './commander/config';

// The tutorial needs an inactive opponent while the player follows lessons.
export { IdleAiDriver, createIdleAiPeer } from './idleDriver';

export {
  presets as aiDifficultyPresets,
  DEFAULT_AI_DIFFICULTY,
  applyAiStartingCreditsBonus,
  type AiDifficultyPreset,
  type AiDifficultyPresetName,
} from './presets';

// The caller supplies an RNG fork unique to this peer. Transport inputDelay
// and startTick must match the Session's warmup window.
export type CreateCommanderAiPeerOptions = CommanderAiDriverOptions & {
  readonly peerId: PeerId;
  readonly inputDelay?: number;
  readonly startTick?: number;
};

export function createCommanderAiPeer(opts: CreateCommanderAiPeerOptions): AiPeer {
  const driver = new CommanderAiDriver(opts);
  return createAiPeer(opts.peerId, driver, {
    inputDelay: opts.inputDelay,
    startTick: opts.startTick,
  });
}
