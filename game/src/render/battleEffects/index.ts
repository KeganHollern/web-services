// Everything in a battle that is only light: exhaust, hits and the end of a ship.
//
// It listens to the battle's own world for shots and ships that are removed. The
// events the sounds use don't say which battle they come from, and a game can
// have several at once. The listener only takes notes; the light is made when the
// next frame is drawn. The simulation reads nothing from here, and nothing is
// written into its entities.
//
// All times are simulation ticks. An effect is born at the tick it happens and
// drawn at the time of the display clock, so it freezes with the simulation. At
// higher speeds effects last more ticks, or they would be over in a blink.

import { type Color, Group } from 'three';
import { screenColor } from '@assets/procedural/glowStreak';
import type { BattleWorld } from '@battle/world';
import { ENGINE_LIGHT } from '@content/sideColors';
import type { SideId } from '@content/text/sides';
import type { ShipClassId } from '@core/types';
import { createExhaustRenderer } from './exhaust';
import { scatter } from './hash';
import { createParticlePool } from './particles';
import { shotClass } from './shotClass';
import { createWreckRenderer, type HullShape, shipMatrix, type WreckStyle } from './wrecks';

export { createDisplayClock, type DisplayClock } from './displayClock';

type Vec = { readonly x: number; readonly y: number; readonly z: number };
const STILL: Vec = { x: 0, y: 0, z: 0 };
const copy = (v: Vec): Vec => ({ x: v.x, y: v.y, z: v.z });

/** A hit, by the class that fired. Sizes in world units, times in ticks. */
const HITS: Readonly<
  Record<ShipClassId, { radius: number; life: number; sparks: number; reach: number }>
> = {
  frigate: { radius: 8, life: 7, sparks: 0, reach: 0 },
  cruiser: { radius: 14, life: 10, sparks: 3, reach: 0.9 },
  destroyer: { radius: 24, life: 13, sparks: 7, reach: 1.1 },
};

type Loss = {
  readonly wreck: WreckStyle;
  /** The first flash. */
  readonly flash: number;
  /** Smaller ones that follow along the hull. */
  readonly bursts: number;
  readonly clouds: number;
  readonly cloudSize: number;
  readonly cloudLife: number;
  readonly fragments: number;
  readonly fragmentSpeed: number;
  readonly fragmentLife: number;
};

const LOSSES: Readonly<Record<ShipClassId, Loss>> = {
  frigate: {
    wreck: { life: 48, spread: 0.32, spin: 0.024 },
    flash: 20,
    bursts: 0,
    clouds: 4,
    cloudSize: 15,
    cloudLife: 48,
    fragments: 8,
    fragmentSpeed: 1,
    fragmentLife: 34,
  },
  cruiser: {
    wreck: { life: 78, spread: 0.34, spin: 0.013 },
    flash: 38,
    bursts: 2,
    clouds: 7,
    cloudSize: 24,
    cloudLife: 76,
    fragments: 15,
    fragmentSpeed: 1.15,
    fragmentLife: 48,
  },
  destroyer: {
    wreck: { life: 125, spread: 0.38, spin: 0.0065 },
    flash: 72,
    bursts: 6,
    clouds: 13,
    cloudSize: 38,
    cloudLife: 124,
    fragments: 30,
    fragmentSpeed: 1.35,
    fragmentLife: 82,
  },
};

/** What the listener notes down. Copies, because the simulation goes on with the originals. */
type Ship = {
  readonly shipClass: ShipClassId;
  readonly side: string;
  readonly position: Vec;
  readonly heading: Vec;
  readonly velocity: Vec;
};
type Event =
  | { readonly tick: number; readonly lost: Ship }
  | {
      readonly tick: number;
      readonly lost?: undefined;
      readonly by: ShipClassId;
      readonly side: string;
      readonly at: Vec;
      readonly flight: Vec;
      readonly target: Ship;
    };

/** Kept for a battle that is out of view. More than that is over before anyone looks. */
const MAX_EVENTS = 256;
/** In ticks. Longer than the longest effect at the highest speed. */
const LONGEST = 260;

export type BattleEffects = {
  readonly root: Group;
  /** Call once a frame with the time and speed of the display clock. */
  update(time: number, speed: number): void;
  dispose(): void;
};

