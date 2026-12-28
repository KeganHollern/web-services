// Canonical GalaxyState fingerprint for the cross-browser determinism CI
// (per sessions.md). This is the galaxy-side analogue of
// `@battle/replay/canonicalize`'s `hashBattleWorld` — the same layering
// rule that keeps `core/` free of `battle/` imports puts the galaxy
// canonicalizer here under `@galaxy/`.
//
// The recipe is the same (field-for-field, byte order, sort order) as in
// `src/ai/__tests__/state-hash.test.ts` (`hashGalaxyState`).
//
// The one addition over the recipe is the **reducer-level time multiplier**
// (galaxy-commands.md): a `time-control` command mutates no GalaxyState
// field, so without folding the multiplier into the hash a 2×/4× command
// would be invisible to the canary. The headless harness never touches
// `clock.setMultiplier` (the pacing effect is a production rAF concern) —
// it threads the reducer multiplier into the NEXT `galaxyTick` and into
// this hash, exactly as the round-trip test does, so the command is
// cross-engine observable without perturbing the manual tick stepping.
//
// Determinism contract: FNV-1a 64 over BigInt arithmetic
// (engine-identical), big-endian byte order, id-ascending iteration over
// every collection. No wall-clock, no Math.random, no transcendentals.
//
// No runtime imports from three, miniplex, DOM, or any browser-only API.

import type { SpeedMultiplier } from '@core/clock';
import { Fnv1a64, type TickHash } from '@core/replay/hash';
import type { Fleet, GalaxySnapshot, ShipInstance } from '@core/types';

export type GalaxyHashContext = {
  // Reducer-level speed multiplier in effect for the committed tick. Folded
  // into the hash so `time-control` (which mutates no GalaxyState field) is
  // observable to the canary. Defaults to 1.
  readonly multiplier?: SpeedMultiplier;
  // Number of galaxy-scoped commands the Scheduler flattened into this tick.
  // Carried only in the human-readable `canonical` string (not the hash) for
  // divergence forensics — it is a property of the input stream, not of the
  // resulting state, so two engines that agree on state must agree here too,
  // but a mismatch points the investigation at the command pipeline rather
  // than the reducer.
  readonly commandCount?: number;
};

/**
 * Bit-stable FNV-1a 64 over the canonical GalaxyState surface, stamped with
 * the committed tick index. The hash recipe pins:
 *   - header: tick, rngSeed, era, victoryRule, time multiplier
 *   - each Faction: id, credits, bankruptcy.{status, counter}
 *   - each Planet: id, systemId, ownerId, captureProgress, production.queue,
 *                  garrison
 *   - each Fleet: id, ownerFactionId, location, ships
 *   - each Hyperlane: id + endpoints
 *   - each Encounter: id, systemId, startedAtTick, battleSeed, participants
 * Every collection is iterated `id`-ascending (defense-in-depth: the sim
 * emits them sorted, and we re-sort here so a reducer that ever rebuilt a
 * collection unsorted would still hash stably).
 */
export function hashGalaxyState(
  tick: number,
  snapshot: Readonly<GalaxySnapshot>,
  ctx: GalaxyHashContext = {},
): TickHash {
  const multiplier = ctx.multiplier ?? 1;
  const h = new Fnv1a64();

  h.updateInt(tick);
  h.updateInt(snapshot.tick);
  h.updateNumber(snapshot.rngSeed);
  h.updateString(snapshot.era);
  h.updateString(snapshot.victoryRule);
  // Multiplier is one of {0, 0.2, 1, 2, 4}; route through updateNumber so the
  // 0.2 fractional case is captured at full IEEE-754 precision.
  h.updateNumber(multiplier);

  for (const f of sortById(snapshot.factions)) {
    h.updateByte(0x10);
    h.updateString(f.id);
    h.updateInt(f.credits);
    h.updateString(f.bankruptcy.status);
    h.updateInt(f.bankruptcy.counter);
  }

  for (const p of sortById(snapshot.planets)) {
    h.updateByte(0x20);
    h.updateString(p.id);
    h.updateString(p.systemId);
    h.updateString(p.ownerId ?? '<null>');
    h.updateNumber(p.captureProgress.progress);
    h.updateString(p.captureProgress.factionId ?? '<null>');
    // Occupation resistance drives credits (effectiveIncomeForPlanet), so it is
    // sim-relevant state and must enter the per-tick hash. Integer `?? 0` keeps
    // an unset field (test literals / pre-feature fixtures) hashing as 0.
    h.updateInt(p.occupationResistance ?? 0);
    // Traits can now change during play. Hash even sensor upgrades immediately;
    // omit empty lists to preserve every existing unmodified replay golden.
    if (p.modifiers !== undefined && p.modifiers.length > 0) {
      h.updateByte(0x21);
      h.updateInt(p.modifiers.length);
      for (const modifier of [...p.modifiers].sort()) h.updateString(modifier);
    }
    h.updateInt(p.production.queue.length);
    for (const order of p.production.queue) {
      h.updateString(order.id);
      h.updateString(order.shipClass);
      h.updateInt(order.creditsPaid);
      h.updateInt(order.ticksRemaining);
      h.updateInt(order.enqueuedAtTick);
    }
    h.updateInt(p.garrison.length);
    for (const ship of sortById(p.garrison)) {
      hashShip(h, ship);
    }
  }

  for (const fleet of sortById(snapshot.fleets)) {
    h.updateByte(0x30);
    h.updateString(fleet.id);
    h.updateString(fleet.ownerFactionId);
    hashFleetLocation(h, fleet);
    h.updateInt(fleet.ships.length);
    for (const ship of sortById(fleet.ships)) {
      hashShip(h, ship);
    }
    // Multi-hop route queue. Hashed ONLY when non-empty so single-hop fleets
    // (and every pre-multi-hop fixture, whose fleets have no `route`) hash
    // byte-identically to before this field existed. `route` is an ordered
    // sequence, so it is hashed in order — not sorted.
    if (fleet.route !== undefined && fleet.route.length > 0) {
      h.updateByte(0x31);
      h.updateInt(fleet.route.length);
      for (const systemId of fleet.route) {
        h.updateString(systemId);
      }
    }
  }

  for (const lane of sortById(snapshot.hyperlanes)) {
    h.updateByte(0x40);
    h.updateString(lane.id);
    h.updateString(lane.endpointASystemId);
    h.updateString(lane.endpointBSystemId);
  }

  h.updateInt(snapshot.encounters.length);
  for (const enc of sortById(snapshot.encounters)) {
    h.updateByte(0x50);
    h.updateString(enc.id);
    h.updateString(enc.systemId);
    h.updateInt(enc.startedAtTick);
    h.updateInt(enc.battleSeed);
    h.updateInt(enc.participants.length);
    for (const p of [...enc.participants].sort()) {
      h.updateString(p);
    }
  }

  return {
    tick,
    hash: h.digestHex(),
    canonical: canonicalString(tick, snapshot, multiplier, ctx.commandCount),
  };
}

