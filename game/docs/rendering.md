# Drawing the game

This part shows the state of the game and never changes it. The library is Three.js for the 3D scenes and Solid for the panels.

Everything here runs outside the rules, so it may use the clock, random numbers and any math. See [determinism.md](./determinism.md).

## Files

**Scenes**

| File | What it does |
| --- | --- |
| `src/render/renderer.ts` | The WebGL renderer |
| `src/render/scene.ts` | The one Three.js scene |
| `src/render/sceneManager.ts` | Switches between the map and battles |
| `src/render/cameras/planarCamera.ts` | Moving and zooming, for both |
| `src/render/environment.ts` | Reflections on the ships |
| `src/galaxy/scene.ts` | The map |
| `src/galaxy/galaxyDisc.ts`, `galaxyBackground.ts` | The galaxy and the sky behind the map |
| `src/battle/scene.ts` | Puts a battle's drawings together |

**In a battle**

| File | What it does |
| --- | --- |
| `src/render/instancedShip.ts` | Ships |
| `src/render/instancedProjectile.ts` | Shots |
| `src/render/instancedHealthBar.ts` | Bars above damaged ships |
| `src/render/battleEffects/` | Exhaust, hits, ships that break up |
| `src/render/battleBackground.ts` | The world in the background |
| `src/render/liveBattleOverlay.ts` | Shows the losses of running battles in the map's panels |

**Models and pictures**

| File | What it does |
| --- | --- |
| `src/content/ships/` | One folder for each ship: names, model, outline for the panels, simple shape |
| `src/content/exhausts.ts` | Where each ship's engines are |
| `src/content/sideColors.ts` | The colors of the sides in the 3D scenes |
| `src/content/backdrops/` | Which world shows which picture in a battle |
| `src/assets/` | Loads models and makes planets; see [its README](../src/assets/README.md) |
| `src/render/loader.ts` | Hands out each model once |
| `public/battle-bg/`, `public/draco/` | The pictures, and the unpacker for the models |

**Panels**

| File | What it does |
| --- | --- |
| `src/ui/theme.ts` | Colors, fonts and frames |
| `src/ui/GalaxyHud.ts`, `src/ui/HUD.ts` | The panels of the map and of a battle |
| `index.html` | The page, the font Orbitron, scroll bars |

## One scene, two views

There is one Three.js scene. `createSceneManager` keeps a group in it, `viewedRoot`, and hangs in what the player looks at: the map or one of the battles. The render loop in `src/app/galaxyHost.ts` draws the scene once per frame with the matching camera. Nothing that isn't in view is drawn.

The map always exists. A battle is added when it starts and removed when it ends. If the player was watching it, the view stays for 2.5 seconds, so that the last ship can be seen breaking apart, and then goes back to the map (`src/app/battleEnd.ts`). For the rules, the battle is over at once. A pause stops the 2.5 seconds. All battles are calculated, whether somebody watches or not. Switching also changes the music.

The renderer uses sRGB colors and ACES tone mapping. It draws at most two pixels for each pixel of the page (`MAX_PIXEL_RATIO`), because more costs a lot on dense screens and shows little.

## Ships

The six ships and two fleet markers are GLB files, packed with Draco. `src/assets/models/modelConfig.ts` reads their addresses from `src/content/ships/`.

1. `loadModels('markers')` loads the fleet markers before the map is built, and `loadModels('ships')` the ships for the battles.
2. `flattenModel` turns each into as few meshes as possible, one for each material. Where a model has no normals, it makes them: edges sharper than 50 degrees stay sharp, everything else is smooth.
3. A scene asks `src/render/loader.ts` for a model. The loader keeps the first answer for good.

**A model must be loaded before a scene asks for it.** Otherwise the loader keeps the simple shape. So a battle is only drawn when `modelsReady('ships')` says yes. If a model can't be loaded, the player can try again. The test pages use the simple shape from the ship's folder instead, and the console says so. Tests always use the simple shapes.

Models face -Z, their center is the origin, and they are built at their real size relative to each other. In a battle they are drawn at 0.4 of that (`SHIP_RENDER_SCALE`). The size that counts for hits is `hullRadius` in `src/core/balance.ts`, which has nothing to do with the drawing. How to build a ship is in [ship-recipe.md](./ship-recipe.md).

