// All sound effects, in two groups. A group's folder holds its audio files and
// their list, so a sound is replaced there and nowhere else.

import { battleSounds } from './battle';
import { interfaceSounds } from './interface';
import type { Sound } from './types';

export const SOUNDS = {
  battle: battleSounds,
  interface: interfaceSounds,
} as const satisfies Record<string, Readonly<Record<string, Sound>>>;