export function createBattleEffects(world: BattleWorld, currentTick: () => number): BattleEffects {
  const root = new Group();
  root.name = 'BattleEffects';
  const exhaust = createExhaustRenderer(world);
  const wrecks = createWreckRenderer();
  const particles = createParticlePool();
  root.add(exhaust.root, wrecks.root, particles.root);

  let events: Event[] = [];
  let count = 0;

  const ships = world.with('position', 'heading', 'renderable', 'faction', 'hullRadius');

  const unsubscribe = world.onEntityRemoved.subscribe((e) => {
    const tick = currentTick();
    if (e.projectile !== undefined && e.position !== undefined) {
      const shot = e.projectile;
      const at = e.position;
      const isHit = (s: { faction: { id: string }; position: Vec; hullRadius: number }): boolean =>
        s.faction.id !== shot.ownerFaction &&
        (s.position.x - at.x) ** 2 + (s.position.y - at.y) ** 2 + (s.position.z - at.z) ** 2 <=
          s.hullRadius ** 2;
      // A shot that reached nobody just ends. One that destroyed its target doesn't need a
      // flash of its own.
      const hit = ships.entities.find(isHit);
      if (hit === undefined) return;
      events.push({
        tick,
        by: shotClass(shot),
        side: shot.ownerFaction,
        at: copy(at),
        flight: copy(e.velocity ?? STILL),
        target: note(hit),
      });
    } else if (e.renderable && e.faction && e.position && e.heading) {
      events.push({
        tick,
        lost: note({
          position: e.position,
          heading: e.heading,
          renderable: e.renderable,
          faction: e.faction,
          velocity: e.velocity,
        }),
      });
    }
    if (events.length > MAX_EVENTS) events = events.slice(-MAX_EVENTS / 2);
  });

  function note(e: {
    position: Vec;
    heading: Vec;
    renderable: { meshTemplateId: ShipClassId };
    faction: { id: string };
    velocity?: Vec;
  }): Ship {
    return {
      shipClass: e.renderable.meshTemplateId,
      side: e.faction.id,
      position: copy(e.position),
      heading: copy(e.heading),
      velocity: copy(e.velocity ?? STILL),
    };
  }

  function drawHit(e: Extract<Event, { lost?: undefined }>, stretch: number): void {
    const next = scatter(count++);
    const { radius, life, sparks, reach } = HITS[e.by];
    const tint = tintOf(e.side);
    const shape = wrecks.shape(e.target.shipClass, e.target.side);
    const { x, z } = hitPoint(e.at, e.flight, e.target, shape);
    const y = 2 + 3 * next();
    const move = e.target.velocity;
    const speed = Math.hypot(e.flight.x, e.flight.z) || 1;
    const dx = -e.flight.x / speed;
    const dz = -e.flight.z / speed;
    for (let i = 0; i < sparks; i++) {
      // Back towards where the shot came from, and to the sides.
      const away = (0.3 + 0.7 * next()) * reach;
      const spread = (next() - 0.5) * 2 * reach;
      particles.add({
        kind: 'spark',
        x,
        y,
        z,
        vx: move.x + (dx * away - dz * spread) / stretch,
        vy: (next() * 0.9 * reach) / stretch,
        vz: move.z + (dz * away + dx * spread) / stretch,
        born: e.tick,
        life: life * (1.2 + next()) * stretch,
        from: 0.3,
        to: 2.5 + 3 * next(),
        tint,
        strength: 1,
      });
    }
    // Later particles are drawn on top: the flash covers where the sparks begin.
    particles.add({
      kind: 'flash',
      x,
      y,
      z,
      vx: move.x,
      vy: 0,
      vz: move.z,
      born: e.tick,
      life: life * stretch,
      from: radius * 0.7,
      to: radius * (1 + 0.2 * next()),
      tint,
      strength: 1,
    });
  }

  function drawLoss(e: Extract<Event, { lost: Ship }>, stretch: number): void {
    const next = scatter(count++);
    const { shipClass, side, position: p, heading: h, velocity: v } = e.lost;
    const loss = LOSSES[shipClass];
    const { halfLength, widthAt } = wrecks.shape(shipClass, side);
    const tint = tintOf(side);
    const born = e.tick;
    /** A place on the hull. `a` along the ship, `b` across, both from -1 to 1. */
    const on = (a: number, b: number): Vec => {
      const across = b * widthAt(-a) * halfLength;
      return {
        x: p.x + h.x * a * halfLength - h.z * across,
        y: p.y + 2,
        z: p.z + h.z * a * halfLength + h.x * across,
      };
    };

    wrecks.add({
      shipClass,
      side,
      matrix: shipMatrix(p, h),
      velocity: v,
      born,
      style: {
        life: loss.wreck.life * stretch,
        spread: loss.wreck.spread / stretch,
        spin: loss.wreck.spin / stretch,
      },
      seed: next(),
    });

    for (let i = 0; i < loss.clouds; i++) {
      const a = ((i + next()) / loss.clouds) * 1.7 - 0.85;
      const b = next() * 2 - 1;
      const at = on(a, b * 0.5);
      const out = 0.12 + 0.2 * next();
      const size = loss.cloudSize * (0.65 + 0.6 * next());
      particles.add({
        kind: 'cloud',
        ...at,
        vx: v.x * 0.7 + (h.x * a * 0.5 - h.z * b) * (out / stretch),
        vy: (next() - 0.3) * (0.15 / stretch),
        vz: v.z * 0.7 + (h.z * a * 0.5 + h.x * b) * (out / stretch),
        born: born + next() * 4,
        life: loss.cloudLife * (0.7 + 0.3 * next()) * stretch,
        from: size * 0.3,
        to: size,
        tint,
        strength: 0.75 + 0.25 * next(),
      });
    }

    for (let i = 0; i < loss.fragments; i++) {
      const at = on(next() * 1.4 - 0.7, next() * 1.2 - 0.6);
      const turn = next() * Math.PI * 2;
      // Most are slow. A few get away.
      const speed = (loss.fragmentSpeed * (0.3 + 0.7 * next())) / stretch;
      particles.add({
        kind: 'spark',
        ...at,
        vx: v.x + Math.cos(turn) * speed,
        vy: ((next() - 0.35) * speed) / 2,
        vz: v.z + Math.sin(turn) * speed,
        born: born + next() * 5,
        life: loss.fragmentLife * (0.45 + 0.55 * next()) * stretch,
        from: 0.6 + 0.7 * next() ** 2,
        to: 2.5 + 4 * next(),
        tint,
        strength: 1,
      });
    }

    const flash = (at: Vec, size: number, delay: number, life: number): void =>
      particles.add({
        kind: 'flash',
        ...at,
        vx: v.x,
        vy: 0,
        vz: v.z,
        born: born + delay * stretch,
        life: life * stretch,
        from: size * 0.75,
        to: size,
        tint,
        strength: 1,
      });
    flash(on(-0.1, 0), loss.flash, 0, 9 + loss.flash * 0.12);
    for (let i = 0; i < loss.bursts; i++) {
      const at = on(next() * 1.6 - 0.8, next() * 1.4 - 0.7);
      flash(at, loss.flash * (0.25 + 0.2 * next()), 4 + (i + next()) * 5, 9 + 4 * next());
    }
  }

  return {
    root,
    update(time, speed) {
      const stretch = Math.sqrt(Math.min(4, Math.max(1, speed)));
      for (const e of events) {
        // It happened out of view and is over.
        if (time - e.tick > LONGEST) continue;
        if (e.lost === undefined) drawHit(e, stretch);
        else drawLoss(e, stretch);
      }
      events = [];
      exhaust.update(time);
      wrecks.update(time);
      particles.update(time);
      // Cut one class of ship a frame, until all that fight here are ready to break.
      for (const { renderable, faction } of ships.entities)
        if (wrecks.prepare(renderable.meshTemplateId, faction.id)) break;
    },
    dispose() {
      unsubscribe();
      events = [];
      exhaust.dispose();
      wrecks.dispose();
      particles.dispose();
      root.removeFromParent();
    },
  };
}

