// Encounter spawn pattern — `materializeBattle` drops the ships described by
// a `BattleConfig` into the miniplex world at deterministic, faction-arc-laid
// positions. Per docs/battle.md.
//
// Algorithm:
//   1. Center: (0, 0, 0); bounds [-500, 500]³ (encoded by core/seedBattle.ts).
//   2. Faction arcs: factions sorted by id ascending; faction i centered at
//      angle `2π·i/N` on a circle of radius `R = 300`.
//   3. Ship layout: a **battle line**, not an arc. Ships sorted by
//      ShipInstance.id ascending lay out along the line axis perpendicular to
//      the faction's radial (`axis = (−sin θ, cos θ)`), spaced by per-class
//      `battleLineSpacingFor` and centered on the anchor — a broadside line
//      facing the enemy across the origin. Capitals hold the back line at
//      radius `R`; skirmishers pull `skirmisherScreenOffset` units forward
//      (toward the enemy) to screen/lead the strafing runs (core/balance.ts
//      §1b).
//   4. Vertical position: `y = 0`. Combat is locked to the y=0 plane, which
//      keeps ships at one altitude for the camera.
//   5. Initial heading: `normalize(xz(battleOrigin - position))` — xz-plane
//      direction toward origin, `heading.y = 0`. Required by the yaw-only
//      rotation contract: a non-zero `heading.y` at spawn would persist
//      forever and drift ships out of plane.
//   6. Initial velocity: `heading * maxForwardSpeed(class)` (units / tick).
//   7. Cooldown stagger: `cooldown.ticksRemaining = hash(shipInstanceId) %
//      baseCooldownTicks` — volleys arrive in a phased staircase rather than a
//      synchronized salvo on tick 0. The hash is FNV-1a 32-bit on the stable
//      `ShipInstanceId`, identical across browsers.
//
// Determinism:
//   - All iteration is id-sorted (ascending). Two peers materialising the same
//     `BattleConfig` produce bit-identical entity positions.
//   - The starting positions use no random numbers. Reinforcements draw from
//     one stream per ship (see `spawnReinforcement`).
//   - `Math.cos` / `Math.sin` are called O(N) times at materialisation, NOT
//     in the per-tick path. Modern V8 / SpiderMonkey use fdlibm-derived libm
//     and agree to ULPs on the inputs we feed them — the same precedent
//     `targeting.ts`'s module-load `TURN_TRIG` relies on. Verified
//     bit-identical on Chromium 147 / Firefox 148 by `tests/determinism/` and
//     the replay canaries.
//
// No runtime imports from three, the DOM, or any browser-only API —
// battle/shares the determinism contract with core/ (determinism.md).

import {
  armorFor,
  battleLineSpacingFor,
  hpForClass as hpForClassBalance,
  hullRadiusFor,
  maxSpeedFor,
  shipRoleFor,
  skirmisherScreenOffset,
  weaponFor,
} from '@core/balance';
// `hullRadiusFor` is consumed by `addShipEntity` below (entity `hullRadius`
// field).
import { RngStream } from '@core/rng';
import type {
  BattleConfig,
  BattleConfigFaction,
  Bounds,
  FactionId,
  ShipClassId,
  ShipInstance,
  ShipInstanceId,
} from '@core/types';

import type { Vec3 } from './types';
import type { BattleWorld } from './world';

const SPAWN_RADIUS = 300;

// Combat is locked to the y=0 plane. Headings and velocities have no y
// (battle.md), so ships and projectiles that start at y=0 stay there. Ships at
// different altitudes would drift past each other out of range and blur past
// the camera.
const SPAWN_PLANE_Y = 0;

// 32-bit FNV-1a, used for the cooldown-stagger hash from battle.md. Same
// constants and browser-agnostic integer math (Math.imul + >>> 0) as
// `deriveBattleSeed` in `core/seedBattle.ts`.
const FNV_OFFSET_BASIS = 2166136261;
const FNV_PRIME = 16777619;

function fnv1aHash(input: string): number {
  let h = FNV_OFFSET_BASIS >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, FNV_PRIME) >>> 0;
  }
  return h >>> 0;
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

// Re-export so callers (`scene.ts` debug spawn, tests) still get the same
// import surface. The single source of truth lives in `core/balance.ts`: no
// combat number is written anywhere else.
export function hpForClass(shipClass: ShipClassId): number {
  return hpForClassBalance(shipClass);
}

