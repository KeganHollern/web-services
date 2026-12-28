import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  BoxGeometry,
  type BufferGeometry,
  Color,
  Group,
  type InstancedBufferGeometry,
  type InstancedMesh,
  Mesh,
  MeshStandardMaterial,
  type Object3D,
  Vector3,
} from 'three';

import { clearAssetRegistry, registerAsset } from '@assets/registry';
import { addShipEntity } from '@battle/spawn';
import { type BattleWorld, createBattleWorld } from '@battle/world';
import { EXHAUSTS } from '@content/exhausts';
import { weaponFor } from '@core/balance';
import type { ShipClassId } from '@core/types';

import { createBattleEffects, createDisplayClock, hitPoint } from '../battleEffects';
import { createParticlePool, type Particle } from '../battleEffects/particles';
import { shotClass } from '../battleEffects/shotClass';
import { MAX_PIECES, splitHull } from '../battleEffects/splitHull';
import { MAX_WRECKS } from '../battleEffects/wrecks';
import { disposeAll } from '../loader';

const CLASSES: readonly ShipClassId[] = ['frigate', 'cruiser', 'destroyer'];
const SIDES = ['charter', 'marshalate'] as const;

describe('display clock', () => {
  function clock() {
    let ms = 0;
    const c = createDisplayClock(() => ms);
    return { ...c, after: (step: number, tick: number) => ((ms += step), c.advance(tick)) };
  }

  test('runs smoothly between ticks and never ahead of the simulation', () => {
    const c = clock();
    let before = c.after(0, 10);
    for (let frame = 1; frame <= 120; frame++) {
      const tick = 10 + Math.floor(frame / 2);
      const time = c.after(1000 / 60, tick);
      expect(time).toBeLessThanOrEqual(tick);
      expect(time).toBeGreaterThanOrEqual(tick - 1);
      expect(time).toBeGreaterThanOrEqual(before);
      before = time;
    }
    expect(c.speed()).toBeCloseTo(1, 0);
  });

  test('stands still while the simulation is paused', () => {
    const c = clock();
    c.after(0, 50);
    for (let i = 0; i < 10; i++) c.after(1000 / 60, 50);
    const held = c.after(1000 / 60, 50);
    for (let i = 0; i < 300; i++) expect(c.after(1000 / 60, 50)).toBe(held);
  });

  test('measures fast forward', () => {
    const c = clock();
    c.after(0, 0);
    for (let frame = 1; frame <= 120; frame++) c.after(1000 / 60, frame * 2);
    expect(c.speed()).toBeCloseTo(4, 0);
  });

  test('continues at the current tick after time out of view, and after a reset', () => {
    const c = clock();
    c.after(0, 10);
    expect(c.after(5000, 160)).toBe(160);
    expect(c.after(16, 3)).toBe(3);
  });
});

test('every class of ship is known by its shot', () => {
  for (const c of CLASSES) expect(shotClass({ splashRadius: weaponFor(c).splashRadius })).toBe(c);
  expect(shotClass({ splashRadius: 12345 })).toBe('frigate');
});

test('every ship has its exhausts at the stern', () => {
  for (const side of SIDES) {
    for (const c of CLASSES) {
      expect(EXHAUSTS[side][c].length).toBeGreaterThan(0);
      for (const { at, radius } of EXHAUSTS[side][c]) {
        expect(at[2]).toBeGreaterThan(0);
        expect(radius).toBeGreaterThan(0);
      }
    }
  }
});

