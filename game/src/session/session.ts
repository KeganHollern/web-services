// `Session` is the lifecycle owner that ties together the lockstep gate
// (`Scheduler`), the heartbeat (`core/clock.ts`), and the fixed peer set
// (sessions.md).
//
// Responsibilities:
//   - `start()` subscribes to the clock and begins emitting per-tick packets.
//   - `stop()` unsubscribes, disposes the scheduler, and closes every peer.
//   - `submit(LocalCommand)` accepts the local human's command, stamps it
//     with `issuedAtTick = T` and `targetTick = T + inputDelay` (default 3 —
//     sessions.md), and accumulates it for the next outgoing packet.
//
// Per-tick protocol (one `clock.simCallback` fire = one Session tick):
//   1. Flush the local accumulator into a packet stamped at
//      `tick = clockTick + inputDelay`. Reset the accumulator.
//   2. Broadcast the packet via **every** peer's `.send` — including the
//      local human's own self-loop peer. There is **no "skip self" path**;
//      the local commands re-enter the gate the same way as everyone else's,
//      which keeps gate logic uniform.
//   3. Call `scheduler.tryAdvance()` up to `MAX_COMMITS_PER_CLOCK_FIRE`
//      times — once in the steady state, more when a post-stall backlog is
//      draining (see the constant's comment). For each committed tick, fan
//      out `notifyTickCommitted(tick, snapshot)` to every `AiPeer` so its
//      `AiDriver.onTickCommitted` can react.
//
// Warmup (the inputDelay window):
//   The gate for tick T needs packets from every peer at tick T. With
//   `inputDelay=3`, ticks 0..2 cannot be filled by the per-simCb cadence
//   (which emits packet `t+inputDelay` per simCb fire). So at `start()`,
//   the Session pre-emits empty local packets for ticks
//   `startTick..startTick+inputDelay-1`. AiPeers emit a matching warmup at
//   their own construction time (see `aiPeer.ts`). Without this prologue,
//   simCb(0) would emit a packet for tick 3 and tryAdvance would stall on
//   tick 0 forever.
//
// Disconnect:
//   sessions.md — any peer's `onClose` ends the session. The Session
//   subscribes to every peer's `onClose` at `start()`; the first close
//   triggers `stop()`. v1 has no recovery path below the SaveAndReload
//   boundary.
//
// Determinism:
//   This module reads no wall-clock time. The "current tick" used for
//   stamping is the `simCallback`'s tick argument (an integer counter from
//   `core/clock.ts`), never `performance.now()` or `Date.now()`. RNG isn't
//   touched here — the scheduler is purely structural.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import type { Clock } from '@core/clock';
import type { GalaxySnapshot } from '@core/types';
import { encodePacket } from './encoding';
import type { Peer, PeerId, Unsubscribe } from './peer';
import { createScheduler, type Scheduler, type SimAdapter } from './scheduler';
import type { Command, CommandScope } from './types';
import type { AiPeer } from './aiPeer';
import { isAiPeer } from './aiPeer';

// A small input delay absorbs network jitter (sessions.md, Input delay).
// Tests can override per-Session.
export const DEFAULT_INPUT_DELAY = 3;

// Backlog catch-up bound (sessions.md). After a gate stall (network hiccup,
// remote frame drop) `localTick` has raced ahead of the Scheduler's
// `nextTick` — the stalled ticks' packets are all buffered, so the gate
// could reopen for several ticks at once. Committing only ONE tick per
// clock fire would freeze that gap in place forever: `localTick` and
// `nextTick` both advance by 1 per fire, so every hiccup would permanently
// add its duration to the input latency (commands stamp `localTick +
// inputDelay`, but commit at `nextTick`). Instead each fire drains up to
// this many ticks, closing the gap within a few frames of the stall while
// bounding the per-frame sim cost (a 4× burst ≈ one frame at 4× speed,
// which the sim already sustains).
export const MAX_COMMITS_PER_CLOCK_FIRE = 4;

// Ceiling for the multiplier-scaled effective input delay (in ticks). At 4×
// the base delay of 3 scales to 12 ticks — still 100 ms of wall-clock jitter
// budget. The cap exists so a future multiplier can never push the look-ahead
// window into absurd territory (each tick of delay is a tick of input lag).
export const MAX_SCALED_INPUT_DELAY = 16;

