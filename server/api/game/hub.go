// Package game introduces two players of Armistice to each other. Their browsers
// then talk directly, so no game data goes through here.
//
// The messages are described in game/docs/signaling.md.
package game

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/KeganHollern/web-services/server/api/share"
)

const (
	roomTTL         = 10 * time.Minute
	janitorInterval = 10 * time.Second
	maxRooms        = 500

	// For each address and minute.
	maxCreates = 5
	maxJoins   = 15

	// Without the letters that are easy to mix up with others: I, L, O and U.
	codeAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	codeLength   = 6
)

// The two sides of every map that can be played online. They have to match
// ERA_REGISTRY in game/src/core/eras.ts, which a test checks.
var sides = map[string][2]string{
	"armistice": {"charter", "marshalate"},
}

// otherSide returns the side that is left for the guest.
func otherSide(era, side string) (string, bool) {
	pair := sides[era]
	switch side {
	case "":
		return "", false
	case pair[0]:
		return pair[1], true
	case pair[1]:
		return pair[0], true
	}
	return "", false
}

// room is where a host waits for a guest. The lock of the hub guards it.
type room struct {
	code      string
	era       string
	hostSide  string
	guestSide string
	host      *player
	guest     *player
	expires   time.Time
}

// Hub holds all rooms, in memory only. One lock for everything keeps the
// messages of a room in order, and there are only a few dozen for each game.
type Hub struct {
	mu      sync.Mutex
	rooms   map[string]*room
	creates *limiter
	joins   *limiter
}

// NewHub creates a Hub and starts to close rooms that nobody uses.
func NewHub() *Hub {
	h := &Hub{
		rooms:   make(map[string]*room),
		creates: newLimiter(maxCreates),
		joins:   newLimiter(maxJoins),
	}
	go h.janitor()
	return h
}

func (h *Hub) janitor() {
	for now := range time.Tick(janitorInterval) {
		h.sweep(now)
	}
}

// sweep closes the rooms that had no message for roomTTL.
func (h *Hub) sweep(now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.creates.sweep(now)
	h.joins.sweep(now)
	for _, r := range h.rooms {
		if now.Before(r.expires) {
			continue
		}
		r.host.refuse(codeRoomExpired)
		if r.guest != nil {
			r.guest.refuse(codeRoomExpired)
		}
		h.closeRoom(r)
	}
}

func (h *Hub) closeRoom(r *room) {
	delete(h.rooms, r.code)
	r.host.room = nil
	if r.guest != nil {
		r.guest.room = nil
	}
	slog.Info("game room closed", "open", len(h.rooms))
}

// handle works on one message of a player.
func (h *Hub) handle(p *player, data []byte) {
	var msg message
	if err := json.Unmarshal(data, &msg); err != nil || msg.V != protocolVersion {
		p.refuse(codeFailed)
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	switch msg.T {
	case "create":
		h.create(p, msg, time.Now())
	case "join":
		h.join(p, msg, time.Now())
	case "signal":
		h.signal(p, msg, time.Now())
	case "leave":
		p.hangUp()
	default:
		p.refuse(codeFailed)
	}
}

func (h *Hub) create(p *player, msg message, now time.Time) {
	guestSide, ok := otherSide(msg.Era, msg.HostFactionID)
	if !ok || p.room != nil {
		p.refuse(codeFailed)
		return
	}
	if !h.creates.allow(p.address, now) {
		p.refuse(codeRateLimited)
		return
	}
	if len(h.rooms) >= maxRooms {
		slog.Warn("game rooms are full", "open", len(h.rooms))
		p.refuse(codeFailed)
		return
	}
	r := &room{
		code:      h.freeCode(),
		era:       msg.Era,
		hostSide:  msg.HostFactionID,
		guestSide: guestSide,
		host:      p,
		expires:   now.Add(roomTTL),
	}
	h.rooms[r.code] = r
	p.id = newPlayerID("host", r.code)
	p.room = r
	slog.Info("game room opened", "open", len(h.rooms))
	p.deliver(message{T: "created", RoomID: r.code, PeerID: p.id, ICEServers: iceServers()})
}

func (h *Hub) join(p *player, msg message, now time.Time) {
	if p.room != nil {
		p.refuse(codeFailed)
		return
	}
	// Before the room is looked up, so that nobody can try out codes.
	if !h.joins.allow(p.address, now) {
		p.refuse(codeRateLimited)
		return
	}
	r := h.rooms[msg.RoomID]
	if r == nil {
		p.refuse(codeRoomNotFound)
		return
	}
	if r.guest != nil {
		p.refuse(codeRoomFull)
		return
	}
	p.id = newPlayerID("guest", r.code)
	p.room = r
	r.guest = p
	r.expires = now.Add(roomTTL)
	p.deliver(message{
		T:              "peer-joined",
		PeerID:         r.host.id,
		SelfPeerID:     p.id,
		Era:            r.era,
		HostFactionID:  r.hostSide,
		GuestFactionID: r.guestSide,
		ICEServers:     iceServers(),
	})
	r.host.deliver(message{T: "peer-joined", PeerID: p.id})
}

// signal passes a message on. What is in it is only for the other player.
func (h *Hub) signal(p *player, msg message, now time.Time) {
	r := p.room
	if r == nil {
		p.refuse(codeFailed)
		return
	}
	other := r.host
	if p == r.host {
		other = r.guest
	}
	if other == nil || other.id != msg.To {
		// The other one left while this was on its way, and "peer-left" says so.
		return
	}
	r.expires = now.Add(roomTTL)
	other.deliver(message{T: "signal", ID: msg.ID, From: p.id, Payload: msg.Payload, MsgID: msg.MsgID})
}

// leave is called once for every player, when the connection is gone.
func (h *Hub) leave(p *player) {
	h.mu.Lock()
	defer h.mu.Unlock()
	p.hangUp()
	r := p.room
	if r == nil {
		return
	}
	left := message{T: "peer-left", PeerID: p.id, Reason: codePeerDisconnected}
	if p == r.guest {
		// The room stays open for the next one.
		p.room = nil
		r.guest = nil
		r.host.deliver(left)
		return
	}
	if r.guest != nil {
		r.guest.deliver(left)
		r.guest.hangUp()
	}
	h.closeRoom(r)
}

// freeCode returns a code that no open room has.
func (h *Hub) freeCode() string {
	for {
		b := make([]byte, codeLength)
		_, _ = rand.Read(b) // never fails
		for i := range b {
			b[i] = codeAlphabet[int(b[i])%len(codeAlphabet)]
		}
		if code := string(b); h.rooms[code] == nil {
			return code
		}
	}
}

// newPlayerID returns an id that both browsers use for this player during the
// whole game. They sort commands by it, and expect it to begin with the role.
func newPlayerID(role, code string) string {
	b := make([]byte, 4)
	_, _ = rand.Read(b) // never fails
	return role + "-" + code + "-" + hex.EncodeToString(b)
}

func iceServers() []iceServer {
	return []iceServer{{URLs: share.StunURLs()}}
}
