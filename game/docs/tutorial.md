# Tutorial

A small game with 28 short lessons. The map has four worlds in a row: **Perpetua, Comfrey, Stannary, Mavuno**. The player is the Charter and starts at Perpetua. The other side has a fleet at Stannary and never does anything.

The game begins paused, and the player has exactly the credits for three Witnesses, the Charter's frigates.

The lessons only watch. They never give a command, add credits or change a battle.

| Chapter | Lessons | About |
| --- | --- | --- |
| Basics | 1 to 3 | Moving the map, selecting, credits and upkeep |
| Building ships | 4 to 10 | Ordering Witnesses, canceling an order, building time, garrisons, speed, deploying |
| Capturing worlds | 11 to 15 | What the player can see, sending fleets, turning back, capturing, what happens after |
| Battle | 16 to 20 | The three ship classes, attacking, watching a battle, replacing losses, repairs |
| Cruisers and upgrades | 21 to 26 | Defended worlds, using an Assize (the Charter's cruiser), merging, the six upgrades, splitting fleets |
| Last world | 27 to 28 | Saving, shortcuts, capturing Mavuno |

The lessons about upgrades only explain. The player doesn't have to buy one.

## Files

| File | What it does |
| --- | --- |
| `src/content/text/tutorial.ts` | The words. Names of worlds and ships are filled in from the map and the ship list |
| `src/ui/tutorial/tutorialSteps.ts` | The order of the lessons, what each one points at, and when it is done |
| `src/ui/tutorial/tutorialController.ts` | Going forward and back, checking whether a lesson is done |
| `src/ui/tutorial/TutorialCoachCard.ts` | The card and the light around what it points at |
| `src/core/scenarios/tutorial.ts` | The four worlds, the ships and the credits at the start |
| `src/content/map/tutorial.ts` | Where the four worlds are |
| `src/ui/tutorial/__tests__/tutorialController.test.ts` | Tests |

## Going forward

A lesson with a task ends when the task is done. A lesson that only explains waits for *Next*.

- *Back* shows an earlier lesson again. It stays until *Next* is pressed, even if its task is done.
- *Skip lesson* leaves a task behind, for example after a loss.
- The card can be made small. The light is then off, too.

A lesson looks at the state of the game and doesn't care how the player got there:

- Ships that have already been deployed count as built.
- If Comfrey is already captured, the lesson about arriving there is done.
- The battle at Stannary counts as won if the player still has ships there and no enemy fleet is left, or if the player owns the world. A battle somewhere else doesn't count.
- The last lesson ends only when the player wins.

The lesson about watching a battle appears when the battle begins, so there is still something to see.

## Saving

A tutorial can be saved and loaded like any other game. The save doesn't remember the lesson. After loading, the lessons start again from the first one, and tasks that are already done end at once.

The words follow [section 9 of world.md](./world.md#9-style): one to three short sentences.
