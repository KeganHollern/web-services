// All music, by mood. A mood's folder holds its audio files and their list, so
// a track is added, replaced or removed there and nowhere else.

import { battle } from './battle';
import { exploration } from './exploration';
import { lobby } from './lobby';
import { lounge } from './lounge';
import { peaceful } from './peaceful';
import { tension } from './tension';
import type { LobbyMood, Mood } from './types';
import { victory } from './victory';
import { war } from './war';

/** Every mood, in the order of the music player: calm to intense, then extras. */
export const MUSIC = {
  lobby,
  exploration,
  peaceful,
  tension,
  war,
  battle,
  victory,
  lounge,
} as const satisfies Record<string, Mood | LobbyMood>;

export type MoodId = keyof typeof MUSIC;

export const MOOD_IDS = Object.keys(MUSIC) as readonly MoodId[];