// Add one ship-shaped entity to the battle world. Centralised so both the
// canonical materialise path and the debug random-spawn path produce
// identically-shaped entities (Position + Velocity + Heading + Hp + Faction +
// Renderable + Target + Weapon + Cooldown + hullRadius + armor — battle.md).
//
// `initialCooldownTicks` defaults to 0 (debug spawn opens able to fire); the
// canonical materialise path overrides with the per-ship FNV hash stagger
// from battle.md.
//
// Returns the entity handle so callers can mutate it in place (the test
// helpers wire `target.entityId` post-add). Capturing the handle from
// `world.add` is the only insertion-order-preserving way to enumerate
// entities — `world.with(...).entities` walks miniplex's reverse iterator,
// per the targeting/movement test helpers.
export function addShipEntity(
  world: BattleWorld,
  args: {
    factionId: FactionId;
    shipClass: ShipClassId;
    position: Vec3;
    heading: Vec3;
    velocity: Vec3;
    hp: { current: number; max: number };
    initialCooldownTicks?: number;
    // Galaxy-side ShipInstance link for survivor fold-back (battle.md).
    // Omitted by the lil-gui debug spawn path because those ships have no
    // galaxy counterpart; supplied by `materializeBattle` from
    // `BattleConfig.factions[].ships[].id`.
    shipInstanceId?: ShipInstanceId;
    shipInstanceXp?: number;
  },
): ReturnType<BattleWorld['add']> {
  const weapon = weaponFor(args.shipClass);
  const entity: Parameters<BattleWorld['add']>[0] = {
    position: { ...args.position },
    velocity: { ...args.velocity },
    heading: { ...args.heading },
    hp: { ...args.hp },
    faction: { id: args.factionId },
    renderable: { meshTemplateId: args.shipClass },
    target: { entityId: null },
    weapon: {
      damage: weapon.damage,
      range: weapon.range,
      baseCooldownTicks: weapon.baseCooldownTicks,
      projectileSpeed: weapon.projectileSpeed,
      projectileLifetimeTicks: weapon.projectileLifetimeTicks,
      splashRadius: weapon.splashRadius,
    },
    cooldown: {
      ticksRemaining: args.initialCooldownTicks ?? 0,
    },
    hullRadius: hullRadiusFor(args.shipClass),
    armor: armorFor(args.shipClass),
  };
  if (args.shipInstanceId !== undefined) {
    entity.shipInstanceLink = {
      id: args.shipInstanceId,
      xp: args.shipInstanceXp ?? 0,
    };
  }
  world.add(entity);
  world.id(entity); // Assign identity at insertion, never inside a sort comparator.
  return entity;
}

export function materializeBattle(world: BattleWorld, config: BattleConfig): void {
  const factions: readonly BattleConfigFaction[] = [...config.factions].sort(compareById);
  const N = factions.length;
  if (N === 0) return;

  for (let i = 0; i < N; i++) {
    const fac = factions[i] as BattleConfigFaction;
    const factionAngle = (2 * Math.PI * i) / N;
    const ships = [...fac.ships].sort(compareById);
    const K = ships.length;
    if (K === 0) continue;

    // Battle-line formation. The faction anchors at `(cos θ, sin θ)·R` on the
    // spawn circle; ships lay out along the line axis perpendicular to that
    // radial — `axis = (−sin θ, cos θ)` — so each fleet forms a broadside line
    // facing the enemy across the origin rather than an arc converging on a
    // point. Capitals hold the back line at radius `R`; skirmishers (frigates)
    // pull `skirmisherScreenOffset` units forward (smaller radius → toward the
    // enemy) so the frigate screen leads the strafing runs.
    const anchorX = Math.cos(factionAngle);
    const anchorZ = Math.sin(factionAngle);
    const axisX = -anchorZ;
    const axisZ = anchorX;

    // Lateral coordinate per ship: cumulative per-class spacing (adjacent ships
    // separated by the average of their two line spacings), then centered on
    // the anchor so the line straddles it symmetrically. O(K), exact.
    const lats = new Array<number>(K);
    let cursor = 0;
    for (let k = 0; k < K; k++) {
      if (k > 0) {
        const prev = battleLineSpacingFor((ships[k - 1] as ShipInstance).shipClass);
        const cur = battleLineSpacingFor((ships[k] as ShipInstance).shipClass);
        cursor += (prev + cur) / 2;
      }
      lats[k] = cursor;
    }
    let latSum = 0;
    for (const l of lats) latSum += l;
    const latMean = K > 0 ? latSum / K : 0;

    for (let k = 0; k < K; k++) {
      const ship = ships[k] as ShipInstance;
      const lat = (lats[k] as number) - latMean;

      // Skirmishers screen forward (toward the origin/enemy → smaller radius);
      // capitals hold the back line at the full spawn radius.
      const radius =
        shipRoleFor(ship.shipClass) === 'skirmisher'
          ? SPAWN_RADIUS - skirmisherScreenOffset
          : SPAWN_RADIUS;
      const px = anchorX * radius + axisX * lat;
      const pz = anchorZ * radius + axisZ * lat;

      // Combat is planar at y=0.
      const py = SPAWN_PLANE_Y;

      // Heading toward the battle origin's XZ projection (battle.md): yaw-only
      // (`heading.y = 0`), magnitude 1 across `(hx, hz)`. The yaw-only rotation
      // contract preserves `heading.y`, so a non-zero `heading.y` at spawn
      // would persist and drift ships out of plane. Positions sit at radius ≥
      // `SPAWN_RADIUS − skirmisherScreenOffset` from the origin, so `(px, pz)
      // != (0, 0)` and the normalisation is defined.
      const dx = -px;
      const dz = -pz;
      const len = Math.sqrt(dx * dx + dz * dz);
      const invLen = len === 0 ? 0 : 1 / len;
      const hx = dx * invLen;
      const hy = 0;
      const hz = dz * invLen;

      const speed = maxSpeedFor(ship.shipClass);

      // Cooldown stagger from battle.md: hash(shipInstanceId) %
      // baseCooldownTicks. Volleys arrive in a phased staircase rather than
      // a single synchronized salvo on tick 0.
      const baseCooldown = weaponFor(ship.shipClass).baseCooldownTicks;
      const initialCooldownTicks = fnv1aHash(ship.id) % baseCooldown;

      addShipEntity(world, {
        factionId: fac.id,
        shipClass: ship.shipClass,
        position: { x: px, y: py, z: pz },
        heading: { x: hx, y: hy, z: hz },
        velocity: { x: hx * speed, y: hy * speed, z: hz * speed },
        hp: { current: ship.hp.current, max: ship.hp.max },
        initialCooldownTicks,
        shipInstanceId: ship.id,
        shipInstanceXp: ship.xp,
      });
    }
  }
}

