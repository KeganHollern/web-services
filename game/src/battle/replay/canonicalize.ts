// Canonical battle-world fingerprint for the replay-hash determinism
// canary. Per docs/determinism.md and docs/battle.md.
//
// Why this lives in `@battle/replay/` and not `@core/replay/`:
//   `core/` is forbidden from importing `@battle/`-flavoured types per
//   the layering rule documented in src/core/README.md (core has no
//   dependencies on other src/ modules). The hash *primitive* (FNV-1a 64)
//   is `@core/replay/hash.ts`; this file is the BattleWorld-aware
//   canonicalizer that calls into it.
//
// Iteration order:
//   - `world.with('position').entities` walks miniplex's bucket in
//     insertion order. This is the same order
//     `tests/determinism/harness.ts`'s `snapshotWorld` uses, and is the
//     only safe choice here: sorting by `world.id(e)` would trigger
//     miniplex's lazy-id assignment (line 527 of dist/miniplex.esm.js)
//     in `Array.prototype.sort`'s pair-visiting order, which is
//     implementation-defined per browser. Insertion order is stable
//     across browsers because `materializeBattle` and `addShipEntity`
//     insert ships in faction-id-sorted, ship-id-sorted order.
//   - Projectiles are spawned by WeaponSystem in the same iteration
//     pass as ship firing — also a fixed iteration order — so projectile
//     insertion order is also deterministic.
//
// What this canonicalizer covers (battle.md component surface):
//   - Position, Velocity, Heading (kinematics)
//   - Hp.{current, max}
//   - Faction.id
//   - Target.entityId (or 'null')
//   - Cooldown.ticksRemaining
//   - Projectile.{ownerFaction, damage, expiresAtTick, targetEntityId}
//   - hullRadius
//   - shipInstanceLink.{id, xp}
//
// What it deliberately excludes:
//   - `Renderable.meshTemplateId` — derivable from `shipClass` of the
//     entity's `shipInstanceLink`. Including it would couple the canary
//     to render-side mesh-template registry shape.
//   - `world.id(entity)` — lazy and browser-order-sensitive (see above).
//     Insertion-order index is the stable substitute, and we don't even
//     need that: the hash chains entity-emission together so position-in-
//     stream IS the implicit identity.
//
// Output format:
//   The canonical state is a multi-line string. Each entity is one line
//   with fields in fixed order, separated by `|`. The hash is FNV-1a 64
//   over this string. Returning the string alongside the hash lets the
//   canary diff component fields directly when divergence is detected: a
//   failing test points at the first divergent tick and the difference in
//   component state there.

import { Fnv1a64, type TickHash } from '@core/replay/hash';

import type { BattleWorld } from '../world';

// Stringify a number with full IEEE-754 precision. `Number.prototype.toString()`
// produces the shortest round-trippable form, which is identical across
// V8 / SpiderMonkey / JSC for finite numbers (ECMA-262 §6.1.6.1.13).
// Numbers are also mixed into the hash byte-for-byte via `updateNumber`
// so the canonical string is purely diagnostic — its formatting does not
// affect the hash.
function numStr(n: number): string {
  // Pin Infinity / NaN representations defensively. Sim code is required
  // to never produce these (battle.md), but a regression that does
  // should fail the canary with a readable string rather than `Infinity`
  // versus `inf` divergence.
  if (n === Infinity) return '+Inf';
  if (n === -Infinity) return '-Inf';
  if (Number.isNaN(n)) return 'NaN';
  return n.toString();
}

/**
 * Build the canonical state string for a battle world. Walks every
 * entity in insertion order; emits one line per entity. The string
 * format is stable for as long as the schemaVersion in fixture.ts
 * stays at its current value — adding a component field to the canary
 * surface is a fixture-schema bump.
 */
