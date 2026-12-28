# Keeping two players in step

Both players' computers calculate the whole game. They only send each other commands. For that to work, each tick must use the same commands in the same order on both. This layer, `src/session/`, makes sure of that. The same code runs a game against the computer.

The method is called lockstep: a tick runs only when the commands of all players for it are there.

## Files

| File | What it does |
| --- | --- |
| `src/session/session.ts` | `createSession`: sends the commands each tick, starts and stops |
| `src/session/scheduler.ts` | `createScheduler`: waits for all players, sorts the commands, runs the tick |
| `src/session/peer.ts` | `Peer`: what a player looks like to this layer |
| `src/session/loopback.ts` | The player at this computer |
| `src/session/aiPeer.ts` | The computer player |
| `src/session/encoding.ts` | Commands to bytes and back |
| `src/session/types.ts` | `Command` and `Packet` |
| `src/net/webrtcPeer.ts` | The player at the other computer |
| `src/net/mpBootstrap.ts` | The two players of an online game |
| `src/net/rttProbe.ts` | Measures the connection |
| `src/lobby/bootstrap.ts` | `bootstrapSession`, where every game's session is made |
| `src/app/galaxyHost.ts` | What happens in a tick (`SimAdapter`) |

## Players

A `Peer` has an id and can send bytes, receive bytes and close. The session doesn't know who is behind it:

| Player | Made by | Where the bytes go |
| --- | --- | --- |
| At this computer | `createSelfLoopPeer` | Back to itself. The player's own commands take the same way as everybody else's |
| Computer player | `createAiPeer` | Inside the page |
| At the other computer | `createWebRtcPeer` | Over WebRTC |

A game has exactly two players:

| Game | Players |
| --- | --- |
| Against the computer | This computer (`local-human`) and the computer player (`ai`) |
| Online | This computer and the other one. The ids come from the server that connected them |

`buildMultiplayerPeers` refuses a computer player in an online game. Nobody can join or leave later.

Messages inside the page arrive a moment later and never within the same call, so that both kinds of game behave alike.

## A tick

The clock calls the session 30 times a second at 1×. Each time:

1. **Send.** All commands since the last time go into one packet, marked with the tick in which they will count: the current one plus the input delay. The packet goes to all players, also to this one. If there are no commands, an empty packet is sent, because the others wait for it.
2. **Run.** If the packets of all players for the next tick are there, the scheduler runs it. If not, the game waits. After a wait, up to 4 ticks run at once until it has caught up.
3. **Computer player.** It sees the new state and can hand over commands for a later tick.

The first packets, for the ticks before the input delay has passed, are sent empty at the start.

### The order

The scheduler goes through the players in the order of their ids, and through each one's commands in the order in which they were given. The list goes to `SimAdapter.onTick`. In `src/app/galaxyHost.ts` that runs `galaxyTick`, moves all battles on by one tick, and tells sounds, panels and the autosave what happened. [architecture.md](./architecture.md) has the whole way of a tick.

A command says whether it is for the map or for a battle. There are no commands for battles yet.

### Packets

A packet is JSON: `{ tick, commands }`. `encodePacket` throws if a command holds something JSON would lose, such as a class instance or a function. That way a mistake shows up at once and not at the other player.

A packet for a tick that has already run is ignored. Copies of a packet change nothing.

## Input delay

Commands count a few ticks after they are given. That time covers the way to the other player.

- Against the computer it is 3 ticks, 0.1 seconds (`DEFAULT_INPUT_DELAY`).
- Online, both computers measure the connection before the start and choose a delay that covers a message there and back plus one tick: at least 3, at most 10.
- When an online game runs faster, the delay grows with it, up to 16 ticks, so that it stays the same in seconds.

The two players don't need the same delay. Each packet says for which tick it is.

## Bad connections

- **Lost data.** The connection sends lost packets again, but that takes time. So each new packet is sent together with copies of the last few over a second channel that doesn't repeat anything. A gap is usually filled by the next one.
- **Falling behind.** If one computer stays 3 or more ticks behind for about 5 seconds, it waits for one tick, and again until they match.
- **Starting at different times.** Each side waits in its first tick until the other's packets arrive. Data that comes in before the session exists is kept.

While the game waits or catches up, a small sign says so (`src/ui/netIndicator.ts`).

## Pause

There are two kinds:

| | How | Where |
| --- | --- | --- |
| Pause button, Space | The command `time-control`. The ticks go on, but `galaxyTick` moves nothing | Everywhere, host only |
| Pause menu, saving | `Session.setPaused`: no ticks and no packets | Only against the computer |

Online, the pause menu opens and the game goes on behind it. One side alone can't stop, because the other one would have to wait.

## The end

If one player leaves or the connection breaks, the session stops for good. There is no way to connect again. The game is saved automatically at that moment and the player can load it and host it again. See [persistence.md](./persistence.md).

A loaded game gets a new session that starts at the saved tick. Commands that were on their way are lost.

`Session.stop` closes the connection and lets go of the clock. A session can't be started twice.

## Sessions inside battles

Each battle also makes a session of its own, but it is never started in a game. `src/app/galaxyHost.ts` runs the battles directly. It is there for the test page `?scene=battle` and for the replay tests, where a battle runs without a map.

## Tests

`src/session/__tests__/` and `src/net/__tests__/` cover the parts. The replay tests play a recorded game through the real session in both setups; see [determinism.md](./determinism.md#the-replay-tests).
