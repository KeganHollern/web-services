// Battle world factory — wraps miniplex's `World` with the v1 component
// surface defined in ./types (docs/battle.md).
//
// Out of scope here: WeaponSystem firing, ProjectileSystem hit detection,
// DamageSystem, BattleScene seeding.

import { World } from 'miniplex';

import type { BattleEntity } from './types';

export type BattleWorld = World<BattleEntity>;

export function createBattleWorld(): BattleWorld {
  return new World<BattleEntity>();
}

export type {
  BattleEntity,
  Cooldown,
  Faction,
  Heading,
  Hp,
  HullRadius,
  Position,
  Projectile,
  Renderable,
  ShipInstanceLink,
  Target,
  Vec3,
  Velocity,
  Weapon,
} from './types';