The materials are metal, which is nearly black if it has nothing to reflect. So `src/render/environment.ts` gives the scene a simple room as a reflection.

To draw hundreds of ships, all ships of the same class and side are one `InstancedMesh`. Three.js can't leave out single ships from it, so `instancedShip.ts` checks each one against the camera itself.

## Shots and effects

- **Shots** are flat streaks that turn to the camera, in the light of their side. The larger the ship that fired, the longer the streak. Between two ticks they glide on.
- **Exhaust** gets longer with the speed. A new model needs new places in `src/content/exhausts.ts`.
- **Hits, fragments and clouds** share one pool of up to 2,048 particles.
- **Destroyed ships** break into 2, 3 or 5 pieces of the real model. At most 12 for each class and side are drawn at a time.

Effects run on their own clock (`displayClock.ts`), which stops when the game is paused. At 2× and 4× they last more ticks, or they would be over too soon to see.

They listen for shots and ships that are removed from the battle, and change nothing in it.

## Bars above ships

A ship that is damaged gets a bar. It goes from green through yellow to red. Bars are always in front of everything else and disappear when the camera is far away.

## The background of a battle

`src/content/backdrops/worlds.ts` says which picture a world shows. A world without an entry gets one of its kind, always the same. There are 43 pictures, and [their README](../src/content/backdrops/README.md) says how to add more.

The picture hangs on a large plane far behind the battle. Until it has loaded, or if it can't be, a planet drawn in code stands there. So that nobody sees the edge of the plane, zooming out is limited to fit the window (`computeBackgroundFitZoomMax` in `src/app/battleCamera.ts`).

## The map

A world is at `(x, 0, y)` in the scene. `src/galaxy/scene.ts` draws:

- **Worlds**, with a surface made in code for each kind of landscape, and a ring in the color of the owner. Worlds that belong to nobody have no ring.
- **Names** as HTML above the canvas, and the names of the regions. A name disappears when a nearer world or fleet covers it, or when it would lie on a more important one.
- **Lanes**, all of the same width.
- **Fleets**, as the marker of their side, always about equally large. Several fleets at a world stand around it.
- **A red ring** where a battle is going on.
- **A ring under each selected fleet**, and a line along its way.
- **The galaxy**, two spiral arms and a cloud of stars, drawn on a canvas. It moves with the map.
- **The sky** behind it, which doesn't move.

A click is tested against worlds and fleets with a Three.js `Raycaster`. A fleet at a world is in front of the world.

### What the player can't see

`src/galaxy/visibility.ts` works out which worlds the player sees: their own, those where they have a fleet, and the neighbors of both. A world with the bonus `sensor-array` lets its owner see one lane further. A fleet on its way still sees from the world it left. The others are darker, have no owner's ring, and show no fleets. Only the drawing uses this. The computer player sees everything.

## Damage while a battle runs

In the state of the map, fleets keep the damage they had before the battle until it ends. The panels would show old numbers. `overlayActiveBattles` makes a copy of the state with the current values from the running battles, only for the panels. It is never saved or used for the rules.

## Panels

The panels are HTML above the canvas, in `#hud`. They are written with `solid-js/html`, without JSX and without a CSS file: styles are strings in the code, and the shared ones are in `src/ui/theme.ts`. How they work is in [galaxy-commands.md](./galaxy-commands.md).

`#hud` lets clicks through to the canvas. A panel that should take clicks has to say so itself.

## Test pages

| Address | Shows |
| --- | --- |
| `?scene=galaxy` | A new game against the computer, without the menu |
| `?scene=battle` | A battle of six against six |
| `?scene=shipgallery` | The models next to each other, with arrows for the direction |
| `?scene=gallery` | Everything that is drawn in code |
| `?scene=audio` | Music |
| `?scene=cube` | A cube, to see whether drawing works at all |

They are in the public build, too.

## Freeing memory

Three.js doesn't free graphics memory by itself. Whoever makes something calls `disposeObject3D` when it is no longer needed. Ships belong to the loader: scenes don't free them. At the very end, `disposeAll()` of the loader comes before `disposeShipModels()`.

## Known gaps

- Moving the map needs the arrow keys or a middle mouse button, and zooming needs a wheel or touchpad. There are no touch controls.
- Models have one level of detail.
