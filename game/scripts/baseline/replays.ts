// Plays the two recorded replays and returns both kinds of hash for every tick.
// Loaded through Vite with the `spyOnReplays` plugin.

import { createBattleReplayHost } from '@battle/replay';
import { fnv1a64Hex, runReplay, type ReplayFixture, type TickHash } from '@core/replay';
import type { GalaxyReplayFixture } from '@galaxy/replay';

import { runAllVehicles } from '../../tests/replay/galaxyReplayVehicles';
import { NEUTRAL_SIDES, RECORDED_SIDES, renameDeep, renameText, type SideIds } from './ids';
import type { Fingerprint } from './match';
import { neutralHashOf, setSides } from './spyGalaxyReplay';

export type ReplayRuns = {
  readonly battle: Fingerprint;
  /** One person against the AI. */
  readonly galaxyWithAi: Fingerprint;
  /** Two people, host's copy (the guest's copy was checked to be identical). */
  readonly galaxyTwoPlayers: Fingerprint;
};

const raw = (hashes: readonly TickHash[]): string[] => hashes.map((h) => h.hash);

export async function playReplays(
  battleFixture: ReplayFixture,
  galaxyFixture: GalaxyReplayFixture,
  sides: SideIds,
): Promise<ReplayRuns> {
  // Works whether or not the recordings themselves have been renamed.
  const battle = await runReplay(
    renameDeep(battleFixture, RECORDED_SIDES, sides),
    createBattleReplayHost,
  );
  setSides(sides);
  const galaxy = await runAllVehicles(renameDeep(galaxyFixture, RECORDED_SIDES, sides));
  if (raw(galaxy.webrtcHost).join() !== raw(galaxy.webrtcGuest).join()) {
    throw new Error('host and guest of the two-player replay disagree');
  }
  const both = (hashes: readonly TickHash[]): Fingerprint => ({
    raw: raw(hashes),
    neutral: hashes.map(neutralHashOf),
  });
  return {
    // The battle's readable dump holds every hashed field, so it is hashed
    // again with the ids swapped.
    battle: {
      raw: raw(battle),
      neutral: battle.map((h) =>
        fnv1a64Hex(`${h.tick}\n${renameText(h.canonical, sides, NEUTRAL_SIDES)}`),
      ),
    },
    galaxyWithAi: both(galaxy.loopbackAi),
    galaxyTwoPlayers: both(galaxy.webrtcHost),
  };
}
