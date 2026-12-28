# Ship recipe

How to make a ship model with a script. No 3D program is needed. The result is a small GLB file.

The six ships in the game were made this way: `tools/ships/designs/charter-frigate.mjs` and so on, one file for each ship. `charter-frigate.mjs` is the shortest. Pictures of them are in `tools/ships/renders/`.

## Set up once

```sh
cd tools/ships && pnpm install --ignore-workspace
```

The tools have their own `package.json`, so the game gets no new packages. `render.mjs` makes its pictures in a Chromium-based browser that has to be running already, with `--remote-debugging-port=9333`. Set `BROWSER_PORT` for another port.

## Steps

1. **Read `style-guide.md` and start from the side's shape**: prow, swept arms or shoulders, engines, tiers. It has to look like a spaceship first. Don't begin with an idea such as a wall, a hall or a mast.
2. **Make three rough shapes** in one design file with `variants` (`designs/style-d-forms-marshalate.mjs` shows how). Hulls and beams only, no detail.
   `node tools/ships/render.mjs my-concepts --silhouettes`
3. **Pick one by its black shape from above.** In a battle a destroyer is about 65 pixels long. Can you tell which end is the front? Would you confuse it with another ship?
4. **Build the big forms** in `designs/<ship>.mjs`: hulls, gaps, engines. Render, look, fix. Don't add detail to a shape that isn't good yet.
5. **Add detail in this order:** plates, one machinery area, turrets, windows, small parts.
6. **Render the sheet and look at it.** Expect five or more rounds.
   `node tools/ships/render.mjs <ship>`
7. **Build the file into the ship's folder:** `node tools/ships/build.mjs <ship> --out src/content/ships/<side>-<class>/<side>-<class>.glb`. Without `--out` it goes to `tools/ships/out/`, which git ignores.
8. **Put it into the game** and check it there (both below).

## A small ship

```js
import { createShip, greebles, hull, line, nozzle, plates, slab, turret } from '../kit/index.mjs';

function build() {
  const ship = createShip();
  const body = hull({
    at: [-40, -20, 30, 40], // stations along z, nose first
    section: (z) =>
      slab({
        w: line([[-40, 8], [-20, 20], [40, 18]])(z),
        h: line([[-40, 5], [-20, 12], [40, 12]])(z),
        top: [5, 4], // bevel: across, up
      }),
  });
  body.pocket('top', { name: 'well', s: [0.2, 0.8], z: [0, 20], depth: 2 }); // before add
  ship.add(body, { paint: 'seam' }); // the hull itself is what shows between the plates

  const frames = [-20, -8, 0, 20];
  for (const s of ['topLeft', 'topRight', 'left', 'right', 'bottomLeft', 'bottomRight', 'bottom'])
    ship.add(plates(body, s, { z: [-39, 39], frames, seed: 1 }));
  ship.add(plates(body, 'top', { z: [-39, 0], frames, columns: 2, seed: 2 }));
  ship.add(plates(body, 'top', { z: [20, 39], frames, columns: 2, seed: 3 }));
  ship.add(greebles(body, 'well', { z: [1, 19], size: 3, seed: 4 }));
  ship.add(turret({ size: 5 }), { at: body.frame('top', 0.5, -12, { lift: 0.2 }) });
  ship.add(nozzle({ r: 4.5, length: 6, hood: 2 }), { at: [0, 0, 39] });
  return ship;
}

export default { name: 'my-frigate', class: 'frigate', build };
```

## Kit reference

`-Z` is the nose, `+Y` is up, `+X` is starboard. Units are the authored size; the battle draws ships at 0.4x. The build centers the ship.

**Ship**

| Call | What it does |
| --- | --- |
| `createShip({ paint, light })` | Starts a ship. Change or add colors here |
| `ship.add(thing, { at, rotate, scale, paint, light })` | Adds a hull, a part, a list, or any Three.js geometry. `at` is `[x, y, z]` or a `hull.frame()`. `rotate` is in degrees |
| `ship.mirror(fn, center)` | Adds everything in `fn` twice, mirrored left to right |
| `ship.group({ at, rotate }, fn)` | Moves everything in `fn` together |

Paint: `armour`, `armourDark`, `armourDeep`, `machine`, `machineLight`, `seam`, `accent`, or `#rrggbb`. Light: `window`, `engine`, `red`, `green`, or `#rrggbb`.

**Hulls**

| Call | What it does |
| --- | --- |
| `line([[z, v], ...])`, `curve(...)` | A value that changes along the ship, with straight or smooth joins |
| `stations(from, to, count)` | Even stations, for use with `curve` |
| `slab({ w, h, x, y, top, bottom, lean, rake })` | Cross-section with bevels. Strips: `top`, `topRight`, `right`, `bottomRight`, `bottom`, `bottomLeft`, `left`, `topLeft` |
| `hull({ at, section })` | The skin over the sections |
| `hull.pocket(strip, { name, s, z, depth })` | A sunk area. Its floor becomes a strip with that name |
| `hull.frame(strip, s, z, { lift, yaw })` | Where to stand a part. `s` is 0 to 1 across the strip |

