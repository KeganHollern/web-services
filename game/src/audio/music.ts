// Music subsystem — a context-aware playlist engine.
//
// Each "mood" (lobby / exploration / peaceful / tension / war / battle /
// victory) is backed by a LIST of streamed tracks. At any moment exactly one
// `Howl` is the active player. Within a mood the engine shuffles its track
// list and advances on the natural `end` event (short gap + short fade-in);
// on a mood change it crossfades (~2 s) from the active track into the new
// mood's next track. The peaceful rotation occasionally sprinkles in a
// lounge track for flavour.
//
// `setMusicScene('lobby'|'galaxy'|'battle')` is a thin facade over
// `setMusicMood` (see bottom of file) for the `SceneManager` adapter and the
// `?scene=audio` harness; the `musicDirector` (src/audio/musicDirector.ts) is
// what drives the finer galaxy moods from game context.
//
// How a track plays:
//   - `makeChannelHowl({ channel: 'music', ... })` registers every track Howl
//     with the `music` channel, so the volume slider / mute reach the live
//     track (channels.ts).
//   - The fresh-play `_playLock` workaround: a `fade()` issued during Howler's
//     html5 play-lock window is silently dropped, so the fade-in is deferred
//     to `once('play', ...)` (see `startPlayer`).
//   - The fade-out + scheduled-stop with cancellation, so overlapping
//     transitions clean themselves up.
//
// Determinism boundary (audio.md): this module is render-side. The sim never
// imports it (tests/audio.import-graph.test.ts enforces). `Math.random`
// (shuffle / lounge sprinkle / lobby easter egg) and `setTimeout` (fades,
// gaps) are all permitted here — none of it feeds the deterministic state
// hash. Tests inject a deterministic `rng` + a fake `MusicFactory` via
// `resetMusic({ factory, rng })`.

import type { Howl } from 'howler';

import { MOOD_IDS, MUSIC, type MoodId } from '@content/music';
import type { MusicTrack } from '@content/music/types';

import { getChannelState, unregisterChannelHowl } from './channels';
import { makeChannelHowl } from './howl';

// The lounge is not a mood the game can be in: its tracks take turns in the
// peaceful rotation (see `pickTrackFor`).
export type MusicMood = Exclude<MoodId, 'lounge'>;

// Crossfade length between moods (audio.md, Music). Exported so the
// manual harness in main.ts can pace its UI feedback.
export const MUSIC_CROSSFADE_MS = 2000;
// Fade-in for the next track inside the same mood — shorter than a mood
// change because the previous track has already ended (no overlap to mask).
export const MUSIC_TRACK_FADE_MS = 800;
// Silent gap between two tracks of the same mood, so the playlist breathes
// and the html5 file-boundary glitch is inaudible.
export const MUSIC_GAP_MS = 400;
// Chance that an advance within the peaceful rotation serves a lounge track
// instead of the next peaceful track (~1 in 6). Never back-to-back.
export const LOUNGE_SPRINKLE_CHANCE = 0.17;
// 1% of fresh sessions get the alternate lobby loop.
export const LOBBY_EASTER_EGG_PROBABILITY = 0.01;

// ---- Track collection --------------------------------------------------
// The tracks, their titles and their order come from `src/content/music/`.
// Streamed (`html5: true`), so only the current track is fetched at runtime.

const filesOf = (tracks: readonly MusicTrack[]): readonly string[] => tracks.map((t) => t.file);

// The addresses the rotation draws from. An empty list makes the mood degrade
// to silence — see `pickTrackFor` / `startPlayer`.
export const MUSIC_TRACKS: Readonly<Record<MusicMood, readonly string[]>> = {
  lobby: filesOf(MUSIC.lobby.tracks.filter((t) => t.rare !== true)),
  exploration: filesOf(MUSIC.exploration.tracks),
  peaceful: filesOf(MUSIC.peaceful.tracks),
  tension: filesOf(MUSIC.tension.tracks),
  war: filesOf(MUSIC.war.tracks),
  battle: filesOf(MUSIC.battle.tracks),
  victory: filesOf(MUSIC.victory.tracks),
};

// Kept apart from `MUSIC_TRACKS`: these are served now and then instead of a
// normal track, with their own shuffle state.
export const LOUNGE_TRACKS: readonly string[] = filesOf(MUSIC.lounge.tracks);
const LOBBY_RARE_TRACKS: readonly string[] = filesOf(
  MUSIC.lobby.tracks.filter((t) => t.rare === true),
);

