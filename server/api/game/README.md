# game — introduces two players of Armistice

A WebSocket relay for online games. It opens a room, passes the messages with
which two browsers find each other, and is out of the game once they are
connected. No game data goes through it.

The messages, the errors and the rules for rooms are in
[game/docs/signaling.md](../../../game/docs/signaling.md).

## Endpoint

- `GET /api/game/ws` (WebSocket) — the first message is `create` or `join`.

Pages of other websites are refused by their `Origin`. A connection without one
isn't a browser and is let in. With a server at `localhost:<port>`, any origin is
fine, because during development the page comes from Vite.

## What it reads

Only the envelope: version, type, room code, sides and the receiver. `payload` is
passed on byte for byte and is never read, logged or stored. The log has the
number of open rooms and nothing about the players.

## Limits

| What | Limit |
| --- | --- |
| New rooms | 5 a minute for each address |
| Tries to join | 15 a minute for each address |
| Open rooms | 500 |
| A room without a message | 10 minutes |
| One message | 16 KiB |
| Time to send the first message | 10 seconds |

An IPv6 network (/64) counts as one address. Refused tries don't count.

The address comes from `X-Forwarded-For`. `main.go` takes the last public address
in it, because visitors can write anything they like in front of that. **Every
proxy between the internet and this server has to add to that header and has to
have a private address itself.** Otherwise all visitors share one limit, or
somebody can choose their own address.

## Only one copy

Rooms are in memory, so both players have to reach the same process. With two
copies of the server, about every second game wouldn't start. During an update
there are two for a moment, and rooms that are open at that time are lost. Games
that have already begun go on.

## STUN and TURN

Both players get the STUN servers of `share` (`STUN_URLS`). There is no TURN
server for games yet, so players whose networks don't allow direct connections
can't play with each other. The game tells them that.
