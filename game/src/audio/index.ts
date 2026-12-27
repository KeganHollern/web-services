// Audio module barrel — public surface for the rest of the app.
//
// What lives here (audio.md):
//   - `audioBus`: the `mitt` event sink sim layers (battle/, galaxy/) emit
//     onto. Subscribers (the sound modules here, the HUD, tests) attach via
//     `audioBus.on(eventName, handler)`. See `bus.ts`.
//   - `channels.ts`: five-channel mixer state + per-channel Howl registry,
//     master gain delegated to `Howler.volume()` / `Howler.mute()`.
//   - `howl.ts`: channel-aware `new Howl({...})` wrapper that auto-registers
//     the resulting Howl with its channel.
//   - `music.ts`: streamed (`html5: true`) playlists + the `setMusicScene()`
//     crossfade adapter that `SceneManager` calls. `?scene=audio` in
//     `src/main.ts` is the page to try it by hand.
//
// Determinism boundary: nothing in this module is read by `core/`,
// `galaxy/`, or `battle/`. The import-graph test in `__tests__/` asserts the
// inverse — those sim layers must not import `howler`. Audio state stays
// render-side and is excluded from the determinism CI hash.

export * from './battleSfx';
export * from './buildSfx';
export * from './bus';
export * from './captureSfx';
export * from './channels';
export * from './galaxySfx';
export * from './howl';
export * from './music';
export * from './musicDirector';
export * from './persistence';
export * from './spatial';
export * from './uiSfx';
export * from './unlock';