const tints = new Map<string, Color>();
function tintOf(side: string): Color {
  let tint = tints.get(side);
  if (tint === undefined) {
    tint = screenColor((ENGINE_LIGHT[side as SideId] ?? ENGINE_LIGHT.charter).glow);
    tints.set(side, tint);
  }
  return tint;
}

/**
 * Where to show a hit. The simulation gives every ship a round hull. From the side it ends
 * the shot before it reaches the real one, so the light goes on along the path of the shot
 * until it meets the outline. From ahead or astern the shot ends above the hull, and the
 * light stays there. A shot that would pass shows its hit where it comes closest.
 */
export function hitPoint(
  at: Vec,
  flight: Vec,
  ship: { readonly position: Vec; readonly heading: Vec },
  { halfLength, widthAt }: HullShape,
): { x: number; z: number } {
  const speed = Math.hypot(flight.x, flight.z);
  if (speed === 0) return { x: at.x, z: at.z };
  const { position: c, heading: h } = ship;
  let best = { x: at.x, z: at.z };
  let bestGap = Infinity;
  for (let way = 0; way <= halfLength && bestGap > 0; way++) {
    const x = at.x + (flight.x / speed) * way;
    const z = at.z + (flight.z / speed) * way;
    const along = -((x - c.x) * h.x + (z - c.z) * h.z) / halfLength;
    const across = Math.abs((z - c.z) * h.x - (x - c.x) * h.z) / halfLength;
    const gap = Math.max(across - widthAt(along), Math.abs(along) - 1);
    if (gap < bestGap) {
      bestGap = gap;
      best = { x, z };
    }
  }
  return best;
}
