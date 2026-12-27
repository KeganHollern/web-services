import type { Origin } from '../../music/origin';
import type { BattleSoundId, Sound } from '../types';

import flyBy from './near-miss-whoosh.ogg';
import impact from './projectile-impact.ogg';
import explosionLarge from './ship-explosion-large.ogg';
import explosionSmall from './ship-explosion-small.ogg';
import weaponCruiser from './weapon-fire-cruiser.ogg';
import weaponDestroyer from './weapon-fire-destroyer.ogg';
import weaponFrigate from './weapon-fire-frigate.ogg';

// Made by scripts/sounds/make-sounds.mjs, most of them with real recordings as raw material.
// Which piece of which recording goes where: ../licences.txt.
const changed = 'Cut, slowed down, filtered and mixed with sounds made in code.';

const hammer: Origin = {
  licence: 'cc-by-4.0',
  title: 'Mechanical spring hammer ATLAS 4 large',
  maker: 'Work With Sounds / Technical Museum of Slovenia',
  source: 'https://commons.wikimedia.org/wiki/File:WWS_MechanicalspringhammerATLAS4large.ogg',
  changed,
};
const fireworks: Origin = {
  licence: 'cc-by-4.0',
  title: 'Fireworks',
  maker: 'Work With Sounds / Torsten Nilsson',
  source: 'https://commons.wikimedia.org/wiki/File:WWS_Fireworks.ogg',
  changed,
};
const scrap: Origin = {
  licence: 'cc-by-4.0',
  title: 'Emptying steel scrap from a truck',
  maker: 'Work With Sounds / Technical Museum of Slovenia',
  source: 'https://commons.wikimedia.org/wiki/File:WWS_Emptyingsteelscrapfromatruck.ogg',
  changed,
};
const inCode: Origin = {
  licence: 'own',
  maker: 'Made in code for this game',
  source: 'scripts/sounds/battle.mjs',
};

const gun: Sound['origins'] = [hammer, fireworks];
const explosion: Sound['origins'] = [scrap, hammer, fireworks];

export const battleSounds: Readonly<Record<BattleSoundId, Sound>> = {
  weaponFrigate: { file: weaponFrigate, title: 'Frigate fires', origins: gun },
  weaponCruiser: { file: weaponCruiser, title: 'Cruiser fires', origins: gun },
  weaponDestroyer: { file: weaponDestroyer, title: 'Destroyer fires', origins: gun },
  explosionSmall: { file: explosionSmall, title: 'Small explosion', origins: explosion },
  explosionLarge: { file: explosionLarge, title: 'Large explosion', origins: explosion },
  impact: { file: impact, title: 'Shot hits', origins: [hammer] },
  flyBy: { file: flyBy, title: 'Shot flies past', origins: [inCode] },
};
