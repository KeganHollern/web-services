// RTT probe over a freshly-connected `Peer` — measures the round trip and
// recommends a Session `inputDelay` sized to the actual link instead of the
// blind default.
//
// Why: `DEFAULT_INPUT_DELAY = 3` ticks at 30 Hz gives the network a ~100 ms
// one-way budget. On a fast LAN that is fine (the floor stays at the
// default — we never go BELOW it), but on a >200 ms-RTT path the lockstep
// gate stalls on every tick and the game stutters. Measuring once at connect
// and constructing the Session with a right-sized delay converts that
// permanent stutter into a slightly higher (but smooth) input latency.
//
// Protocol: both clients run `measureRtt` concurrently right after the data
// channel opens (main.ts `launchGalaxy`, MP branch — both sides resolve at
// `peer-ready`, so the probes overlap). Each side sends `{"rtt":"ping",seq}`
// frames at `intervalMs` and echoes the remote's pings back as
// `{"rtt":"pong",seq}`. The echo half stays alive for the FULL `timeoutMs`
// window even after local sampling completes, so a slightly-later-starting
// remote still gets answers. Frames are JSON text over the same reliable
// channel the Session will use; once the Session starts, any straggler probe
// frame fails `decodePacket` and the Scheduler drops it (scheduler.ts), and
// inversely this probe ignores any frame without the `rtt` marker.
//
// Asymmetry is safe: each client only sizes its OWN send schedule
// (sessions.md) — the gate never requires the two peers to agree on a delay
// value.
//
// `net/` is OUTSIDE the determinism boundary (signaling.md):
// `performance.now` / `setTimeout` are legitimate here, and injectable so
// tests run on fake time.

import { SIM_TICK_HZ } from '@core/clock';
import type { Peer } from '@session/peer';
import { DEFAULT_INPUT_DELAY } from '@session/session';

// Never recommend more than this many ticks of input delay (333 ms at
// 30 Hz). Past that the cure is worse than the stutter — the gate will
// simply run with occasional stalls on a truly terrible link.
export const MAX_RECOMMENDED_INPUT_DELAY = 10;

export type RttProbeResult = {
  /** Number of successful ping→pong samples collected. */
  readonly samples: number;
  /** Median round-trip in ms, or `null` when no sample came back (remote
   *  never started its probe / link dead — caller falls back to defaults). */
  readonly medianRttMs: number | null;
};

export type RttProbeOptions = {
  /** Pings to send. Default 5. */
  readonly samples?: number;
  /** Spacing between pings in ms. Default 100. */
  readonly intervalMs?: number;
  /** Overall window: sampling settles AND the echo half detaches at this
   *  deadline. Default 4000. Both clients should use the same value so the
   *  echo outlives any start skew between their probes. */
  readonly timeoutMs?: number;
  /** Injectable clock for tests. Default `performance.now`. */
  readonly now?: () => number;
  /** Injectable timer pair for tests. Default `setTimeout`/`clearTimeout`. */
  readonly setTimer?: (cb: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
};

type ProbeFrame = { rtt: 'ping' | 'pong'; seq: number };

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function parseProbeFrame(bytes: Uint8Array): ProbeFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null; // a command packet or garbage — not ours
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const f = parsed as { rtt?: unknown; seq?: unknown };
  if ((f.rtt !== 'ping' && f.rtt !== 'pong') || typeof f.seq !== 'number') return null;
  return { rtt: f.rtt, seq: f.seq };
}

function encodeProbeFrame(frame: ProbeFrame): Uint8Array {
  return encoder.encode(JSON.stringify(frame));
}

/**
 * Measure the round-trip time to `peer`. Resolves with the median of the
 * collected samples — early once all pings are answered, else at
 * `timeoutMs` with whatever arrived (possibly zero samples → `medianRttMs:
 * null`). Never rejects. The echo responder stays attached until
 * `timeoutMs` (or peer close) regardless of when sampling settles, so the
 * remote's concurrently-running probe is answered for the whole window.
 */