// Heartbeat slew (the residual-lag corrector). When the gate trails the
// heartbeat by at least SLEW_LAG_THRESHOLD ticks for roughly
// SLEW_AFTER_FIRES processed fires (~5 s at 30 Hz), the heartbeat holds for
// ONE fire — commits continue, `localTick` doesn't advance — shaving the
// lag by one tick per window. This erases small but PERMANENT offsets that
// no catch-up burst can drain (the gate is production-bound, not
// buffer-bound): an under-budgeted RTT probe, anchor asymmetry from start
// skew, or slow clock drift between the two machines (MAX_FRAME_MS clamps
// accumulate unevenly). Deliberately glacial — ~1 tick per 5 s — so it
// never meaningfully slows the sim. A held fire is protocol-safe by the
// same argument as the start hold and the narrowing send window: the
// explicit send schedule (`nextSendTick`) never re-sends or gaps a tick,
// and pending local commands still flush. SP topologies never lag, so the
// slew never engages there — replay tick streams are untouched.
//
// The trigger counter is LEAKY, not consecutive: real network lag is
// noisy, hovering at the threshold and dipping under it every few fires —
// a consecutive counter would reset on every dip and NEVER fire (the
// observed symptom: the "synchronizing" pill blinking forever at the
// boundary). A lagged fire adds 1; a healthy fire drains 1; the slew fires
// at SLEW_AFTER_FIRES accumulated. Sustained lag converges regardless of
// jitter; balanced 50/50 noise around the threshold (true average under
// it) correctly never triggers.
//
// The lag threshold scales with the clock's speed multiplier (same
// rationale as the input-delay scaling): at 4× a fixed wall-clock offset
// is 4× the ticks, and treating that as actionable lag would slew
// constantly.
//
// THE NOISE FLOOR IS 2, NOT 0 (field-measured): sampled lag quantizes the
// remote-arrival phase — packets landing just after the local fire read as
// a permanent lag of 1 by pure phase, with no real latency behind it — and
// one frame of ordinary jitter adds another. A threshold of 2 sat exactly
// ON that floor, so the "synchronizing" pill rode the spikes forever. 3+
// is structural; a residual lag of 2 costs at most ~66 ms of extra input
// latency at 1×, beneath perception in this genre.
export const SLEW_LAG_THRESHOLD = 3;
export const SLEW_AFTER_FIRES = 150;

// What `Session.submit` accepts: a command minus the stamp fields. Session
// fills `issuedAtTick` and `targetTick` based on the simCb tick at flush
// time, so callers can't accidentally stamp early-and-wrong.
export type LocalCommand = {
  readonly scope: CommandScope;
  readonly type: string;
  readonly payload: unknown;
};

export type SessionOptions = {
  // Fixed peer set for the Session's lifetime. Must include exactly one
  // local-human peer (typically `createSelfLoopPeer`); the rest are AI
  // and/or remote peers. Mid-session join / leave is out of scope per
  // sessions.md.
  readonly peers: readonly Peer[];
  readonly clock: Clock;
  readonly sim: SimAdapter;
  // Read-only galaxy snapshot getter. Forwarded to AiDriver.onTickCommitted.
  // Tests use a simple holder.
  readonly getSnapshot: () => Readonly<GalaxySnapshot>;
  // Default 3 (sessions.md). Must be ≥ 1 so the warmup window covers at
  // least one tick — otherwise simCb(0) would race against its own
  // loopback microtask.
  readonly inputDelay?: number;
  // Default 0. Loading a save passes the restored sim's tick so the
  // Scheduler resumes gating at the right number.
  readonly startTick?: number;
  // PauseMenu soft-pause. Forwarded to the Scheduler — see
  // `SchedulerOptions.softPausable`. Set true only for the no-remote-peer
  // (single-player) topology; `bootstrapSinglePlayerSession` does. Defaults
  // false so MP sessions ignore `setPaused`.
  readonly softPausable?: boolean;
  // Scale the effective input delay with the clock's speed multiplier so the
  // jitter budget stays constant in WALL-CLOCK terms. `inputDelay` is
  // denominated in ticks; at 4× a tick lasts a quarter as long, so a fixed
  // 3-tick delay leaves the network ~25 ms of one-way budget and the gate
  // stalls on every blip. With scaling, the effective delay is
  // `inputDelay × multiplier` (capped at MAX_SCALED_INPUT_DELAY), keeping
  // ~100 ms of budget at any speed. MP-only (`bootstrapSession` sets it for
  // `mode: 'mp'`): in SP every peer is in-process, the delay is latency-
  // irrelevant, and leaving the schedule untouched keeps replay fixtures
  // byte-identical. Each client scales its OWN send schedule independently —
  // the gate only requires that every (peer, tick) packet arrives, not that
  // peers agree on a delay, so asymmetric values cannot desync.
  readonly scaleInputDelayWithMultiplier?: boolean;
};