**Detail that follows the hull:** `plates`, `plate`, `rail`, `windows`, `band` (flat stripe or light), `greebles` (machinery), `vent`.

**Parts:** `nozzle` (round with `r`, slot with `w` and `h`), `turret`, `mast`, `dish`, `fin`.

**Plain shapes:** `box`, `block` (any footprint), `footprint`, `beam` (along Z), `tube`, `lathe`, `skin`.

Every option is explained above its function in `tools/ships/kit/`. Everything random takes a `seed`: the same script gives the same file, byte for byte.

## Limits

`build.mjs` writes nothing and exits with an error when one is broken.

| | Default limit |
| --- | --- |
| Triangles | 25,000 |
| File | 60 KB |
| Materials | 2 |
| Length: frigate / cruiser / destroyer | 35-95 / 100-160 / 150-210 |

The limits that count are in `style-guide.md`; a destroyer may use 45,000 triangles and 130 KB. Set them in the design with `limits`.

It also checks that the hull is centered and longer than it is wide. A design can set its own `limits`, with a comment that says why.

File size runs out first. What costs most: the number of plates and small parts, then the baked shade (about a third of the file). Cut detail underneath and between hulls first.

## How the file works

- **Two materials.** `Hull` is lit. `Light` is unlit and can be see-through, for windows, engines and exhaust. All color is in the vertices, so more colors don't mean more draw calls.
- **Shade is baked in.** The game has no shadows. The build darkens recesses and gaps.
- **Normals are stored.** Without them the game rebuilds them in a way that makes bevels look inflated.
- **Side color.** The game tints the hull cool or warm. Keep paint near gray, with one accent. `Light` is not tinted.
- GLTFExporter does run in Node, but only with a stand-in for the browser's `FileReader`, and its loose triangles have to be indexed before Draco will compress them. The build writes the file with glTF Transform instead, which needs neither.

## Mistakes already made

| What it looked like | Fix |
| --- | --- |
| Cobblestones or bricks | Give every strip the same `frames`. Random plate lengths alone look like masonry |
| Black, flickering noise at battle size | Thin gaps and a mid-gray `seam`. Dark lines are narrower than a pixel there |
| Round, melted turrets and deckhouses | Keep `block` at its 30 degree crease |
| Engine light never seen | The battle camera looks down at 45 degrees, mostly at ships side-on. Give nozzles a `hood`, and put some light on top |
| Light on top hidden by its own grille | Lay the blades across the ship, not along it |
| Generic jet | Fins on the stern. Taken off |
| Dark holes all over the armor | Too many cut corners. Keep `cut` near 0.1 |
| Black nose | Hull ends have no plates. Cover them with a part or make them small |
| Parts sticking out of a pocket | Check the strip's real width with `hull.width(strip, z)` |

## Put it into the game

Nearly everything the game shows of a ship is in its folder, `src/content/ships/<side>-<class>/`. `types.ts`, one level up, explains every field, and the type check fails when one is missing.

| In the folder | What it is |
| --- | --- |
| `<side>-<class>.glb` | The model, from step 7. Keep the name: `index.ts` imports it. The address players load it from changes with the content, so nobody sees an old one |
| `name` | Full name, and a short one of about 6 letters for narrow rows |
| `outline` | The drawing in the panels: SVG paths on a 32 by 32 grid, nose up. It is shown 22 pixels wide, so one closed shape and a line or two |
| `simple` | A few boxes, cones and cylinders, drawn when the model can't load. Limits: 500, 1,500 and 3,000 vertices for frigate, cruiser and destroyer |
| `marker` (destroyer only) | The side's fleet on the map: a much simpler model, made with `charter-marker.mjs` or `marshalate-marker.mjs`, that can still be read at 13 pixels |

The tint over each side's ships, and the color of its shots, are in `src/content/sideColors.ts`. Where the exhaust leaves the hull is in `src/content/exhausts.ts`, and a new model needs new places there. How strong, fast or expensive a ship is has nothing to do with its folder.

`pnpm exec vitest run src/content src/assets` checks the folder. `/?scene=gallery` shows the simple shapes.

## Check the result

**On the sheet:** front clear in the black shape from above; three or four big light and dark areas, not one gray; accent in at most three places; both tints fine; still clean in "real pixels". For close-ups:

`node tools/ships/render.mjs <ship> --shots "-35,30,3,0,8,-50 160,40,3,0,8,60"`

Each shot is azimuth (0 is the nose, 90 starboard), height angle, zoom, and the point to look at.

**In the game:**

1. `/?scene=shipgallery`: the nose follows the green arrow, and the size fits its neighbors.
2. `/?scene=battle`: look at normal zoom, then zoom in. "Spawn into charter" adds more ships.
3. `/?scene=galaxy`: the map marker is only about 13 pixels long. A thin or open shape is hard to see there. Select a world and a fleet to see the outline and the names in the panels.