describe('splitting a hull', () => {
  function area(g: BufferGeometry): number {
    const p = g.getAttribute('position');
    const index = g.getIndex()!;
    const [a, b, c] = [new Vector3(), new Vector3(), new Vector3()];
    let sum = 0;
    for (let i = 0; i < index.count; i += 3) {
      a.fromBufferAttribute(p, index.getX(i));
      b.fromBufferAttribute(p, index.getX(i + 1)).sub(a);
      c.fromBufferAttribute(p, index.getX(i + 2)).sub(a);
      sum += b.cross(c).length() / 2;
    }
    return sum;
  }

  test('keeps all of the hull, in more pieces for a bigger ship', () => {
    const hull = new BoxGeometry(20, 6, 60, 3, 1, 9);
    for (const [i, c] of CLASSES.entries()) {
      const { geometry, centers, halfLength } = splitHull(hull, c);
      expect(centers.length).toBe([2, 3, MAX_PIECES][i]);
      expect(halfLength).toBe(30);
      expect(area(geometry)).toBeCloseTo(area(hull), 1);
    }
  });

  test('no triangle belongs to two pieces', () => {
    const { geometry, centers } = splitHull(new BoxGeometry(20, 6, 60), 'destroyer');
    const piece = geometry.getAttribute('aPiece');
    const index = geometry.getIndex()!;
    const seen = new Set<number>();
    for (let i = 0; i < index.count; i += 3) {
      const own = piece.getX(index.getX(i));
      seen.add(own);
      expect(piece.getX(index.getX(i + 1))).toBe(own);
      expect(piece.getX(index.getX(i + 2))).toBe(own);
    }
    expect(seen.size).toBe(centers.length);
  });

  test('knows the outline of the hull', () => {
    const { widthAt } = splitHull(new BoxGeometry(20, 6, 60), 'frigate');
    expect(widthAt(0)).toBeCloseTo(10 / 30);
    expect(widthAt(-0.99)).toBeCloseTo(10 / 30);
    expect(widthAt(1.2)).toBe(0);
  });
});

describe('place of a hit', () => {
  const ship = { position: { x: 0, y: 0, z: 0 }, heading: { x: 0, y: 0, z: -1 } };
  const shape = { halfLength: 40, widthAt: (a: number) => (Math.abs(a) > 1 ? 0 : 0.25) };

  test('from the side, the light goes on to the outline', () => {
    const p = hitPoint({ x: 24, y: 0, z: 5 }, { x: -3, y: 0, z: 0 }, ship, shape);
    expect(p.x).toBeCloseTo(10, 0);
    expect(p.z).toBeCloseTo(5);
  });

  test('above the hull, it stays where the shot ended', () => {
    const at = { x: 0, y: 0, z: -24 };
    expect(hitPoint(at, { x: 0, y: 0, z: 3 }, ship, shape)).toEqual({ x: 0, z: -24 });
  });

  test('a shot that would pass shows it at the closest point', () => {
    const p = hitPoint({ x: 20, y: 0, z: 10 }, { x: 0, y: 0, z: -3 }, ship, shape);
    expect(p.x).toBeCloseTo(20);
    expect(Number.isFinite(p.z)).toBe(true);
  });
});

describe('particle pool', () => {
  const particle = (born: number): Particle => ({
    kind: 'flash',
    x: 0,
    y: 0,
    z: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    born,
    life: 10,
    from: 1,
    to: 2,
    tint: new Color(),
    strength: 1,
  });

  test('never grows past its maximum, and draws nothing when all is over', () => {
    const pool = createParticlePool(8);
    for (let i = 0; i < 30; i++) pool.add(particle(i));
    pool.update(30);
    const mesh = pool.root.children[0] as Mesh<InstancedBufferGeometry>;
    expect(mesh.geometry.instanceCount).toBe(8);
    pool.update(100);
    expect(mesh.geometry.instanceCount).toBe(0);
    pool.dispose();
    expect(pool.root.children).toHaveLength(0);
  });
});

