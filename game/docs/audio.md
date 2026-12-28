# Music and sound

Sound only listens. The rules of the game say what happened, and this part, `src/audio/`, turns it into sounds. Nothing comes back, so the volume or a missing file can never change a game. It uses the library Howler.

## Files

| File | What it does |
| --- | --- |
| `src/audio/bus.ts` | `audioBus`: the list of all events that can make a sound |
| `src/audio/channels.ts` | The five volume controls |
| `src/audio/howl.ts` | `makeChannelHowl`: loads a file and connects it to its volume control. Also the limiter for the effects |
| `src/audio/music.ts` | Plays the music |
| `src/audio/musicDirector.ts` | Decides which kind of music fits |
| `src/audio/battleSfx.ts` | Sounds in a battle |
| `src/audio/spatial.ts` | Where a sound comes from, seen from the camera |
| `src/audio/galaxySfx.ts`, `buildSfx.ts`, `captureSfx.ts` | Sounds on the map |
| `src/audio/uiSfx.ts` | Sounds of buttons and panels |
| `src/audio/persistence.ts` | Remembers the volume; the key M |
| `src/audio/unlock.ts` | Waits for the first click |
| `src/content/music/` | The tracks, one folder for each mood |
| `src/content/sounds/` | The sound effects |
| `src/ui/audioMixerControls.ts` | The sliders |
| `src/ui/musicPlayer.ts` | The small music player in the game |
| `scripts/sounds/` | Makes the sound effects |
| `scripts/music/` | Makes the music files |

## The line between rules and sound

The rules may call `audioBus.emit`, but must not import Howler. `tests/audio.import-graph.test.ts` checks that. It keeps the rules free of anything that differs between two computers, see [determinism.md](./determinism.md).

The two players of an online game can hear different music.

## Events

| Event | Comes from | Sound |
| --- | --- | --- |
| `weapon.fired` | `src/battle/systems/weapon.ts` | A shot, one kind for each ship class |
| `ship.destroyed` | `src/battle/systems/damage.ts` | Small explosion for frigates and cruisers, large one for destroyers |
| `projectile.hit` | `src/battle/systems/projectile.ts` | A hit |
| `projectile.nearMiss` | the same | A shot passing close by, once for each shot at most |
| `build.queued`, `build.complete` | `src/app/galaxyHost.ts`, from the map | An order is taken, a ship is done |
| `capture.progress` | the same | A tick, at most once a second for each world |
| `planet.captured` | the same | A world changes hands |
| `selection.planet`, `selection.fleet` | `src/input/marquee.ts` | Something is selected. One sound, however many fleets |
| `route.confirmed` | `src/input/galaxyHandlers.ts` | Fleets get a target |
| `ui.button` | `src/ui/` | Buttons in the game |
| `ui.menuButton` | `src/ui/lobby/` | Buttons in the main menu |
| `ui.panel.open`, `ui.panel.close` | `src/ui/` | Panels |
| `ui.error` | `src/ui/` | A click that isn't possible |

Selecting and sending make their sound at the click and don't wait for the command to run. In an online game that would be noticeable.

An order for five ships plays its sound five times at once, so it is louder than an order for one.

## Volume

There are five controls. Four belong to a group of sounds, and `master` changes all of them.

| Control | At first |
| --- | --- |
| `master` | 100% |
| `music` | 60% |
| `sfx-battle` | 80% |
| `sfx-galaxy` | 80% |
| `sfx-ui` | 70% |

A change is heard at once, also in what is already playing. The sliders are in the settings of the main menu and in the pause menu. The key M turns everything off and on.

The values are stored in the browser's localStorage as `audio:state:v1`. If something in there is missing or wrong, all of it is ignored.

Browsers allow no sound before the first click or key. Until then `whenAudioUnlocked` collects everything that wants to play.

## Music

There are seven moods, and one of them plays at a time:

| Mood | When | Tracks |
| --- | --- | --- |
| `lobby` | Main menu | 2, one of them rare |
| `exploration` | Before the first battle, with 2 worlds or fewer | 5 |
| `peaceful` | No fighting | 3, and 2 from `lounge` |
| `tension` | 20 seconds after the last battle has ended | 3 |
| `war` | There is a battle somewhere | 3 |
| `battle` | The player watches a battle | 5 |
| `victory` | The game is over, for the winner and the loser | 2 |

If several fit, the order is `victory`, `battle`, `war`, `tension`, then `exploration` or `peaceful`. A more intense mood starts at once. A calmer one has to wait until the current one has played for 12 seconds, so the music doesn't jump back and forth.

Within a mood the tracks play in random order, and none plays twice in a row. There are 0.4 seconds of silence between two. When the mood changes, one fades into the other for 2 seconds. In the main menu one track repeats; once in a hundred times it is the rare one. In `peaceful`, one in six tracks comes from `lounge`.

Tracks are loaded while they play, one at a time. One that is over, or has faded out, stops loading.

**The music player** in the corner of the screen shows the title, goes to the next track, and lets the player choose one from a list. A chosen track plays to its end, whatever happens in the game. The music of the main menu isn't in the list.

### Changing the music

Each mood has a folder in `src/content/music/` with the files and an `index.ts` that lists them: title, file, loudness and origin. To add, replace or remove a track, change the file and its entry. `tests/audio.content.test.ts` fails if the two don't match. A mood without tracks stays silent and says so once in the console.

- **Origin.** `src/content/music/origin.ts` has the licenses that allow us to publish a file. Each entry says who made the music, where it is from, and the line that has to be shown for CC BY. Every track and every sound has one. The makers' own words are in text files next to the tracks.
- **Loudness.** The game plays every file at the same volume, so the file itself has to be right. The main menu is at -19 LUFS, the calm moods at -21, `tension` at -20, `war` and `victory` at -18 and `battle` at -17.
- **Format.** Opus in an Ogg file, about 90 to 97 kbit/s. The scripts in `scripts/music/` make them: `make-calm.mjs` and `war-music.mjs` from the original recordings, and `exploration.mjs`, `tension.mjs`, `war.mjs` and `battle.mjs` for the four tracks made in code.

## Sounds in a battle

**Where they come from.** Each sound has a place, and `panToCamera` puts it to the left or right, near or far, as seen from the camera. The battle camera is about 1,270 units away. With Howler's own values a battle would be silent from there, so `BATTLE_PANNER_ATTR` in `src/audio/battleSfx.ts` lets sounds carry further. All of its fields must be given, because Howler fails if one is missing.

**How many at once.** At most 32 shots sound at the same time. With the next one, the oldest stops. Explosions and hits have no limit.

**The limiter.** Equal shots in the same tick add up, and with 80 frigates up to 30 fire in one tick. A limiter in `src/audio/howl.ts` holds down everything above -3 dB, so the loudest moments don't distort. It works on the effects only, not on the music. One sound alone, or a fight of ordinary size, stays below it and isn't changed. Before making a battle sound louder or longer, listen to a whole salvo.

## Making the sound effects

All 19 are made by `scripts/sounds/make-sounds.mjs` from the recipes in `battle.mjs` and `interface.mjs`. One is made in code only. The others mix that with recordings under CC BY 4.0, whose addresses are in `recordings.mjs`. The recordings aren't in the repository, so the script needs a folder with them. `measure.mjs` checks the result.

The test page `?scene=audio` plays the music of the main menu, the map and a battle without a game.
