import type { AiDifficultyPresetName } from '@ai/presets';
import { loadModels } from '@assets/index';
import type { GalaxyState } from '@core/types';
import {
  resolveFactionBinding,
  resolveLobbyGalaxy,
  type FactionBinding,
  type LobbyResult,
} from '@lobby/index';
import type { SavedBattle } from '@persistence/index';
import { launchErrorText, mountLaunchErrorScreen } from '@ui/index';

import type { Cover } from './cover';
import { fetchAhead } from './downloads';
import { runGalaxyHost, type MpGame } from './galaxyHost';
import { getStage } from './stage';

// Resolve a LobbyResult to a galaxy + faction binding and hand off to the
// synchronous galaxy host (lobby.md — the resolve/construct split). `mp` is
// present for the two MP branches (host + guest); the binding is resolved
// role-aware so the guest plays the guest faction and BOTH clients agree on
// the peer↔faction map (the lockstep precondition — bootstrap.ts
// `MpBindingInput`).
//
// MP starting state is TRANSFERRED, not co-seeded: the HOST resolves the
// galaxy (scenario seed for new-game; the IDB save for load-save — which the
// guest does not have) and ships `{galaxy, activeBattles}` over the fresh
// data channel (net/galaxyInit.ts); the GUEST awaits that instead of seeding
// locally. Bit-identical starting state — the lockstep precondition — then
// holds by construction for BOTH new games and resumed saves, instead of by
// the shared-default-seed convention.
//
// `cover` is what the player looks at meanwhile. It goes away with the first
// frame of the map.
export async function launchGalaxy(result: LobbyResult, cover: Cover, mp?: MpGame): Promise<void> {
  try {
    const stage = getStage();
    let galaxy: GalaxyState;
    let binding: FactionBinding;
    let activeBattles: readonly SavedBattle[];
    let resumedDifficulty: AiDifficultyPresetName | undefined;

    // For MP, probe the link's RTT (both clients resolve at peer-ready, so the
    // probes overlap) and size the Session's inputDelay to the measurement
    // (net/rttProbe.ts). Asymmetric results are lockstep-safe.
    let mpWithDelay = mp;
    const probe = async ({ net, peer }: MpGame): Promise<void> => {
      const { medianRttMs, samples } = await net.measureRtt(peer);
      const recommendedInputDelay = net.recommendInputDelay(medianRttMs);
      console.info(
        `[net] RTT probe: ${samples} samples, median ${medianRttMs === null ? 'n/a' : `${Math.round(medianRttMs)}ms`} → inputDelay ${recommendedInputDelay}`,
      );
      mpWithDelay = { ...mp!, recommendedInputDelay };
    };

    if (mp !== undefined && mp.role === 'guest') {
      // GUEST: subscribe for the host's state FIRST (before the host could
      // possibly send), run the probe, then await the transfer.
      const initPromise = mp.net.receiveGalaxyInit(mp.peer);
      await probe(mp);
      const init = await initPromise;
      galaxy = init.galaxy;
      activeBattles = init.activeBattles;
      console.info(`[net] galaxy-init received: era ${galaxy.era}, tick ${galaxy.tick}`);
      // The era binds from the RECEIVED galaxy (authoritative for resumed
      // saves, where the synthesized guest LobbyResult's era came from the
      // same host payload anyway).
      binding = resolveFactionBinding(result, {
        era: galaxy.era,
        mp: { role: mp.role, localPeerId: mp.localPeerId, remotePeerId: mp.peer.id },
      });
    } else {
      // SP + MP HOST: resolve locally (scenario factory or IDB save).
      const resolved = await resolveLobbyGalaxy(
        result,
        mp !== undefined
          ? { mp: { role: mp.role, localPeerId: mp.localPeerId, remotePeerId: mp.peer.id } }
          : {},
      );
      galaxy = resolved.galaxy;
      binding = resolved.binding;
      activeBattles = resolved.activeBattles;
      resumedDifficulty = resolved.spDifficulty;
      if (mp !== undefined) {
        await probe(mp);
        mp.net.sendGalaxyInit(mp.peer, { galaxy, activeBattles });
        console.info(`[net] galaxy-init sent: era ${galaxy.era}, tick ${galaxy.tick}`);
      } else {
        // Building the map keeps the browser busy for a moment. Let it draw the
        // cover first. Not in MP, where the probe has given it the time.
        await nextFrame();
      }
    }

    runGalaxyHost(stage, result, galaxy, binding, activeBattles, mpWithDelay, resumedDifficulty);
    // The clock has asked for its first frame already, so this one comes after it.
    requestAnimationFrame(() => {
      cover.remove();
      // What only a battle needs.
      fetchAhead(() => loadModels('ships'));
    });
  } catch (err) {
    // A save that can't be loaded reaching here is exceptional (SlotPicker
    // disables such rows). The lobby is gone by now, so say what happened and
    // offer the way back.
    console.error('[lobby] Failed to launch the galaxy host:', err);
    cover.remove();
    const errorHost = document.createElement('div');
    document.body.appendChild(errorHost);
    mountLaunchErrorScreen(errorHost, launchErrorText(err), () => window.location.reload());
  }
}

/** After the browser had a chance to draw. A hidden tab draws nothing, so don't wait for it there. */
function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (document.hidden) resolve();
    else requestAnimationFrame(() => setTimeout(resolve));
  });
}