// Human-readable canonical dump, printed ONLY for the first divergent tick by
// `formatDivergence` (@core/replay). Detailed on purpose: when Chromium and
// Firefox disagree, this is the forensic surface the engineer reads to find
// which planet flipped owner or which fleet stalled in transit. Built with a
// stable key order so two engines that agree on state produce identical text.
function canonicalString(
  tick: number,
  s: Readonly<GalaxySnapshot>,
  multiplier: SpeedMultiplier,
  commandCount: number | undefined,
): string {
  const lines: string[] = [];
  lines.push(
    `commit=${tick} galaxyTick=${s.tick} m=${multiplier}` +
      (commandCount === undefined ? '' : ` cmds=${commandCount}`),
  );
  for (const f of sortById(s.factions)) {
    lines.push(
      `  faction ${f.id}: credits=${f.credits} bankruptcy=${f.bankruptcy.status}/${f.bankruptcy.counter}`,
    );
  }
  for (const p of sortById(s.planets)) {
    const queue = p.production.queue
      .map((o) => `${o.id}:${o.shipClass}@${o.ticksRemaining}`)
      .join(',');
    const garrison = sortById(p.garrison)
      .map((sh) => sh.id)
      .join(',');
    lines.push(
      `  planet ${p.id}@${p.systemId} owner=${p.ownerId ?? '-'} ` +
        `capture=${p.captureProgress.factionId ?? '-'}:${p.captureProgress.progress} ` +
        `queue=[${queue}] garrison=[${garrison}] modifiers=[${[...(p.modifiers ?? [])].sort().join(',')}]`,
    );
  }
  for (const fleet of sortById(s.fleets)) {
    const route =
      fleet.route !== undefined && fleet.route.length > 0
        ? ` route=[${fleet.route.join('>')}]`
        : '';
    lines.push(
      `  fleet ${fleet.id} owner=${fleet.ownerFactionId} ` +
        `loc=${fleetLocationString(fleet)}${route} ships=[${sortById(fleet.ships)
          .map((sh) => sh.id)
          .join(',')}]`,
    );
  }
  for (const enc of sortById(s.encounters)) {
    lines.push(
      `  encounter ${enc.id}@${enc.systemId} started=${enc.startedAtTick} ` +
        `seed=${enc.battleSeed} participants=[${[...enc.participants].sort().join(',')}]`,
    );
  }
  return lines.join('\n');
}

function hashShip(h: Fnv1a64, ship: ShipInstance): void {
  h.updateString(ship.id);
  h.updateString(ship.shipClass);
  h.updateInt(ship.hp.current);
  h.updateInt(ship.hp.max);
  h.updateInt(ship.xp);
}

function hashFleetLocation(h: Fnv1a64, fleet: Fleet): void {
  if (fleet.location.kind === 'docked') {
    h.updateByte(0x01);
    h.updateString(fleet.location.systemId);
  } else {
    h.updateByte(0x02);
    h.updateString(fleet.location.fromSystemId);
    h.updateString(fleet.location.toSystemId);
    h.updateInt(fleet.location.transitProgress);
  }
}

function fleetLocationString(fleet: Fleet): string {
  if (fleet.location.kind === 'docked') {
    return `docked@${fleet.location.systemId}`;
  }
  return `transit ${fleet.location.fromSystemId}->${fleet.location.toSystemId}@${fleet.location.transitProgress}`;
}

function sortById<T extends { readonly id: string }>(xs: readonly T[]): T[] {
  return [...xs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