// Presentation-only health readout for the lockstep gate (the MP connection
// indicator polls it once per render frame). Denominated in fires/ticks, not
// milliseconds — the Session reads no wall clock (determinism contract); the
// UI layer converts using the tick rate it already knows.
export type SessionNetStats = {
  // Consecutive processed clock fires that committed no tick. 0 while
  // healthy; climbs while the gate waits on a remote peer's packets (the
  // player sees a frozen sim). The UI shows "waiting for peer" once this
  // crosses ~half a second's worth of fires.
  readonly stalledFires: number;
  // How many ticks the gate trails the local heartbeat. 0 in the steady
  // state; >0 while a post-stall backlog is draining (the catch-up loop
  // closes it within a few fires).
  readonly lagTicks: number;
  // The session's CURRENT actionable-lag threshold (multiplier-scaled) —
  // the same value the heartbeat slew uses. The UI compares lagTicks
  // against this instead of hardcoding its own constant, so the two
  // never disagree about what "lagging" means.
  readonly lagThresholdTicks: number;
  // The current effective input delay (ticks) — diagnostic context for
  // the net log / debugging.
  readonly inputDelayTicks: number;
};

export type Session = {
  start(): void;
  stop(): void;
  submit(cmd: LocalCommand): void;
  // Lockstep-gate health for the connection-quality UI. Cheap (two field
  // reads); safe to poll every render frame. See `SessionNetStats`.
  getNetStats(): SessionNetStats;
  // PauseMenu — hold / release the lockstep gate so the SP sim freezes
  // while the escape-key menu is open. Delegates to the Scheduler, which
  // honors it only in the no-remote-peer topology (`softPausable`); in MP
  // it is a no-op and the menu is overlay-only (sim keeps ticking). Safe to
  // call after stop() (no-op once the scheduler is disposed).
  setPaused(paused: boolean): void;
};