export const MUSIC_MOODS: readonly MusicMood[] = MOOD_IDS.filter((id) => id !== 'lounge');

// ---- Track catalog (music player UI) ------------------------------------
// Every selectable track, grouped for the HUD music player
// (src/ui/musicPlayer.ts). `lobby` is deliberately NOT in the catalog: it is a
// `loop: true` menu track, and a manual selection ends "when the song
// completes" — a looping track never does.

export type MusicTrackGroup = Exclude<MoodId, 'lobby'>;

export type MusicCatalogEntry = {
  // `<group>/<track id>`, e.g. 'war/war-01'. Stable across builds, unlike the
  // hashed URL.
  readonly id: string;
  readonly title: string;
  readonly group: MusicTrackGroup;
  readonly url: string;
};

// The groups in display order, with their headings.
export const MUSIC_GROUPS: readonly {
  readonly group: MusicTrackGroup;
  readonly label: string;
}[] = MOOD_IDS.filter((id) => id !== 'lobby').map((group) => ({
  group,
  label: MUSIC[group].label,
}));

export const MUSIC_CATALOG: readonly MusicCatalogEntry[] = MUSIC_GROUPS.flatMap(({ group }) =>
  MUSIC[group].tracks.map((t) => ({
    id: `${group}/${t.id}`,
    title: t.title,
    group,
    url: t.file,
  })),
);

// ---- Howl seam ---------------------------------------------------------
// Structural subset of `Howl` we drive. Declared as an interface so the
// channel-aware wrapper (real path) and the test factory (mocked path) share
// one shape. `once('end')` is what the engine listens on to advance the
// playlist; `once('play')` carries the fresh-play fade-in (see `startPlayer`).
export interface MusicHowl {
  play(): unknown;
  stop(): unknown;
  fade(from: number, to: number, duration: number): unknown;
  volume(): number;
  volume(value: number): unknown;
  playing(): boolean;
  once(event: 'play' | 'end', handler: () => void): unknown;
}

// Test seam: tests pass a fake factory whose `load()` returns a recording
// stub; production binds the default that goes through `makeChannelHowl` (so
// each track Howl auto-registers with the `music` channel).
export interface MusicFactory {
  load(mood: MusicMood, trackUrl: string): MusicHowl;
  // Let go of a track for good. Without it, a stopped track would download on,
  // and keep one of the few html5 audio elements Howler has.
  unload?(howl: MusicHowl): void;
}

const defaultFactory: MusicFactory = {
  load: (mood, trackUrl) =>
    // `volume` comes from the channel registration `makeChannelHowl`
    // performs internally — passing it here would be overwritten (howl.ts).
    makeChannelHowl({
      src: [trackUrl],
      channel: 'music',
      html5: true,
      // Looping moods (lobby) sustain one track; playlist moods advance on
      // the `end` event, so they must not loop.
      loop: MUSIC[mood].loop,
      preload: true,
    }),
  unload: (howl) => {
    unregisterChannelHowl('music', howl as Howl);
    (howl as Howl).unload();
  },
};

// A single live track. `pendingStop` is set while a fade-out is in flight;
// `advanceTimer` is the inter-track gap timer. Both are cleared when the
// player is superseded or torn down.
type Player = {
  mood: MusicMood;
  howl: MusicHowl;
  // The bundled URL this player streams — keys the catalog lookup for the
  // now-playing readout.
  trackUrl: string;
  // True for a user-selected track (music player UI). A manual player holds
  // the deck against mood changes until its natural end (see setMusicMood /
  // handleTrackEnd).
  manual: boolean;
  pendingStop: ReturnType<typeof setTimeout> | null;
  advanceTimer: ReturnType<typeof setTimeout> | null;
};

type MusicRuntime = {
  factory: MusicFactory;
  rng: () => number;
  // Every live Howl — the active one plus any still fading out. `resetMusic`
  // walks this to stop everything; the scheduled-stop callback removes itself.
  players: Set<Player>;
  // The current audible/fading-in player for `current`.
  active: Player | null;
  current: MusicMood | null;
  // The active manual override, when the audible track was user-selected
  // (=== active while set). Mood changes are recorded but not acted on until
  // this player's natural end.
  manual: Player | null;
  // Shuffle bookkeeping, keyed by mood id (and the special keys below).
  queues: Map<string, string[]>;
  lastPlayed: Map<string, string>;
  // Guards "no two lounge tracks back to back" in the peaceful sprinkle.
  lastWasLounge: boolean;
};