// Reinforcement spawn (battle.md). Add `ships` to the running battle
// `world` as new entities for `factionId`, deterministically placed on
// that faction's spawn edge of `Bounds`. Per battle.md:
//
//   2. Per-faction spawn edge from `(battleSeed, factionId)`. For v1's two
//      factions the edges resolve to the `+x` and `-x` faces of `Bounds`;
//      reinforcements arrive on the same face their faction's initial
//      `materializeBattle` arc anchored on (battle.md places factions on a
//      circle of radius 300; sorted-id faction 0 anchors at `(+300, 0, 0)`
//      ⇒ `+x` edge; faction 1 anchors at `(-300, 0, 0)` ⇒ `-x` edge). The
//      fiction is "ours come from our side".
//   3. Spawn jitter within edge: `(y, z)` sampled from
//      `rng(battleSeed, arrivalTick, shipInstanceId)`. The `arrivalTick`
//      salt prevents two sequential reinforcement waves from overlapping;
//      the `shipInstanceId` salt prevents two ships in the same wave from
//      co-locating.
//   4. Per-ship initial state:
//      - heading = normalize(battleOrigin - position); xz-plane only (the
//        same yaw-only contract the canonical materialize path enforces).
//      - velocity = heading * maxForwardSpeed.
//      - cooldown.ticksRemaining = baseCooldownTicks (fresh ships do not
//        open with an instant volley — they have to close to range first).
//      - target.entityId = null (re-acquired at next TargetingSystem).
//      - hp.current carried from the arriving ShipInstance.
//
// `factionSortIndex` is the 0-indexed position of `factionId` in the
// caller's `BattleConfig.factions` after id-sorting ascending — this is
// what selects the edge for the v1 deterministic mapping. The caller
// (`BattleScene.addReinforcement`) computes it from the stored
// `BattleConfig`. If the faction is not in the config's faction list,
// the caller passes `factionSortIndex = -1` and we fall back to the +x
// face — defensively, this still produces deterministic-from-seed output;
// in practice the caller is expected to validate the faction against
// `BattleConfig.factions` and drop the event before calling, so the
// fallback is a guardrail, not the primary path.
//
// Determinism:
//   - All RNG draws are per-ship sub-streams seeded from
//     `(battleSeed, 'reinforce', arrivalTick, shipInstanceId)`. Per-draw
//     salts keep unrelated streams apart.
//   - The face selection is integer-keyed off `factionSortIndex` mod the
//     v1 two-face encoding — no `Math.cos` / `Math.sin` calls in either
//     the per-tick or per-arrival path.
//   - Ships within a single arrival are processed in `ShipInstance.id`
//     ascending order; the caller sorts before passing.
//   - No reads of wall-clock time; no Math.random.
export function spawnReinforcement(
  world: BattleWorld,
  args: {
    factionId: FactionId;
    factionSortIndex: number;
    ships: readonly ShipInstance[];
    arrivalTick: number;
    battleSeed: number;
    bounds: Bounds;
  },
): void {
  if (args.ships.length === 0) return;
  // v1 two-face encoding: faction 0 → +x face; faction 1 → -x face. For
  // N≥3 we'd extend this to N evenly-spaced faces (or arcs on the bounds
  // sphere); the encoding here matches the faction anchors of the canonical
  // materialize path so the fiction lines up — charter reinforcements arrive
  // on the same side as the charter spawn arc, marshalate reinforcements on
  // the marshalate side.
  const useNegativeX = args.factionSortIndex >= 1;
  const faceX = useNegativeX ? args.bounds.min.x : args.bounds.max.x;
  // Sort by ShipInstance.id ascending so the per-ship RNG salts are
  // consumed in a peer-deterministic order. The caller (galaxy reducer)
  // produces id-sorted fleets per fleets.md, but re-sorting here is a
  // defensive invariant — a future caller that forgets to sort won't
  // silently break replay.
  const sortedShips = [...args.ships].sort(compareById);
  // Per-arrival RNG stream — keeps the salt tuple together so callers
  // don't need to thread the seed components separately. Each ship draws
  // its (y, z) from a per-ship sub-stream so adding or removing a ship in
  // the middle of a wave doesn't shift the rest of the wave's positions.
  for (const ship of sortedShips) {
    const rng = new RngStream(`${args.battleSeed}::reinforce::${args.arrivalTick}::${ship.id}`);
    // Reinforcements land on the y=0 combat plane. `z` still scatters
    // across the face so a multi-ship arrival doesn't stack into a
    // column; y isn't drawn (planar combat). The RNG draw order is z-only
    // — fixtures that pinned (y, z) hashes will drift, but the canary
    // asserts deterministic-across-runs rather than against a frozen
    // baseline.
    const py = SPAWN_PLANE_Y;
    const pz = rng.next() * (args.bounds.max.z - args.bounds.min.z) + args.bounds.min.z;

    // Heading toward origin's xz projection. Yaw-only (`heading.y = 0`)
    // per battle.md's rotation contract; the spawn `y` is preserved
    // forever, so a non-zero `heading.y` here would drift the ship out
    // of plane.
    const dx = -faceX;
    const dz = -pz;
    const len = Math.sqrt(dx * dx + dz * dz);
    // Bounds is 1000³ at v1 defaults (`defaultBattleBounds` in
    // `core/balance.ts`), so `faceX = ±500` and `dx² + dz² >= 500²`
    // strictly — `len === 0` is unreachable. The defensive branch matches
    // the canonical materialize path and the lil-gui debug spawn path.
    const invLen = len === 0 ? 0 : 1 / len;
    const hx = dx * invLen;
    const hy = 0;
    const hz = dz * invLen;

    const speed = maxSpeedFor(ship.shipClass);
    const baseCooldown = weaponFor(ship.shipClass).baseCooldownTicks;

    addShipEntity(world, {
      factionId: args.factionId,
      shipClass: ship.shipClass,
      position: { x: faceX, y: py, z: pz },
      heading: { x: hx, y: hy, z: hz },
      velocity: { x: hx * speed, y: hy * speed, z: hz * speed },
      hp: { current: ship.hp.current, max: ship.hp.max },
      // Fresh ship — full cooldown before its first volley (battle.md).
      // Departing from the canonical materialize path's FNV-staggered
      // cooldown is intentional: a synchronized wave that arrives behind
      // enemy lines and immediately opens fire would feel teleport-y;
      // staggering the first volley keeps the strategic flavor (`fleets
      // sent late arrive late, in space`).
      initialCooldownTicks: baseCooldown,
      shipInstanceId: ship.id,
      shipInstanceXp: ship.xp,
    });
  }
}

// Pick a debug-spawn position inside `bounds`: `x` and `z` are uniform across
// the supplied bounds (the lil-gui debug button intentionally scatters ships
// across the arena rather than hugging the faction arcs). `y` is pinned to
// the y=0 combat plane, so debug ships spawn co-planar with
// `materializeBattle` output. RNG draw order is x → z (no y draw); fixtures
// that pinned the previous x → y → z stream will drift.
export function randomDebugSpawnPosition(rng: RngStream, bounds: Bounds): Vec3 {
  const x = rng.next() * (bounds.max.x - bounds.min.x) + bounds.min.x;
  const z = rng.next() * (bounds.max.z - bounds.min.z) + bounds.min.z;
  return { x, y: SPAWN_PLANE_Y, z };
}