export function createSession(opts: SessionOptions): Session {
  const peers = opts.peers;
  const clock = opts.clock;
  const inputDelay = opts.inputDelay ?? DEFAULT_INPUT_DELAY;
  const startTick = opts.startTick ?? 0;
  const getSnapshot = opts.getSnapshot;

  if (inputDelay < 1) {
    // inputDelay 0 would require simCb(0) to observe its own loopback
    // microtask synchronously, which the loopback peer explicitly refuses.
    throw new Error(`createSession: inputDelay must be >= 1 (got ${inputDelay})`);
  }

  const seenIds = new Set<PeerId>();
  for (const peer of peers) {
    if (seenIds.has(peer.id)) {
      throw new Error(`createSession: duplicate peer id "${peer.id}" in peers[]`);
    }
    seenIds.add(peer.id);
  }

  // Cache the AiPeer subset once; the broadcast loop walks every peer
  // (including these) but the per-commit notifyTickCommitted fan-out only
  // needs the AI subset.
  const aiPeers: AiPeer[] = peers.filter(isAiPeer);

  const scheduler: Scheduler = createScheduler({
    peers,
    sim: opts.sim,
    startTick,
    softPausable: opts.softPausable ?? false,
  });

  const localPending: LocalCommand[] = [];
  const closeSubs: Unsubscribe[] = [];
  let started = false;
  let stopped = false;
  const scaleWithMultiplier = opts.scaleInputDelayWithMultiplier ?? false;

  // The look-ahead window in ticks for THIS fire. Fixed at `inputDelay`
  // unless multiplier scaling is on (see `scaleInputDelayWithMultiplier`).
  // Multiplier 0 paces simCb at base rate (clock.ts), so it scales as 1×;
  // sub-1× debug multipliers never widen past the base either.
  const effectiveInputDelay = (): number => {
    if (!scaleWithMultiplier) return inputDelay;
    const m = clock.getMultiplier();
    const pacing = m === 0 ? 1 : m;
    if (pacing <= 1) return inputDelay;
    return Math.min(MAX_SCALED_INPUT_DELAY, Math.round(inputDelay * pacing));
  };

  // Ring of the last `inputDelay` encoded packets, re-sent every emission on
  // each peer's OPTIONAL lossy lane (`Peer.sendUnreliable`). On a reliable+
  // ordered channel a single lost frame stalls the gate for a full SCTP
  // retransmit (plus head-of-line blocking); with the redundant window a
  // loss fills from a duplicate on the very next tick. The receiving
  // Scheduler already dedupes — last-write-wins on (peerId, tick) and stale
  // ticks are dropped — and the duplicates are byte-identical, so this is
  // pure recovery-latency, never a correctness path. Peers without a lossy
  // lane (loopback, AI — i.e. all of SP) are skipped, so SP traffic and the
  // replay canary are untouched.
  const recentPackets: Uint8Array[] = [];

  const sendPacketToAll = (bytes: Uint8Array): void => {
    recentPackets.push(bytes);
    const window = effectiveInputDelay();
    while (recentPackets.length > window) recentPackets.shift();
    for (const peer of peers) {
      peer.send(bytes);
    }
    for (const peer of peers) {
      if (peer.sendUnreliable === undefined) continue;
      for (const redundant of recentPackets) {
        peer.sendUnreliable(redundant);
      }
    }
  };
  // The Session's logical heartbeat — the next sim tick we broadcast input
  // for — decoupled from `core/clock.ts`'s free-running `currentTick`. It
  // advances once per *processed* clock fire and stamps every outgoing
  // packet's tick. Decoupling is load-bearing for the SP soft-pause: the
  // clock keeps firing while the gate is held, but the Session must NOT
  // advance its heartbeat during a pause — otherwise it would keep
  // broadcasting future-tick packets into the gate buffer while `nextTick`
  // froze, leaving commit-tick permanently behind clock-tick by the pause
  // duration. The visible symptom is post-resume input lag: a command
  // submitted on resume is stamped `localTick + inputDelay` but the gate is
  // still draining the pause-era backlog, so it commits seconds late. See
  // the soft-pause regression test in `__tests__/session.test.ts`.
  let localTick = startTick;

  // Consecutive processed fires with zero commits — the `SessionNetStats`
  // stall signal. Reset on any commit. Fire counts, never wall-clock.
  let stalledFires = 0;

  // LEAKY count of processed fires where the gate trailed the heartbeat by
  // at least the slew threshold (see SLEW_* comments — lagged fires add 1,
  // healthy fires drain 1, so jitter dips don't reset sustained lag). Fire
  // counts, never wall-clock.
  let laggedFires = 0;

  // The slew/UI lag threshold, multiplier-scaled like the input delay (a
  // fixed wall-clock offset is N× the ticks at N× speed).
  const lagThresholdTicks = (): number => {
    const m = clock.getMultiplier();
    const pacing = m === 0 || m < 1 ? 1 : m;
    return SLEW_LAG_THRESHOLD * pacing;
  };

  // Heartbeat anchor: `localTick` is HELD at `startTick` until the gate
  // commits its first tick, i.e. until lockstep is actually live. Without
  // the hold, a remote whose bootstrap finishes later (asset preload, RTT
  // probe, slower machine) lets the local heartbeat free-run through the
  // skew — and that gap becomes PERMANENT input lag: once the remote is
  // producing at tick rate, the gate commits at exactly the same rate the
  // heartbeat advances, so catch-up never gets a backlog to drain. Anchoring
  // to the first commit phase-locks both clients to the session's real
  // start, reducing the residual offset to ~one RTT. In-process topologies
  // (SP, replay) commit on the very first fire — their warmup packets are
  // already buffered — so the hold never engages and tick streams are
  // byte-identical.
  let firstCommitSeen = false;

  // The next tick this Session will emit a packet for. The send schedule's
  // single invariant: every tick number from `startTick` upward is sent
  // EXACTLY once per peer, in order, with no gaps — the gate at tick T needs
  // a packet stamped T from every peer, and a re-sent tick with different
  // contents could commit differently on the two clients. `nextSendTick`
  // makes the invariant explicit so the look-ahead window can WIDEN (emit
  // several ticks this fire) or NARROW (emit none and let `localTick` close
  // the gap) when the effective input delay changes with the speed
  // multiplier. Steady state emits exactly one packet per fire at
  // `localTick + effectiveInputDelay` — identical to the original fixed
  // schedule. Initialized by the warmup in `start()`.
  let nextSendTick = startTick;

  const broadcast = (tick: number): void => {
    // Stamp every accumulated command with the same `(issuedAtTick,
    // targetTick)` pair: they were all submitted within the wall-clock
    // window since the previous processed fire, so the player perceives
    // them as "issued at the same moment". `issuedAtTick` is the heartbeat
    // doing the stamping (= tick - inputDelay in the fixed-delay steady
    // state; the honest issue tick whenever the window is mid-resize).
    const issuedAt = localTick;
    const stamped: Command[] = localPending.map((cmd) => ({
      scope: cmd.scope,
      type: cmd.type,
      payload: cmd.payload,
      issuedAtTick: issuedAt,
      targetTick: tick,
    }));
    localPending.length = 0;
    sendPacketToAll(encodePacket({ tick, commands: stamped }));
  };

  // The clock argument is intentionally not taken: tick numbering is the
  // Session's `localTick`, not the clock's free-running counter (a no-arg
  // callback is assignable to `SimCallback`).
  const onClock = (): void => {
    if (stopped) return;
    // SP soft-pause: while the gate is held, hold the ENTIRE per-tick
    // protocol — do not broadcast and do not advance `localTick`. Skipping
    // the broadcast keeps the gate buffer from filling with future-tick
    // packets, and freezing the heartbeat keeps commit-tick aligned with it
    // on resume, so sim-time stops and resumes contiguously with no backlog.
    // (`scheduler.setPaused` only ever reports paused in the no-remote-peer
    // SP topology — galaxy-commands.md's reducer-level "pause is a concept"
    // is the MP-safe sibling; soft-pause is SP-only and may halt the
    // clock-driven protocol because there is no remote peer to keep in
    // lockstep.)
    if (scheduler.isPaused()) return;
    // Step 1+2 of the per-tick protocol: emit local packets up to the tick
    // `effectiveInputDelay()` ahead of the heartbeat. With a fixed delay this
    // sends exactly one packet (`nextSendTick == target`). When the delay
    // WIDENS (speed-up under multiplier scaling) it sends the filler ticks in
    // between too — the gap must be packeted or the gate would stall forever
    // on the never-sent ticks. When it NARROWS (slow-down) it sends nothing
    // and the gap closes by one tick per fire as `localTick` advances —
    // ticks already sent are never re-sent (see `nextSendTick`'s invariant).
    const target = localTick + effectiveInputDelay();
    let sentThisFire = false;
    while (nextSendTick <= target) {
      broadcast(nextSendTick);
      nextSendTick++;
      sentThisFire = true;
    }
    // While a narrowed window is still draining, locally-submitted commands
    // must not sit in the accumulator for the whole drain — emit them at the
    // schedule's current head (their latency equals the OLD, wider delay,
    // exactly what it was before the slow-down; idle fires keep closing the
    // gap).
    if (!sentThisFire && localPending.length > 0) {
      broadcast(nextSendTick);
      nextSendTick++;
    }
    // Step 3: try to commit. The packet for `localTick` was delivered by
    // every peer `inputDelay` heartbeats ago — see the warmup explanation in
    // the file header for why the first inputDelay ticks need a prologue.
    // `localTick` advances every processed fire (even when the gate stays
    // closed waiting on a slow remote peer — broadcasting must continue);
    // the commit notify only fires when a tick actually commits.
    //
    // Bounded catch-up (MAX_COMMITS_PER_CLOCK_FIRE): drain up to N gate-ready
    // ticks per fire so a post-stall backlog converges back to zero lag
    // instead of trailing `localTick` forever. Two stop conditions besides
    // the bound:
    //   - the gate isn't ready (normal "waiting on a peer" case);
    //   - the gate has caught up to the heartbeat (`committed > localTick`
    //     would overshoot). Without this guard the loop would drain to the
    //     EDGE of the buffer — committing ticks whose packets just arrived
    //     — which consumes the inputDelay jitter margin and re-stalls on
    //     the next blip. Converging to `nextTick == localTick + 1` restores
    //     the exact steady-state phase (commit tick T on the fire whose
    //     heartbeat is T).
    // In the steady state only one tick is ever both ready and ≤ localTick,
    // so this commits exactly once — identical to the pre-catch-up
    // behaviour, keeping SP / replay tick streams byte-for-byte unchanged.
    // The notify fan-out carries the tick that ACTUALLY committed (the
    // gate's tick, not `localTick` — the two diverge precisely when a
    // backlog exists).
    let commitsThisFire = 0;
    for (let n = 0; n < MAX_COMMITS_PER_CLOCK_FIRE; n++) {
      const committed = scheduler.getNextTick();
      if (committed > localTick) break;
      if (!scheduler.tryAdvance()) break;
      commitsThisFire++;
      const snap = getSnapshot();
      for (const ai of aiPeers) {
        ai.notifyTickCommitted(committed, snap);
      }
    }
    stalledFires = commitsThisFire === 0 ? stalledFires + 1 : 0;
    if (commitsThisFire > 0) firstCommitSeen = true;

    // Heartbeat slew (see SLEW_* constants): a small lag that persists for
    // a full window is structural — production-bound, not a drainable
    // backlog — so holding the heartbeat for one fire is the only way to
    // close it. Counted on the post-commit lag so a healthy steady state
    // (lag 0) never accumulates; the counter is LEAKY so jitter dips
    // through the threshold drain it instead of resetting it.
    const lag = localTick - scheduler.getNextTick() + 1; // post-increment lag
    laggedFires = lag >= lagThresholdTicks() ? laggedFires + 1 : Math.max(0, laggedFires - 1);
    const slewHold = laggedFires >= SLEW_AFTER_FIRES;
    if (slewHold) laggedFires = 0;

    // Hold the heartbeat until lockstep is live (see `firstCommitSeen`),
    // and for one fire per slew window while a structural lag persists.
    // Broadcasting above already ran, so the remote still receives our
    // warmup window and can open ITS gate — the hold cannot deadlock: both
    // sides sent ticks `startTick..startTick+delay` regardless.
    if (firstCommitSeen && !slewHold) localTick++;
  };

  return {
    start(): void {
      // Check `stopped` first — once a Session is stopped, restarting is
      // not supported (sessions.md). A second `start` after a clean stop
      // is a programming error, not idempotency.
      if (stopped) {
        throw new Error('Session.start: cannot restart a stopped Session');
      }
      if (started) {
        // Idempotent — matches `Clock.start()` and `LoopbackPeer.close()`.
        return;
      }
      started = true;

      // Warmup: emit empty local packets for the first `inputDelay` ticks
      // so the gate has packets at every tick once the clock starts firing.
      // AiPeers do their own matching warmup at construction time; both
      // sides converge once the loopback microtasks drain (which always
      // happens before the first rAF / scheduled clock frame). The warmup
      // uses the BASE delay — the clock multiplier is 1 at session start.
      for (let t = startTick; t < startTick + inputDelay; t++) {
        sendPacketToAll(encodePacket({ tick: t, commands: [] }));
      }
      nextSendTick = startTick + inputDelay;

      // Any peer dropping ends the session per sessions.md.
      for (const peer of peers) {
        closeSubs.push(
          peer.onClose(() => {
            // Re-entry guard inside stop() handles this safely; we just
            // need to wire the trigger.
            stop();
          }),
        );
      }

      clock.setSimCallback(onClock);
    },

    stop(): void {
      stop();
    },

    submit(cmd: LocalCommand): void {
      if (stopped) return;
      localPending.push(cmd);
    },

    getNetStats(): SessionNetStats {
      return {
        stalledFires,
        lagTicks: Math.max(0, localTick - scheduler.getNextTick()),
        lagThresholdTicks: lagThresholdTicks(),
        inputDelayTicks: effectiveInputDelay(),
      };
    },

    setPaused(paused: boolean): void {
      // Holds the lockstep gate (Scheduler.setPaused). While paused, `onClock`
      // freezes the whole per-tick protocol — it stops broadcasting AND stops
      // advancing `localTick` — so the gate buffer does not fill with
      // future-tick packets and commit-tick stays aligned with the heartbeat.
      // Resume continues from the exact tick it stopped on, with no backlog to
      // drain (the bug this avoids: a free-running clock would otherwise leave
      // commit-tick lagging by the pause duration, lagging every later input).
      // Honored only in the no-remote-peer SP topology per `softPausable`; a
      // hard no-op in MP, where the menu is overlay-only.
      scheduler.setPaused(paused);
    },
  };

  function stop(): void {
    if (stopped) return;
    stopped = true;
    // Only release the clock's simCb slot if `start()` actually claimed it.
    // The SceneManager constructs BattleScenes whose internal Session is
    // never started (the SceneManager drives ticks via `BattleScene.tick`
    // directly), then disposes them. Unconditional `setSimCallback(null)`
    // here would clobber whichever upstream simCb the host has subscribed
    // (e.g. the galaxy Session, or the SceneManager's own tick loop).
    if (started) {
      clock.setSimCallback(null);
    }
    for (const u of closeSubs) u();
    closeSubs.length = 0;
    scheduler.dispose();
    for (const peer of peers) {
      peer.close();
    }
  }
}
