# Models and things drawn in code

This folder loads the ship models and makes everything that is drawn in code. How the scenes use it is in [`docs/rendering.md`](../../docs/rendering.md).

| Path | What it does |
| --- | --- |
| `registry.ts` | A list from id to a function that makes the thing |
| `index.ts` | `registerAllAssets()`, called once when the page starts |
| `models/` | Loads the ship models (`modelConfig.ts`, `shipModels.ts`, `normalize.ts`) |
| `procedural/` | Makes worlds, shots, lanes, stars and the simple ships in code |
| `materials/` | Shared materials |
| `art/` | The pictures behind the main menu. `src/ui/lobby/LobbyBackdrop.ts` uses every `.jpg` in here |
| `dispose.ts` | `disposeObject3D`, frees graphics memory |
| `url.ts` | `publicUrl`, the address of a file in `public/` |

The files themselves are mostly elsewhere: ship models in `src/content/ships/`, battle pictures in `public/battle-bg/`, music and sounds in `src/content/music/` and `src/content/sounds/`. Pictures, models and sounds are stored with Git LFS (`.gitattributes`).

## The registry

An id has parts with colons between them: `ship:cruiser:charter`, `fleetIcon:marshalate`, `projectile:bolt:charter`, `planet:default:unowned`.

- A function in the registry makes a new object each time, and whoever asked for it has to free it. Ship models are the exception: the copies share their data with the original, which `disposeShipModels()` frees.
- Registering an id twice throws an error. That is why `registerAllAssets()` can only be called once.

## Ship models

1. `modelConfig.ts` lists the files, read from `src/content/ships/`. Each side's fleet marker is a file of its own in the destroyer's folder.
2. `loadModels('markers')` loads and unpacks the fleet markers for the map, `loadModels('ships')` the ships for the battles. The unpacker is in `public/draco/`.
3. `normalize.ts` joins the parts of a model that have the same material and makes missing normals.
4. After that, the registry hands out copies.

If a model can't be loaded, the player can try again. The test pages load everything with `preloadShipModels()` and show the simple shape from the ship's folder instead. Tests always get the simple shape. A model has to be loaded before a scene asks for it, because the scenes keep what they get.