export function canonicalizeBattleWorld(world: BattleWorld): string {
  const entities = world.with('position').entities;
  const lines: string[] = [];
  let idx = 0;
  for (const e of entities) {
    const parts: string[] = [];
    parts.push(`@${idx}`);
    const p = e.position!;
    parts.push(`p=${numStr(p.x)},${numStr(p.y)},${numStr(p.z)}`);
    if (e.velocity !== undefined) {
      parts.push(`v=${numStr(e.velocity.x)},${numStr(e.velocity.y)},${numStr(e.velocity.z)}`);
    }
    if (e.heading !== undefined) {
      parts.push(`h=${numStr(e.heading.x)},${numStr(e.heading.y)},${numStr(e.heading.z)}`);
    }
    if (e.hp !== undefined) {
      parts.push(`hp=${e.hp.current}/${e.hp.max}`);
    }
    if (e.faction !== undefined) {
      parts.push(`f=${e.faction.id}`);
    }
    if (e.target !== undefined) {
      parts.push(`t=${e.target.entityId === null ? 'null' : e.target.entityId.toString()}`);
    }
    if (e.cooldown !== undefined) {
      parts.push(`c=${e.cooldown.ticksRemaining}`);
    }
    if (e.hullRadius !== undefined) {
      parts.push(`hr=${numStr(e.hullRadius)}`);
    }
    if (e.projectile !== undefined) {
      const pr = e.projectile;
      parts.push(
        `pr=of:${pr.ownerFaction},dmg:${pr.damage},exp:${pr.expiresAtTick},tgt:${pr.targetEntityId}`,
      );
    }
    if (e.shipInstanceLink !== undefined) {
      parts.push(`sl=${e.shipInstanceLink.id}/${e.shipInstanceLink.xp}`);
    }
    lines.push(parts.join('|'));
    idx++;
  }
  return lines.join('\n');
}

/**
 * Compute the per-tick hash over a battle world. Mixes every numeric
 * field byte-for-byte (preserving IEEE-754 bit patterns) and every
 * string identifier as UTF-16 code units. Returns the canonical state
 * alongside the hash so divergence reporting can diff component fields
 * directly.
 */
export function hashBattleWorld(tick: number, world: BattleWorld): TickHash {
  const entities = world.with('position').entities;
  const hasher = new Fnv1a64();

  // Stamp the tick number into the hash so two consecutive ticks with
  // identical world state still produce different fingerprints.
  hasher.updateInt(tick);

  let idx = 0;
  for (const e of entities) {
    // Insertion-order index goes into the hash so a permutation of
    // entities (which would be a determinism break) shifts the digest.
    hasher.updateInt(idx);

    const p = e.position!;
    hasher.updateByte(0x01); // tag: position
    hasher.updateNumber(p.x);
    hasher.updateNumber(p.y);
    hasher.updateNumber(p.z);

    if (e.velocity !== undefined) {
      hasher.updateByte(0x02);
      hasher.updateNumber(e.velocity.x);
      hasher.updateNumber(e.velocity.y);
      hasher.updateNumber(e.velocity.z);
    }
    if (e.heading !== undefined) {
      hasher.updateByte(0x03);
      hasher.updateNumber(e.heading.x);
      hasher.updateNumber(e.heading.y);
      hasher.updateNumber(e.heading.z);
    }
    if (e.hp !== undefined) {
      hasher.updateByte(0x04);
      hasher.updateInt(e.hp.current);
      hasher.updateInt(e.hp.max);
    }
    if (e.faction !== undefined) {
      hasher.updateByte(0x05);
      hasher.updateString(e.faction.id);
    }
    if (e.target !== undefined) {
      hasher.updateByte(0x06);
      hasher.updateInt(e.target.entityId === null ? -1 : e.target.entityId);
    }
    if (e.cooldown !== undefined) {
      hasher.updateByte(0x07);
      hasher.updateInt(e.cooldown.ticksRemaining);
    }
    if (e.hullRadius !== undefined) {
      hasher.updateByte(0x08);
      hasher.updateNumber(e.hullRadius);
    }
    if (e.projectile !== undefined) {
      hasher.updateByte(0x09);
      hasher.updateString(e.projectile.ownerFaction);
      hasher.updateInt(e.projectile.damage);
      hasher.updateInt(e.projectile.expiresAtTick);
      hasher.updateInt(e.projectile.targetEntityId);
    }
    if (e.shipInstanceLink !== undefined) {
      hasher.updateByte(0x0a);
      hasher.updateString(e.shipInstanceLink.id);
      hasher.updateInt(e.shipInstanceLink.xp);
    }
    // End-of-entity sentinel — guards against ambiguous concatenation
    // of consecutive entities (e.g. a missing component splicing two
    // entities into one indistinguishable field stream).
    hasher.updateByte(0xff);
    idx++;
  }

  return {
    tick,
    hash: hasher.digestHex(),
    canonical: canonicalizeBattleWorld(world),
  };
}
