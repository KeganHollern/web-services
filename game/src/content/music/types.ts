// What the game needs to know about a piece of music.

import type { Origin } from './origin';

export type MusicTrack = {
  /** Unique within the mood. Stays the same when the title changes. */
  readonly id: string;
  /** The imported audio file, which must lie in the mood's folder. */
  readonly file: string;
  /** What the music player shows. */
  readonly title: string;
  /**
   * Loudness of the whole file in LUFS, measured with `ffmpeg -af ebur128`.
   * Only a record: the game plays every file at the same volume, so a track
   * that differs much from its neighbours has to be corrected in the file.
   */
  readonly loudness: number;
  readonly origin: Origin;
};

/** A mood that plays its tracks one after the other, in random order. */
export type Mood = {
  /** The heading in the music player. */
  readonly label: string;
  readonly loop: false;
  readonly tracks: readonly MusicTrack[];
};

/**
 * The menu. It picks one track and repeats it, so the music player doesn't
 * offer these: a track chosen there plays until it ends.
 */
export type LobbyMood = {
  readonly label: string;
  readonly loop: true;
  /** `rare`: plays about once in a hundred times instead of the others. */
  readonly tracks: readonly (MusicTrack & { readonly rare?: true })[];
};
