# Battle backdrops

The pictures behind the battles. The files are in `public/battle-bg/`, everything about them is here:

- `pictures.ts` lists every picture: id (its kind and a number, such as `ice-1`), kind, file, and optionally its
  maker, source and license.
- `worlds.ts` says which world shows which picture. A world that isn't listed gets a picture of its kind, always the
  same one.

Each picture is a wide view of deep space, 16:9 (2752×1504 now): the planet small and off-center, its lit side toward
the middle (or its night side, if there are lights on it), the rest pinpoint stars. It hangs on a large plane behind the action, see `src/render/battleBackground.ts`.
On a 1440×900 screen only the middle 42 percent of the width shows, so planets are far bigger there than in the file.
Until a picture has loaded, or when it can't be, the game draws a planet of the same kind itself.

A picture has to go if it shows Earth, the Moon, Mars, Jupiter or another real body, recalls a place from a film, series
or game, or has smoke or haze hanging in space.

## Add, replace or remove a picture

- **Replace:** overwrite the file. If its name or type changes, change `file` in `pictures.ts` too.
- **Add:** put the file into `public/battle-bg/` and a line in `pictures.ts`. Give it to a world in `worlds.ts`, or leave it to the worlds
  that aren't listed.
- **Remove:** delete the file and its line. `tsc` then names the worlds in `worlds.ts` that still use it.

`src/galaxy/__tests__/systemBackground.test.ts` checks that list and files match.

## Make new ones in code

All pictures come from `scripts/make-backdrops.mjs`: planets with worn mountains, rivers, weather and city lights, one
recipe per picture in `scripts/backdrops/worlds.mjs`. The same recipe always gives the same picture. Needs ImageMagick.

```sh
# The pictures that have a recipe
node scripts/make-backdrops.mjs --list

# Some pictures, or every picture of a kind, about 15 seconds each
node scripts/make-backdrops.mjs city-1 ice-1
node scripts/make-backdrops.mjs desert
```

## WebP and dark skies

WebP turns a faint glow or grain in a dark sky into visible steps. Keep the sky one even color, and check a new picture
by brightening it: `magick city-1.webp -evaluate multiply 8 check.png`. `#030408` keeps its color in WebP, its
neighbors shift a little toward green.

## Git LFS

`.gitattributes` keeps `*.webp`, `*.jpg` and `*.png` in Git LFS; `git add` does the rest. Another type needs a line
there first.
