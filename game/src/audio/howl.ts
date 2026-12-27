// Channel-aware `Howl` constructor wrapper (docs/audio.md).
//
// Wrapping the bare `new Howl({...})` call gives us two things:
//   1. The Howl is registered with its channel immediately, so the channel
//      module's volume / mute changes flow to it (channels.ts).
//   2. The initial `volume` is taken from the channel's current state rather
//      than hard-coded at the call site, so an asset created after the user
//      has already adjusted the slider doesn't ignore the change.
//
// There is one `Howl` per SFX asset (never per shot) — this
// helper is for the asset-load path, not the per-emit path.
//
// It also puts the limiter behind all sound effects, see `limitEffects`.

import { Howl, Howler, type HowlOptions, type PannerAttributes } from 'howler';

import { registerChannelHowl, type SfxChannelId } from './channels';

export type MakeHowlOptions = Omit<HowlOptions, 'volume'> & {
  readonly channel: SfxChannelId;
  // Spatial-falloff tuning applied via `Howl.pannerAttr()` after
  // construction. The Howler runtime accepts `pannerAttr` in the
  // constructor, but `@types/howler@2.2.x` omits it from `HowlOptions`
  // (it does include the `pannerAttr(...)` method on `Howl`), so we
  // route through the method to stay type-clean. Optional — channels
  // without spatial pan (UI, music) leave this unset.
  readonly pannerAttr?: PannerAttributes;
};

// Peaks above this level (dB) are held down, so that a whole fleet firing in the same
// tick doesn't clip. Everything below passes unchanged: one sound alone, and a fight of
// ordinary size, stay below it.
const LIMIT_DB = -3;
const LIMIT_RATIO = 20;

/** Connects `from` to the way out through the limiter. */
export function connectLimiter(context: BaseAudioContext, from: AudioNode): void {
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = LIMIT_DB;
  limiter.ratio.value = LIMIT_RATIO;
  limiter.knee.value = 0;
  // It looks 6 ms ahead, so 1 ms is in time for the first peak. But it starts out closed
  // and opens within a tenth of a second, which would swallow the very first click.
  // Closing slowly for a moment keeps it open.
  limiter.attack.setValueAtTime(1, context.currentTime);
  limiter.attack.setValueAtTime(0.001, context.currentTime + 0.05);
  limiter.release.value = 0.15;
  // The Web Audio standard makes every compressor louder by this much, 0.6 times what
  // it takes off a full-scale signal. Taken back here, or all sounds would get louder.
  const level = context.createGain();
  level.gain.value = 10 ** ((0.6 * LIMIT_DB * (1 - 1 / LIMIT_RATIO)) / 20);
  from.connect(limiter).connect(level).connect(context.destination);
}

let limited: AudioNode | null = null;

/**
 * Puts the limiter between Howler's master volume and the speakers. Only effects come
 * through there: music plays in `<audio>` elements (`html5`), past Web Audio. Howler
 * starts over with a new context when the first Howl is made, so this runs after every
 * one and does nothing if the limiter is already in place.
 */
function limitEffects(): void {
  // Both are missing without Web Audio, whatever the types say.
  const { ctx, masterGain } = Howler as Partial<Pick<typeof Howler, 'ctx' | 'masterGain'>>;
  if (!ctx || !masterGain || masterGain === limited) return;
  limited = masterGain;
  masterGain.disconnect();
  connectLimiter(ctx, masterGain);
}

export function makeChannelHowl(opts: MakeHowlOptions): Howl {
  const { channel, pannerAttr, ...howlOpts } = opts;
  // `registerChannelHowl` applies the channel's current volume + mute to the
  // Howl immediately, so passing `volume` here would just be overwritten.
  const howl = new Howl(howlOpts);
  limitEffects();
  if (pannerAttr !== undefined) {
    howl.pannerAttr(pannerAttr);
  }
  registerChannelHowl(channel, howl);
  return howl;
}
