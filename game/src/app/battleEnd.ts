// The moment after a battle that the player watches: the last ship breaks apart, what is left drifts
// on, and then the view goes back to the map. Only for the eye. The result is already on the map, and
// the battle's world belongs to nobody else any more.

import type { BattleWorld } from '@battle/world';

/** How long the player keeps looking at it, in real time. */
export const END_VIEW_MS = 2500;
// Enough for END_VIEW_MS at the highest speed. In a hidden tab the game can go on without a frame
// being drawn; whoever comes back later doesn't need to look at an empty battlefield.
const END_VIEW_MAX_TICKS = 320;
// One late frame shouldn't use up the time.
const MAX_FRAME_MS = 100;

export type EndView = {
  /** The watched battle ended at this tick. */
  start(tick: number): void;
  /** Call once a frame. True when it is time to go back to the map. Stands still while paused. */
  isOver(tick: number, paused: boolean): boolean;
};

export function createEndView(now: () => number = () => performance.now()): EndView {
  let endTick = 0;
  let last = 0;
  let shownMs = 0;
  return {
    start(tick) {
      endTick = tick;
      last = now();
      shownMs = 0;
    },
    isOver(tick, paused) {
      const t = now();
      if (!paused) shownMs += Math.min(t - last, MAX_FRAME_MS);
      last = t;
      return shownMs >= END_VIEW_MS || tick - endTick > END_VIEW_MAX_TICKS;
    },
  };
}

/** One tick for what is left of a finished battle: ships glide on, shots fly until they hit or run
 *  out. Nobody aims, fires or takes damage. */
export function driftOn(world: BattleWorld, tick: number): void {
  const ships = world.with('position', 'velocity', 'renderable', 'faction', 'hullRadius').entities;
  for (const { position, velocity } of ships) {
    position.x += velocity.x;
    position.y += velocity.y;
    position.z += velocity.z;
  }
  for (const shot of [...world.with('position', 'velocity', 'projectile').entities]) {
    const { position, velocity, projectile } = shot;
    position.x += velocity.x;
    position.y += velocity.y;
    position.z += velocity.z;
    const hit = ships.some(
      (ship) =>
        ship.faction.id !== projectile.ownerFaction &&
        (ship.position.x - position.x) ** 2 +
          (ship.position.y - position.y) ** 2 +
          (ship.position.z - position.z) ** 2 <=
          ship.hullRadius ** 2,
    );
    // The effects see it go, and draw a hit when there is a hull (render/battleEffects).
    if (hit || tick >= projectile.expiresAtTick) world.remove(shot);
  }
}