export function measureRtt(peer: Peer, opts: RttProbeOptions = {}): Promise<RttProbeResult> {
  const sampleTarget = opts.samples ?? 5;
  const intervalMs = opts.intervalMs ?? 100;
  const timeoutMs = opts.timeoutMs ?? 4000;
  const now = opts.now ?? ((): number => performance.now());
  const setTimer = opts.setTimer ?? ((cb: () => void, ms: number): unknown => setTimeout(cb, ms));
  const clearTimer = opts.clearTimer ?? ((h: unknown): void => clearTimeout(h as number));

  return new Promise<RttProbeResult>((resolve) => {
    const sentAt = new Map<number, number>();
    const rtts: number[] = [];
    let nextSeq = 0;
    let settled = false;
    let done = false; // full teardown (echo detached)
    const timers = new Set<unknown>();

    const unsubMessage = peer.onMessage((bytes) => {
      if (done) return;
      const frame = parseProbeFrame(bytes);
      if (frame === null) return;
      if (frame.rtt === 'ping') {
        // Echo the remote's probe — even after our own sampling settled.
        peer.send(encodeProbeFrame({ rtt: 'pong', seq: frame.seq }));
        return;
      }
      const at = sentAt.get(frame.seq);
      if (at === undefined) return; // duplicate / unknown pong
      sentAt.delete(frame.seq);
      rtts.push(now() - at);
      if (rtts.length >= sampleTarget) settle();
    });

    const unsubClose = peer.onClose(() => teardown());

    const settle = (): void => {
      if (settled) return;
      settled = true;
      resolve({ samples: rtts.length, medianRttMs: median(rtts) });
    };

    const teardown = (): void => {
      if (done) return;
      done = true;
      settle(); // resolve with whatever we have if the deadline beat sampling
      unsubMessage();
      unsubClose();
      for (const t of timers) clearTimer(t);
      timers.clear();
    };

    const sendPing = (): void => {
      if (done || settled) return;
      const seq = nextSeq++;
      sentAt.set(seq, now());
      peer.send(encodeProbeFrame({ rtt: 'ping', seq }));
      // Keep pinging until enough PONGS arrive (or the deadline), not a
      // fixed count of pings: pings sent before the remote's probe attaches
      // its echo are lost forever, and a fixed count would then strand the
      // probe waiting out the whole timeout — a huge one-sided launch delay
      // that the heartbeat/skew machinery downstream would have to absorb.
      timers.add(setTimer(sendPing, intervalMs));
    };

    sendPing();
    timers.add(setTimer(teardown, timeoutMs));
  });
}

/**
 * Recommend a Session `inputDelay` (ticks) for a measured RTT: the FULL
 * round trip plus one tick of jitter margin, floored at the SP default and
 * capped at `MAX_RECOMMENDED_INPUT_DELAY`. `null` (no samples) falls back
 * to the default.
 *
 * Why the full RTT and not one-way: the heartbeat anchors at each side's
 * FIRST COMMIT (session.ts `firstCommitSeen`), and those anchors are
 * asymmetric — the later-starting peer anchors at its own start, while the
 * earlier peer's first commit waits one-way latency for the late peer's
 * warmup to arrive, and its steady packet stream then takes another
 * one-way to come back. The late side's steady-state gate therefore trails
 * its heartbeat by `RTT − remoteInputDelay` ticks: a budget of only
 * RTT/2 leaves a PERMANENT positive lag (the "synchronizing" pill stuck on
 * for any link past ~130 ms). Budgeting the full RTT zeroes it.
 */
export function recommendInputDelay(
  medianRttMs: number | null,
  tickHz: number = SIM_TICK_HZ,
  baseDelay: number = DEFAULT_INPUT_DELAY,
): number {
  if (medianRttMs === null || !Number.isFinite(medianRttMs) || medianRttMs < 0) {
    return baseDelay;
  }
  const tickMs = 1000 / tickHz;
  const roundTripPlusJitter = medianRttMs + tickMs;
  const ticks = Math.ceil(roundTripPlusJitter / tickMs);
  return Math.min(MAX_RECOMMENDED_INPUT_DELAY, Math.max(baseDelay, ticks));
}

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const sorted = xs.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}
