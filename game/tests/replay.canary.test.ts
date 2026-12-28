// @vitest-environment node
//
// Replay-hash determinism canary (Node-side / intra-process). It catches
// determinism regressions of the battle in the default test run
// (docs/determinism.md, The replay tests).
//
// What this suite asserts:
//   1. Running `tests/fixtures/replay/v0-battle-only.json` twice in the
//      same Node process produces an identical per-tick hash list. This
//      is the determinism CI floor — anything subtler than this would
//      already be a non-deterministic sim.
//   2. The fixture's hash list is non-degenerate: it has the right
//      length, the active-combat phase produces enough distinct hashes
//      to make the equality assertion meaningful, and it eventually
//      stabilises (post-end no-op) on a final hash. Without these
//      guards the equality test could pass vacuously.
//   3. A small permutation of the fixture (one ship's HP nudged) changes
//      the hash — sanity that the canary's hash function actually
//      fingerprints sim state, so test 1 above isn't comparing two
//      copies of the same constant.
//
// Why this lives at `tests/replay.canary.test.ts` (not under
// `tests/determinism/` or `tests/replay/`):
//   - `tests/determinism/` is the cross-browser float-equality harness —
//     it has its own Vitest config and CI job.
//   - `tests/replay/` houses the browser-driven canary
//     (`canary.browser.test.ts`) — those tests need a Vite server +
//     Playwright and run under the determinism Vitest config too.
//   - The Node-side canary is fast (~1-2 sec) and runs as part of the
//     default `pnpm test` lint-test job. Putting it at the top level of
//     `tests/` is consistent with `tests/battle-determinism.test.ts`'s
//     placement.
//
// Failure messaging:
//   On divergence the test prints the first differing tick + the
//   canonical state at that tick on both sides — actionable output, not
//   just a hash mismatch. The diff is built by `formatDivergence` from
//   `@core/replay/run` so the Node-side and browser-side canaries
//   produce identical formatting.

import * as fs from 'node:fs';
import * as path from 'node:path';

import { describe, expect, test } from 'vitest';

import {
  findFirstDivergence,
  formatDivergence,
  runReplay,
  type ReplayFixture,
  type TickHash,
} from '@core/replay';
import { createBattleReplayHost } from '@battle/replay';
import { createBattleWorld } from '@battle/world';
import { addShipEntity } from '@battle/spawn';
import { targetingSystem } from '@battle/systems/targeting';
import { movementSystem } from '@battle/systems/movement';
import { weaponSystem, allSolventFactionStatus } from '@battle/systems/weapon';
import { projectileSystem } from '@battle/systems/projectile';

const FIXTURE_PATH = path.resolve(process.cwd(), 'tests/fixtures/replay/v0-battle-only.json');

function loadFixture(file: string): ReplayFixture {
  const raw = fs.readFileSync(file, 'utf8');
  return JSON.parse(raw) as ReplayFixture;
}

async function runCanary(fixture: ReplayFixture): Promise<readonly TickHash[]> {
  return runReplay(fixture, createBattleReplayHost);
}

