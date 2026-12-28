// @vitest-environment node
//
// Galaxy-init transfer (galaxyInit.ts) — the host→guest starting-state
// handshake that makes MP-from-a-loaded-save possible and replaces
// "both clients seed identically" for new games. Covers chunked round
// trips, foreign-frame tolerance (it shares the channel with the RTT probe
// and lockstep packets), the timeout, and peer-close.

import { describe, expect, test } from 'vitest';

import { seedArmistice } from '@core/scenarios/index';
import { createLoopbackPair } from '@session/loopback';

import {
  GALAXY_INIT_CHUNK_CHARS,
  receiveGalaxyInit,
  sendGalaxyInit,
  type GalaxyInitPayload,
} from '../galaxyInit';

const flush = async (turns = 20): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

function timers() {
  const pending: Array<{ cb: () => void; cancelled: boolean }> = [];
  return {
    setTimer: (cb: () => void): unknown => {
      const t = { cb, cancelled: false };
      pending.push(t);
      return t;
    },
    clearTimer: (h: unknown): void => {
      (h as { cancelled: boolean }).cancelled = true;
    },
    fire(): void {
      for (const t of pending.splice(0)) if (!t.cancelled) t.cb();
    },
  };
}

describe('galaxy-init transfer', () => {
  test('round-trips the real seeded galaxy over a loopback pair', async () => {
    const [host, guest] = createLoopbackPair('host', 'guest');
    const galaxy = seedArmistice(0xa15ed, 'charter', 'marshalate');
    const payload: GalaxyInitPayload = { galaxy, activeBattles: [] };

    const t = timers();
    const receiving = receiveGalaxyInit(guest, { setTimer: t.setTimer, clearTimer: t.clearTimer });
    sendGalaxyInit(host, payload);
    await flush();
    const received = await receiving;
    expect(received.galaxy).toEqual(galaxy);
    expect(received.activeBattles).toEqual([]);
  });

  test('chunks and reassembles a payload larger than one frame (long-campaign saves)', async () => {
    const [host, guest] = createLoopbackPair('host', 'guest');
    const galaxy = seedArmistice(0xa15ed, 'charter', 'marshalate');
    // Pad the payload well past several chunk boundaries — the shape a
    // late-game save with many fleets/battles reaches.
    const padding = Array.from({ length: 40 }, (_, i) => ({
      filler: `battle-${i}-${'x'.repeat(4000)}`,
    }));
    const payload = {
      galaxy,
      activeBattles: padding,
    } as unknown as GalaxyInitPayload;
    expect(JSON.stringify(payload).length).toBeGreaterThan(GALAXY_INIT_CHUNK_CHARS * 3);

    const t = timers();
    const receiving = receiveGalaxyInit(guest, { setTimer: t.setTimer, clearTimer: t.clearTimer });
    sendGalaxyInit(host, payload);
    await flush();
    const received = await receiving;
    expect(received).toEqual(payload);
  });

  test('ignores probe frames and lockstep packets sharing the channel', async () => {
    const [host, guest] = createLoopbackPair('host', 'guest');
    const galaxy = seedArmistice(7, 'charter', 'marshalate');
    const t = timers();
    const receiving = receiveGalaxyInit(guest, { setTimer: t.setTimer, clearTimer: t.clearTimer });
    const enc = new TextEncoder();
    host.send(enc.encode('{"rtt":"ping","seq":0}'));
    host.send(enc.encode('{"tick":3,"commands":[]}'));
    host.send(enc.encode('not json'));
    sendGalaxyInit(host, { galaxy, activeBattles: [] });
    await flush();
    const received = await receiving;
    expect(received.galaxy.era).toBe(galaxy.era);
  });

  test('times out when the host never sends', async () => {
    const [, guest] = createLoopbackPair('host', 'guest');
    const t = timers();
    const receiving = receiveGalaxyInit(guest, {
      timeoutMs: 1000,
      setTimer: t.setTimer,
      clearTimer: t.clearTimer,
    });
    t.fire();
    await expect(receiving).rejects.toThrow(/timed out/);
  });

  test('rejects when the peer closes mid-transfer', async () => {
    const [host, guest] = createLoopbackPair('host', 'guest');
    const t = timers();
    const receiving = receiveGalaxyInit(guest, { setTimer: t.setTimer, clearTimer: t.clearTimer });
    host.close();
    await flush();
    await expect(receiving).rejects.toThrow(/peer closed/);
  });
});