describe('in a battle', () => {
  beforeEach(() => {
    for (const side of SIDES) {
      for (const c of CLASSES) {
        registerAsset(`ship:${c}:${side}`, () =>
          new Group().add(new Mesh(new BoxGeometry(20, 6, 60), new MeshStandardMaterial())),
        );
      }
    }
  });
  afterEach(() => {
    disposeAll();
    clearAssetRegistry();
  });

  function battle() {
    const world = createBattleWorld();
    let tick = 100;
    const effects = createBattleEffects(world, () => tick);
    const named = (name: string): Object3D => effects.root.getObjectByName(name)!;
    return {
      world,
      effects,
      at: (t: number) => (tick = t),
      wrecks: () =>
        (named('BattleWrecks').children as InstancedMesh[]).reduce((n, m) => n + m.count, 0),
      particles: () =>
        (named('BattleParticles').children[0] as Mesh<InstancedBufferGeometry>).geometry
          .instanceCount,
    };
  }

  function ship(world: BattleWorld, shipClass: ShipClassId, side: 'charter' | 'marshalate', x = 0) {
    return addShipEntity(world, {
      factionId: side,
      shipClass,
      position: { x, y: 0, z: 0 },
      heading: { x: 0, y: 0, z: -1 },
      velocity: { x: 0, y: 0, z: -1 },
      hp: { current: 100, max: 100 },
    } as Parameters<typeof addShipEntity>[1]);
  }

  test('a lost ship breaks up for a while, a bigger one with more light', () => {
    const amounts = CLASSES.map((c) => {
      const b = battle();
      b.world.remove(ship(b.world, c, 'charter'));
      b.effects.update(100, 1);
      expect(b.wrecks()).toBe(1);
      const amount = b.particles();
      b.effects.update(100 + 260, 1);
      expect(b.wrecks()).toBe(0);
      expect(b.particles()).toBe(0);
      b.effects.dispose();
      return amount;
    });
    expect(amounts[0]!).toBeLessThan(amounts[1]!);
    expect(amounts[1]!).toBeLessThan(amounts[2]!);
  });

  test('wrecks have a fixed maximum', () => {
    const b = battle();
    for (let i = 0; i < 40; i++) b.world.remove(ship(b.world, 'cruiser', 'charter', i));
    b.effects.update(100, 1);
    expect(b.wrecks()).toBe(MAX_WRECKS);
    b.effects.dispose();
  });

  test('only a shot that reaches an enemy makes light', () => {
    const shot = (x: number, by: string) => ({
      position: { x, y: 0, z: 0 },
      velocity: { x: 3, y: 0, z: 0 },
      projectile: { ownerFaction: by, splashRadius: 0, damage: 1, ttl: 1, targetEntityId: 0 },
    });
    const light = (x: number, by: string): number => {
      const b = battle();
      ship(b.world, 'cruiser', 'marshalate');
      b.world.remove(b.world.add(shot(x, by) as unknown as Parameters<BattleWorld['add']>[0]));
      b.effects.update(100, 1);
      const n = b.particles();
      b.effects.dispose();
      return n;
    };
    expect(light(-10, 'charter')).toBe(1);
    expect(light(-300, 'charter')).toBe(0);
    expect(light(-10, 'marshalate')).toBe(0);
  });

  test('what ended out of view is not shown later', () => {
    const b = battle();
    b.world.remove(ship(b.world, 'destroyer', 'charter'));
    b.at(1000);
    b.effects.update(1000, 1);
    expect(b.wrecks()).toBe(0);
    expect(b.particles()).toBe(0);
    b.effects.dispose();
  });

  test('leaves the ships as they are', () => {
    const b = battle();
    const s = ship(b.world, 'destroyer', 'charter');
    ship(b.world, 'frigate', 'marshalate', 50);
    const before = JSON.stringify(b.world.entities);
    b.effects.update(100, 1);
    b.effects.update(101, 4);
    expect(JSON.stringify(b.world.entities)).toBe(before);
    expect(b.world.has(s)).toBe(true);
    b.effects.dispose();
  });

  test('dispose frees everything and stops listening', () => {
    const b = battle();
    const other = ship(b.world, 'frigate', 'marshalate', 50);
    b.world.remove(ship(b.world, 'destroyer', 'charter'));
    b.effects.update(100, 1);
    const alive = new Set<string>();
    b.effects.root.traverse((o) => {
      const mesh = o as InstancedMesh;
      if (!mesh.isMesh) return;
      const parts = { geometry: mesh.geometry, material: mesh.material as MeshStandardMaterial };
      for (const [name, part] of Object.entries(parts)) {
        const key = `${mesh.name} ${name}`;
        alive.add(key);
        (part as BufferGeometry).addEventListener('dispose', () => alive.delete(key));
      }
    });
    expect(alive.size).toBeGreaterThan(4);
    const scene = new Group().add(b.effects.root);
    b.effects.dispose();
    expect([...alive]).toEqual([]);
    expect(scene.children).toHaveLength(0);
    expect(() => b.world.remove(other)).not.toThrow();
  });
});