describe('replay-hash canary (Node intra-process)', () => {
  test('two runs of v0-battle-only produce identical per-tick hashes', async () => {
    const fixture = loadFixture(FIXTURE_PATH);

    const a = await runCanary(fixture);
    const b = await runCanary(fixture);

    // Hash lists must have the fixture's tick count exactly. A short
    // list would mean the gate stalled — a determinism break of its
    // own that the equality check below would not catch on its own.
    expect(a).toHaveLength(fixture.ticks);
    expect(b).toHaveLength(fixture.ticks);

    const diverge = findFirstDivergence(a, b);
    if (diverge !== null) {
      throw new Error(formatDivergence(a, b, diverge, { a: 'run-A', b: 'run-B' }));
    }
    expect(diverge).toBeNull();
  }, 30_000);

  test('hash list is non-degenerate (enough distinct fingerprints over the active phase)', async () => {
    // The 6-vs-6 frigate scenario completes in ~150 sim ticks of active
    // combat — projectiles, hits, deaths, retargets. Each of those is a
    // distinct world state, so the canary's hash list should carry many
    // distinct entries. Without this assertion test 1 above could pass
    // vacuously if (say) every entity were stuck stationary and the
    // canary hashed the same state for 600 ticks.
    const fixture = loadFixture(FIXTURE_PATH);
    const hashes = await runCanary(fixture);
    const distinct = new Set(hashes.map((h) => h.hash)).size;
    // Floor of 100 distinct hashes — generous headroom over the
    // expected ~150 active-combat ticks even if a future sim change
    // collapses some. If this drops, either the canary has lost
    // resolution (regression) or the fixture has stopped exercising
    // combat (also a regression).
    expect(distinct).toBeGreaterThanOrEqual(100);
  }, 30_000);

  test('mutating the fixture (one ship loses 1 HP) shifts the hash list', async () => {
    // Negative-control: prove the canary's hash function actually
    // fingerprints sim state. Without this, a degenerate hash that
    // collapsed everything to a constant would still pass test 1.
    const fixture = loadFixture(FIXTURE_PATH);
    const baseline = await runCanary(fixture);

    if (fixture.battle.spawn.kind !== 'explicit') {
      throw new Error('v0-battle-only fixture must use explicit spawn — this test depends on it.');
    }
    const [firstShip, ...rest] = fixture.battle.spawn.ships;
    if (firstShip === undefined) {
      throw new Error('v0-battle-only fixture must contain at least one ship');
    }
    const mutated: ReplayFixture = {
      ...fixture,
      battle: {
        ...fixture.battle,
        spawn: {
          kind: 'explicit',
          ships: [
            {
              ...firstShip,
              hp: { ...firstShip.hp, current: firstShip.hp.current - 1 },
            },
            ...rest,
          ],
        },
      },
    };
    const perturbed = await runCanary(mutated);

    // The lists must diverge at SOME tick. The perturbed ship enters
    // combat in the first few ticks; divergence should appear quickly,
    // but we don't pin a specific tick number to keep this robust to
    // balance changes.
    const diverge = findFirstDivergence(baseline, perturbed);
    expect(diverge).not.toBeNull();
  }, 30_000);

  test('battle resolves within the fixture tick budget (no steering stalemate)', () => {
    // Guards the role-based steering (capital firing line + frigate
    // strafing runs + lead-targeting). The scene.ts end-condition has NO
    // timeout — a battle only ends when one faction is fully eliminated — so a
    // movement model that lets an evenly-matched pair orbit forever (the
    // dumb-fire-vs-maneuvering-target failure mode) would hang the battle. The
    // ≥100-distinct-hashes assertion above does NOT catch that (an orbiting
    // pair keeps producing fresh hashes), so this test drives the fixture's
    // ships through the same four systems in the same order as scene.ts and
    // asserts the fight actually ENDS (≤1 faction with a live ship) before the
    // fixture's tick budget runs out. Lead-targeting is what makes this hold:
    // bolts connect against maneuvering targets, so HP drains to a decision.
    const fixture = loadFixture(FIXTURE_PATH);
    if (fixture.battle.spawn.kind !== 'explicit') {
      throw new Error('v0-battle-only fixture must use explicit spawn');
    }
    const world = createBattleWorld();
    for (const s of fixture.battle.spawn.ships) {
      addShipEntity(world, {
        factionId: s.factionId,
        shipClass: s.shipClass,
        position: { ...s.position },
        heading: { ...s.heading },
        velocity: s.velocity ? { ...s.velocity } : { x: 0, y: 0, z: 0 },
        hp: { ...s.hp },
        initialCooldownTicks: s.initialCooldownTicks ?? 0,
        shipInstanceId: s.shipInstanceId,
      });
    }

    const liveFactionCount = (): number => {
      const set = new Set<string>();
      for (const e of world.with('hp', 'faction', 'renderable').entities) {
        if (e.hp.current > 0) set.add(e.faction.id);
      }
      return set.size;
    };

    let resolvedAt = -1;
    for (let t = 0; t < fixture.ticks; t++) {
      targetingSystem(world, 1);
      movementSystem(world, 1);
      weaponSystem(world, 1, {
        currentTick: t,
        factionStatus: allSolventFactionStatus,
      });
      projectileSystem(world, 1, { currentTick: t });
      if (liveFactionCount() <= 1) {
        resolvedAt = t;
        break;
      }
    }

    // Must resolve strictly within the budget — not merely "not crash".
    expect(resolvedAt).toBeGreaterThanOrEqual(0);
    expect(resolvedAt).toBeLessThan(fixture.ticks);
  }, 30_000);
});