const LOUNGE_KEY = '__lounge__';
const LOBBY_RARE_KEY = '__lobby_rare__';

let runtime: MusicRuntime = bootRuntime();
// Moods we've already warned about being empty — render-side log hygiene.
const warnedEmpty = new Set<MusicMood>();

function bootRuntime(
  factory: MusicFactory = defaultFactory,
  rng: () => number = Math.random,
): MusicRuntime {
  return {
    factory,
    rng,
    players: new Set(),
    active: null,
    current: null,
    manual: null,
    queues: new Map(),
    lastPlayed: new Map(),
    lastWasLounge: false,
  };
}

// ---- Change notification (music player UI) ------------------------------
// Fired whenever the audible track (or its manual flag) may have changed:
// track start, natural advance, skip, manual select/end, fade-to-silence,
// reset. Module-level (outside `runtime`) so a UI subscription survives
// `resetMusic`.
const musicChangeListeners = new Set<() => void>();

export function onMusicChange(listener: () => void): () => void {
  musicChangeListeners.add(listener);
  return () => musicChangeListeners.delete(listener);
}

function notifyMusicChange(): void {
  for (const l of [...musicChangeListeners]) l();
}

// What the music player widget renders. `id` is the catalog id when the
// track is catalog-selectable (null for a lobby track).
export type NowPlayingInfo = {
  readonly id: string | null;
  readonly title: string;
  readonly group: MusicTrackGroup | 'lobby';
  readonly manual: boolean;
};

type TrackInfo = Omit<NowPlayingInfo, 'manual'>;

// Every track the engine can play, by its URL.
const TRACK_INFO: ReadonlyMap<string, TrackInfo> = new Map<string, TrackInfo>([
  ...MUSIC.lobby.tracks.map((t) => [t.file, { id: null, title: t.title, group: 'lobby' }] as const),
  ...MUSIC_CATALOG.map((e) => [e.url, { id: e.id, title: e.title, group: e.group }] as const),
]);

export function getNowPlaying(): NowPlayingInfo | null {
  const p = runtime.active;
  if (p === null) return null;
  const info = TRACK_INFO.get(p.trackUrl);
  return info === undefined ? null : { ...info, manual: p.manual };
}

// Tear everything down (stop playback, clear pending stops + advance timers)
// and re-bind to the supplied factory / rng. Tests call this in `beforeEach`;
// production calls it once at audio bootstrap.
export function resetMusic(deps?: { factory?: MusicFactory; rng?: () => number }): void {
  for (const p of runtime.players) {
    if (p.pendingStop !== null) clearTimeout(p.pendingStop);
    if (p.advanceTimer !== null) clearTimeout(p.advanceTimer);
    release(p);
  }
  warnedEmpty.clear();
  runtime = bootRuntime(deps?.factory ?? defaultFactory, deps?.rng ?? Math.random);
  notifyMusicChange();
}

function release(p: Player): void {
  p.howl.stop();
  runtime.factory.unload?.(p.howl);
  runtime.players.delete(p);
}

