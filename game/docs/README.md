# Documentation

How Armistice works, for people who change it. Start with [architecture.md](./architecture.md).

If a page and the code disagree, the code is right. Please correct the page in the same change. Pages explain numbers but don't always repeat them: they are all in `src/core/balance.ts`.

**The game**

| Page | About |
| --- | --- |
| [architecture.md](./architecture.md) | The parts and how they fit together |
| [determinism.md](./determinism.md) | Why the rules must give the same result everywhere, and how. Read it before changing any rule |
| [galaxy.md](./galaxy.md) | The map: what happens in a tick, captures, winning |
| [economy.md](./economy.md) | Credits, ships, upkeep, upgrades |
| [fleets.md](./fleets.md) | Fleets, their ways and their names |
| [battle.md](./battle.md) | Battles |
| [ai.md](./ai.md) | The computer player |
| [baseline.md](./baseline.md) | How to prove that a change didn't change the game |

**What the player uses**

| Page | About |
| --- | --- |
| [lobby.md](./lobby.md) | The menu before a game |
| [galaxy-commands.md](./galaxy-commands.md) | Commands, mouse, keys and panels |
| [tutorial.md](./tutorial.md) | The tutorial |
| [persistence.md](./persistence.md) | Saving and loading |
| [rendering.md](./rendering.md) | Drawing the map, battles and panels |
| [audio.md](./audio.md) | Music and sounds |

**Online play and hosting**

| Page | About |
| --- | --- |
| [sessions.md](./sessions.md) | How two players stay in step |
| [signaling.md](./signaling.md) | How two players connect |
| [deployment.md](./deployment.md) | Building, hosting, checks |

**Story and looks**

| Page | About |
| --- | --- |
| [world.md](./world.md) | The story, all names, and how to write |
| [style-guide.md](./style-guide.md) | What everything looks like |
| [ship-recipe.md](./ship-recipe.md) | How to make a ship |

Some folders have a page of their own: [src/core](../src/core/README.md), [src/assets](../src/assets/README.md), [src/content/backdrops](../src/content/backdrops/README.md), and the four folders in `src/content/music/` with pieces that need an explanation.
