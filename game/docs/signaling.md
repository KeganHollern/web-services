# Connecting two players

Online, the two browsers talk to each other directly over WebRTC. To find each other they need a small server first, the relay. It opens a room, passes a few messages back and forth, and is out of the game as soon as the connection stands. No game data goes through it.

A build that doesn't know its address (`VITE_SIGNALING_URL`) can only be played against the computer. [deployment.md](./deployment.md) lists what it needs.

**The relay isn't in this repository yet**, so online play is off. This page says what the game expects from it.

## Files

**In the browser**

| File | What it does |
| --- | --- |
| `src/net/peer.ts` | `connectAsHost` and `connectAsGuest`: one try to connect |
| `src/net/realSignalingClient.ts` | What the menu uses, on top of those two |
| `src/net/signaling.ts` | The interface for the menu, the messages for errors, the form of room codes |
| `src/net/signalingStub.ts` | A stand-in without a server, for tests |
| `src/net/wireProtocol.ts` | The messages to and from the relay |
| `src/net/webrtcPeer.ts` | The finished connection |
| `src/net/galaxyInit.ts` | Sends the starting state to the guest |
| `src/ui/lobby/signalingController.ts` | Joins it to the screens; see [lobby.md](./lobby.md#online-play) |

## How two browsers connect

1. The host opens a WebSocket to the relay and sends `create`. The relay makes a room and answers with its code.
2. The guest opens one with the code in the address (`?room=`) and sends `join`. It gets the host's choices, the host learns that somebody is there.
3. The host makes a WebRTC offer, the guest answers. Both also send the network addresses at which they can be reached (ICE). The relay passes all of this on without reading it.
4. The data channel opens. Both close their WebSocket. From here on everything goes directly.

If anything fails before step 4, the try is over and the menu shows the reason.

There are two data channels: `lockstep`, which delivers everything in order, and `lockstep-lossy`, which carries copies and may lose some. What they are for is in [sessions.md](./sessions.md#bad-connections).

Afterward nothing reconnects. When the connection breaks, the game ends for both.

## Rooms

- A code has six characters from `0123456789ABCDEFGHJKMNPQRSTVWXYZ`. I, L, O and U are left out because they are easy to mix up with others.
- A room holds two players.
- A room closes 10 minutes after the last message, or when the host leaves.
- If the guest leaves, the relay keeps the room, but the game doesn't use that: the host sees an error and has to open a new room.

The messages of a room have to be handled one after another.

The relay makes the ids of both players. Both browsers must know both ids, because commands are sorted by them. That is why the guest gets its own id back as `selfPeerId`.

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

### Errors

| Code | When |
| --- | --- |
| `room-not-found` | No such room, or it isn't open yet |
| `room-full` | Two players are already in it |
| `room-expired` | 10 minutes without a message |
| `signaling-failed` | Anything else that went wrong |
| `peer-disconnected` | The other one has left |
| `rate-limited` | Too many tries from one address |
| `verification-failed` | The check for bots failed |

The words for the player are in `SIGNALING_ERROR_STRINGS` in `src/net/signaling.ts`.

## Protection

The relay checks every connection before it looks at a room:

1. **Limits for each network address:** 5 new rooms and 15 tries to join a minute.
2. **Check for bots** with Cloudflare Turnstile. The browser gets a token from the check and sends it in the address (`?ts=`), because a WebSocket can't carry other headers. The relay asks Cloudflare whether it is real.

A refused connection gets a proper error message, so the player sees the reason.

**Without `TURNSTILE_SECRET_KEY` the relay skips the second check.** That is meant for local work. A public relay needs the key.

## When a direct connection isn't possible

Some networks don't allow direct connections. Then the data has to go through a TURN server. The relay asks Cloudflare for access to one, valid for 6 hours, and passes it to both browsers. A game that needs TURN can break when that time is over.

Without access data for TURN, or when Cloudflare doesn't answer, both only get the address of a STUN server. That is enough for most home networks.

The browsers never see the key for TURN, only the access made for them.
