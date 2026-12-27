import { describe, expect, test, vi } from 'vitest';

import { addShipEntity } from '@battle/spawn';
import { createBattleWorld, type BattleWorld } from '@battle/world';

import { createEndView, driftOn, END_VIEW_MS } from '../battleEnd';

const FRAME = 16;

/** Runs frames until the view goes back; returns the milliseconds that took. */
function watch(ticksPerFrame: number, paused: (ms: number) => boolean = () => false): number {
  let ms = 0;
  let tick = 100;
  const view = createEndView(() => ms);
  view.start(tick);
  while (ms < 60_000) {
    ms += FRAME;
    if (!paused(ms)) tick += ticksPerFrame;
    if (view.isOver(tick, paused(ms))) return ms;
  }
  return Infinity;
}

describe('createEndView', () => {
  test('lasts the same time at every speed', () => {
    for (const speed of [1, 2, 4]) {
      expect(watch((speed * 30 * FRAME) / 1000)).toBeCloseTo(END_VIEW_MS, -2);
    }
  });

  test('waits while the game is paused', () => {
    expect(watch(0.5, () => true)).toBe(Infinity);
    expect(watch(0.5, (ms) => ms > 1000 && ms < 6000)).toBeCloseTo(END_VIEW_MS + 5000, -2);
  });

  test('is over at once when the game went on without being drawn', () => {
    const view = createEndView(() => 0);
    view.start(100);
    expect(view.isOver(100, false)).toBe(false);
    expect(view.isOver(5000, false)).toBe(true);
  });

  test('one late frame does not use up the time', () => {
    let ms = 0;
    const view = createEndView(() => ms);
    view.start(0);
    ms = 10_000;
    expect(view.isOver(10, false)).toBe(false);
  });

  test('can be used for one battle after the other', () => {
    let ms = 0;
    const view = createEndView(() => ms);
    view.start(0);
    for (; ms < END_VIEW_MS; ms += FRAME) view.isOver(0, false);
    view.start(0);
    ms += FRAME;
    expect(view.isOver(1, false)).toBe(false);
  });
});

describe('driftOn', () => {
  const still = { x: 0, y: 0, z: 0 };

  function ship(world: BattleWorld, x: number, vx: number): ReturnType<typeof addShipEntity> {
    return addShipEntity(world, {
      shipClass: 'frigate',
      factionId: 'charter',
      position: { x, y: 0, z: 0 },
      heading: { x: 1, y: 0, z: 0 },
      velocity: { ...still, x: vx },
    } as Parameters<typeof addShipEntity>[1]);
  }

  function shot(world: BattleWorld, x: number, vx: number, owner: string, expires: number): void {
    world.add({
      position: { x, y: 0, z: 0 },
      velocity: { ...still, x: vx },
      projectile: { ownerFaction: owner, expiresAtTick: expires },
    } as unknown as Parameters<BattleWorld['add']>[0]);
  }

  test('ships glide on and keep their health', () => {
    const world = createBattleWorld();
    ship(world, 0, 2);
    const [entity] = world.with('position', 'hp').entities;
    const before = entity!.hp.current;
    for (let t = 1; t <= 10; t++) driftOn(world, t);
    expect(entity!.position.x).toBe(20);
    expect(entity!.hp.current).toBe(before);
  });

  test('a shot ends when it runs out, or on a hull of the other side', () => {
    const world = createBattleWorld();
    ship(world, 500, 0);
    const gone = vi.fn();
    world.onEntityRemoved.subscribe((e) => gone(e.projectile?.ownerFaction, e.position?.x));
    shot(world, 0, 10, 'marshalate', 1000); // hits
    shot(world, 0, 10, 'charter', 80); // flies through its own side, runs out
    for (let t = 1; t <= 100; t++) driftOn(world, t);
    expect(gone).toHaveBeenCalledTimes(2);
    expect(gone.mock.calls[0]![0]).toBe('marshalate');
    expect(gone.mock.calls[0]![1]).toBeGreaterThan(400);
    expect(gone.mock.calls[0]![1]).toBeLessThanOrEqual(500);
    expect(gone.mock.calls[1]).toEqual(['charter', 800]);
    expect(world.with('hp').entities).toHaveLength(1);
  });
});