// In-place Fisher-Yates using the injected rng.
function shuffle(arr: string[]): string[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(runtime.rng() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

// Draw the next track for a shuffle key, reshuffling on exhaustion and
// avoiding an immediate repeat of the last track across the cycle boundary.
// Returns null only when the source list is empty.
function nextFrom(key: string, tracks: readonly string[]): string | null {
  if (tracks.length === 0) return null;
  let queue = runtime.queues.get(key);
  if (queue === undefined || queue.length === 0) {
    queue = shuffle([...tracks]);
    const last = runtime.lastPlayed.get(key);
    if (queue.length > 1 && queue[0] === last) {
      const tmp = queue[0]!;
      queue[0] = queue[1]!;
      queue[1] = tmp;
    }
    runtime.queues.set(key, queue);
  }
  const track = queue.shift()!;
  runtime.lastPlayed.set(key, track);
  return track;
}

// Choose the next track URL for a mood. Lobby rolls the 1% easter egg; the
// peaceful rotation occasionally sprinkles a lounge track (never twice in a
// row). Returns null when the mood has no tracks (silence).
function pickTrackFor(mood: MusicMood): string | null {
  if (mood === 'lobby') {
    if (LOBBY_RARE_TRACKS.length > 0 && runtime.rng() < LOBBY_EASTER_EGG_PROBABILITY) {
      return nextFrom(LOBBY_RARE_KEY, LOBBY_RARE_TRACKS);
    }
    return nextFrom(mood, MUSIC_TRACKS.lobby);
  }
  if (
    mood === 'peaceful' &&
    LOUNGE_TRACKS.length > 0 &&
    !runtime.lastWasLounge &&
    runtime.rng() < LOUNGE_SPRINKLE_CHANCE
  ) {
    runtime.lastWasLounge = true;
    return nextFrom(LOUNGE_KEY, LOUNGE_TRACKS);
  }
  runtime.lastWasLounge = false;
  return nextFrom(mood, MUSIC_TRACKS[mood]);
}

function warnEmptyMood(mood: MusicMood): void {
  if (warnedEmpty.has(mood)) return;
  warnedEmpty.add(mood);
  console.warn(`[music] mood "${mood}" has no tracks — playing silence`);
}

function clearAdvanceTimer(p: Player): void {
  if (p.advanceTimer !== null) {
    clearTimeout(p.advanceTimer);
    p.advanceTimer = null;
  }
}

// Fade a player out over the crossfade window and schedule its stop. The
// player stays in `runtime.players` until the stop fires (then removes
// itself), so `resetMusic` can still reach it mid-fade.
function fadeOutAndStop(p: Player): void {
  clearAdvanceTimer(p);
  const from = p.howl.volume();
  p.howl.fade(from, 0, MUSIC_CROSSFADE_MS);
  if (p.pendingStop !== null) clearTimeout(p.pendingStop);
  p.pendingStop = setTimeout(() => {
    p.pendingStop = null;
    release(p);
  }, MUSIC_CROSSFADE_MS);
}

// Load + start a fresh player streaming `trackUrl`, fading it in over
// `fadeMs`. Sets it as the active player; `manual` marks (and registers) a
// user-selected override. Shared by the rotation path (`startPlayer`) and
// the music-player selection path (`playMusicTrack`).
function spinUpPlayer(mood: MusicMood, trackUrl: string, fadeMs: number, manual: boolean): void {
  const howl = runtime.factory.load(mood, trackUrl);
  const player: Player = {
    mood,
    howl,
    trackUrl,
    manual,
    pendingStop: null,
    advanceTimer: null,
  };
  runtime.players.add(player);
  runtime.active = player;
  runtime.manual = manual ? player : null;

  // Fresh-play `_playLock` workaround: Howler's html5 mode queues (and never
  // drains) a fade() issued while the play promise is in flight. Defer the
  // fade-in to the 'play' event so it runs after the lock clears. The
  // `runtime.active !== player` guard self-cancels a stale fade-in if the
  // mood changed (or the track advanced) before play resolved.
  howl.volume(0);
  howl.once('play', () => {
    if (runtime.active !== player) return;
    const targetVol = getChannelState('music').volume;
    howl.fade(0, targetVol, fadeMs);
  });
  // Playlist moods advance when the track ends; looping moods never fire
  // 'end' (loop:true), so the handler is harmless there but skipped for
  // clarity. A manual track always advances (manual selections are never
  // loop-loaded — the catalog excludes lobby).
  if (!MUSIC[mood].loop || manual) {
    howl.once('end', () => handleTrackEnd(player));
  }
  howl.play();
  notifyMusicChange();
}

// Start the next ROTATION track for `mood` (shuffle draw). No-op (silence)
// when the mood has no tracks.
function startPlayer(mood: MusicMood, fadeMs: number): void {
  const trackUrl = pickTrackFor(mood);
  if (trackUrl === null) {
    warnEmptyMood(mood);
    return;
  }
  spinUpPlayer(mood, trackUrl, fadeMs, false);
}

// Natural end of a playlist track → after a short gap, advance. A rotation
// track advances within its own mood; a manual track hands the deck back to
// the engine's CURRENT mood (which may have moved while the override held —
// that's the override contract: hold until the song completes, then resume
// whatever should be playing). Guards ensure a faded-out leftover or a mood
// that changed during the gap does not advance.
function handleTrackEnd(player: Player): void {
  if (runtime.active !== player) return;
  player.advanceTimer = setTimeout(() => {
    player.advanceTimer = null;
    if (runtime.active !== player) return;
    const mood = player.manual ? runtime.current : player.mood;
    release(player);
    runtime.active = null;
    runtime.manual = null;
    if (mood !== null) {
      startPlayer(mood, MUSIC_TRACK_FADE_MS);
    } else {
      notifyMusicChange();
    }
  }, MUSIC_GAP_MS);
}

// Drive the music to `mood`, crossfading from whatever is playing. Pass
// `null` to fade everything out (shutdown / "between scenes"). Same-mood
// calls are no-ops — the active track keeps playing and advancing.
//
// Manual-override interaction: while a user-selected track holds the deck
// (`playMusicTrack`), a mood change is RECORDED but not acted on — the
// override plays to its natural end, then `handleTrackEnd` resumes from the
// recorded mood. `null` (shutdown) is the exception: it silences everything,
// override included.
export function setMusicMood(mood: MusicMood | null): void {
  if (runtime.current === mood) return;
  runtime.current = mood;

  if (runtime.manual !== null && mood !== null) return;
  runtime.manual = null;

  const prevActive = runtime.active;
  runtime.active = null;
  if (prevActive !== null) {
    fadeOutAndStop(prevActive);
  }

  if (mood !== null) {
    startPlayer(mood, MUSIC_CROSSFADE_MS);
  } else {
    notifyMusicChange();
  }
}

// ---- Music player controls (src/ui/musicPlayer.ts) ----------------------

// Skip to the next rotation track. Inside a mood this is "next song"; while a
// manual override is playing it cancels the override and resumes the
// engine-driven rotation (the explicit escape hatch — selecting was a
// commitment only until you change your mind). No-op when the music is fully
// silenced (`current === null`).
export function skipMusicTrack(): void {
  const mood = runtime.current;
  if (mood === null) return;
  runtime.manual = null;
  const prevActive = runtime.active;
  runtime.active = null;
  if (prevActive !== null) {
    fadeOutAndStop(prevActive);
  }
  startPlayer(mood, MUSIC_TRACK_FADE_MS);
}

// Play a specific catalog track NOW, overriding the engine's choice until the
// track completes (then the rotation resumes from whatever mood is current at
// that point — see handleTrackEnd). Selecting another track while one
// override plays simply replaces it. Unknown ids are ignored.
export function playMusicTrack(id: string): void {
  const entry = MUSIC_CATALOG.find((e) => e.id === id);
  if (entry === undefined) return;
  const prevActive = runtime.active;
  runtime.active = null;
  if (prevActive !== null) {
    fadeOutAndStop(prevActive);
  }
  // Load under a real (non-looping) mood: lounge rides the peaceful channel
  // config, every other group IS its mood. Mark the track as this group's
  // last-played so the rotation won't echo it right back after the override.
  const loadMood: MusicMood = entry.group === 'lounge' ? 'peaceful' : entry.group;
  runtime.lastPlayed.set(entry.group === 'lounge' ? LOUNGE_KEY : entry.group, entry.url);
  spinUpPlayer(loadMood, entry.url, MUSIC_CROSSFADE_MS, true);
}

export function getCurrentMusicMood(): MusicMood | null {
  return runtime.current;
}

// ---- Backward-compat scene facade -------------------------------------
// The original 3-scene API. `SceneManager` (render/sceneManager.ts) and the
// `?scene=audio` harness call these; the `musicDirector` overrides the galaxy
// mood with finer context (peaceful/tension/war/exploration) at runtime.
export type MusicSceneId = 'lobby' | 'galaxy' | 'battle';

const SCENE_TO_MOOD: Readonly<Record<MusicSceneId, MusicMood>> = {
  lobby: 'lobby',
  galaxy: 'peaceful',
  battle: 'battle',
};

export function setMusicScene(scene: MusicSceneId | null): void {
  setMusicMood(scene === null ? null : SCENE_TO_MOOD[scene]);
}

export function getCurrentMusicScene(): MusicSceneId | null {
  const mood = runtime.current;
  if (mood === null) return null;
  if (mood === 'lobby') return 'lobby';
  if (mood === 'battle') return 'battle';
  // exploration / peaceful / tension / war / victory all live in galaxy view.
  return 'galaxy';
}

export const MUSIC_SCENES: readonly MusicSceneId[] = ['lobby', 'galaxy', 'battle'];
