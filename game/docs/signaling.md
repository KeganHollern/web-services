# Connecting two players

Online, the two browsers talk to each other directly over WebRTC. To find each other they need a small server first, the relay. It opens a room, passes a few messages back and forth, and is out of the game as soon as the connection stands. No game data goes through it.

The relay is part of the website's server: [`server/api/game/`](../../server/api/game/README.md). The game looks for it at `/api/game/ws` on the server that sent the page. `VITE_SIGNALING_URL` changes that; see [deployment.md](./deployment.md#settings).

## Files

**In the browser**

| File | What it does |
| --- | --- |
| `src/net/peer.ts` | `connectAsHost` and `connectAsGuest`: one try to connect |
| `src/net/realSignalingClient.ts` | What the menu uses, on top of those two |
| `src/net/signaling.ts` | The interface for the menu, the messages for errors, the form of room codes |
| `src/net/signalingStub.ts` | A stand-in without a server, for tests |
| `src/net/wireProtocol.ts` | The messages to and from the relay |
| `src/net/invite.ts` | Links that lead into a room |
| `src/net/webrtcPeer.ts` | The finished connection |
| `src/net/galaxyInit.ts` | Sends the starting state to the guest |
| `src/ui/lobby/signalingController.ts` | Joins it to the screens; see [lobby.md](./lobby.md#online-play) |

**On the server**

| File | What it does |
| --- | --- |
| `server/api/game/hub.go` | The rooms |
| `server/api/game/player.go` | One connection, and the form of the messages |
| `server/api/game/limiter.go` | The limits for each address |
| `server/api/game/router.go` | The address of the relay, and who may use it |

## How two browsers connect

1. The host opens a WebSocket to the relay and sends `create`. The relay makes a room and answers with its code.
2. The guest opens one too and sends `join` with the code. It gets the host's choices, the host learns that somebody is there.
3. The host makes a WebRTC offer, the guest answers. Both also send the network addresses at which they can be reached (ICE). The relay passes all of this on without reading it.
4. The data channel opens. From here on everything goes directly. The guest closes its WebSocket, the relay tells the host, and the host closes its own. If the host left first, a guest whose channel isn't open yet would think that the host is gone.

If anything fails before step 4, the try is over and the menu shows the reason. A player who can't get through sends that to the other one (`failed`), so both see the same reason. If there is no connection 30 seconds after the guest has joined, that counts as failed too: a browser that finds no way at all never says so.

The code is only in a message and never in the address of the relay, because addresses end up in the logs of servers.

There are two data channels: `lockstep`, which delivers everything in order, and `lockstep-lossy`, which carries copies and may lose some. What they are for is in [sessions.md](./sessions.md#bad-connections).

Afterward nothing reconnects. When the connection breaks, the game ends for both.

## Rooms

- A code has six characters from `0123456789ABCDEFGHJKMNPQRSTVWXYZ`. I, L, O and U are left out because they are easy to mix up with others.
- A room holds two players.
- A room closes 10 minutes after the last message, or when the host leaves.
- If the guest leaves before the game starts, the room stays open and the next one can join with the same code.

The messages of a room have to be handled one after another.

The relay makes the ids of both players. They begin with `host-` and `guest-`. Both browsers must know both ids, because commands are sorted by them. That is why the guest gets its own id back as `selfPeerId`.

## Messages

JSON, one object per message, always with `v` (2, `PROTOCOL_VERSION`), `t` (the type) and `id`. The relay refuses other versions.

| To the relay | Carries |
| --- | --- |
| `create` | `era`, `hostFactionId` |
| `join` | `roomId` |
| `signal` | `to`, `payload`, `msgId` |
| `leave` | |

| From the relay | Carries | To |
| --- | --- | --- |
| `created` | `roomId`, `peerId`, `iceServers` | Host |
| `peer-joined` | `peerId`, `selfPeerId`, `era`, `hostFactionId`, `guestFactionId`, `iceServers` | Guest |
| `peer-joined` | `peerId` | Host |
| `signal` | `from`, `payload`, `msgId` | The other one |
| `peer-left` | `peerId`, `reason` | The one who is left |
| `error` | `code` | Whoever caused it |

`create` and `join` can also carry a nickname. Nothing uses it.

The same `signal` can arrive twice, so the browser remembers each `msgId`.

The `payload` of a `signal` is one of these. The relay doesn't look at it.

| `kind` | Carries |
| --- | --- |
| `offer`, `answer` | `description` |
| `ice` | `candidate` |
| `failed` | Nothing. The sender can't connect and gives up |

### Errors

| Code | When |
| --- | --- |
| `room-not-found` | No such room, or it isn't open yet |
| `room-full` | Two players are already in it |
| `room-expired` | 10 minutes without a message |
| `signaling-failed` | Anything else that went wrong |
| `peer-disconnected` | The other one has left |
| `rate-limited` | Too many tries from one address, or too many open rooms |
| `no-direct-connection` | The two browsers can't reach each other. This one comes from the game, not from the relay |

The relay closes the connection after an error.

The words for the player are in `SIGNALING_ERROR_STRINGS` in `src/net/signaling.ts`.

## Invite links

`/armistice/?room=CODE` opens the menu and joins that room at once. The host's screen has a button that copies this link. The game takes the code out of the address bar right away, so that reloading the page doesn't try to join again. The server leaves the code out of its log too.

## Protection

- **Limits for each network address:** 5 new rooms and 15 tries to join a minute. There are about a billion codes, so guessing one is hopeless.
- **Limits for everybody together:** 500 open rooms, and 16 KiB for a message.
- **Only the website's own pages** can use the relay. Other pages are refused by their `Origin`.

There is no check for bots. A refused player gets a proper error message and so sees the reason. How the server finds out the address of a player is in [its README](../../server/api/game/README.md#limits).

## When a direct connection isn't possible

Some networks don't allow direct connections. Then the data would have to go through a TURN server, and there is none yet. Both players see that their computers can't reach each other.

Until then both get the address of a STUN server, which tells a browser its public address. That is enough for most home networks.
