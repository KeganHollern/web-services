package game

import (
	"crypto/rand"
	"encoding/json"
	"log/slog"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// protocolVersion has to match PROTOCOL_VERSION in game/src/net/wireProtocol.ts,
// which a test checks.
const protocolVersion = 2

// What the game can be told. It has a text for each of them.
const (
	codeRoomNotFound     = "room-not-found"
	codeRoomFull         = "room-full"
	codeRoomExpired      = "room-expired"
	codeFailed           = "signaling-failed"
	codePeerDisconnected = "peer-disconnected"
	codeRateLimited      = "rate-limited"
)

// message is every message in both directions. Which fields it has depends on T.
type message struct {
	V  int    `json:"v"`
	T  string `json:"t"`
	ID string `json:"id"`

	RoomID         string      `json:"roomId,omitempty"`
	PeerID         string      `json:"peerId,omitempty"`
	SelfPeerID     string      `json:"selfPeerId,omitempty"`
	Era            string      `json:"era,omitempty"`
	HostFactionID  string      `json:"hostFactionId,omitempty"`
	GuestFactionID string      `json:"guestFactionId,omitempty"`
	ICEServers     []iceServer `json:"iceServers,omitempty"`

	To    string `json:"to,omitempty"`
	From  string `json:"from,omitempty"`
	MsgID string `json:"msgId,omitempty"`
	// Payload is for the other player. It is never read or logged here.
	Payload json.RawMessage `json:"payload,omitempty"`

	Reason string `json:"reason,omitempty"`
	Code   string `json:"code,omitempty"`
}

type iceServer struct {
	URLs []string `json:"urls"`
}

const (
	sendBuffer     = 64
	maxMessageSize = 16 * 1024 // An offer has about 1 KB.
	writeWait      = 10 * time.Second
	// How long a new connection may take to open or join a room.
	helloWait = 10 * time.Second
	// Proxies close a connection that is silent for too long, so it gets pings.
	pongWait   = 60 * time.Second
	pingPeriod = 54 * time.Second
)

// player is one connection.
type player struct {
	conn    *websocket.Conn
	address string // for the limits

	// The lock of the hub guards these.
	id   string
	room *room

	mu     sync.Mutex
	send   chan []byte
	closed bool
}

func newPlayer(conn *websocket.Conn, address string) *player {
	return &player{conn: conn, address: address, send: make(chan []byte, sendBuffer)}
}

// deliver sends a message without waiting for it.
func (p *player) deliver(msg message) {
	msg.V = protocolVersion
	if msg.ID == "" {
		msg.ID = rand.Text()
	}
	data, err := json.Marshal(msg)
	if err != nil {
		slog.Error("failed to encode a game message", "type", msg.T, "error", err)
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	select {
	case p.send <- data:
	default:
		// The browser has stopped reading. A lost message would leave both
		// players waiting, so this one is out.
		p.closed = true
		close(p.send)
	}
}

// hangUp closes the connection after everything that is still to be sent.
func (p *player) hangUp() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		p.closed = true
		close(p.send)
	}
}

// refuse says what is wrong and hangs up.
func (p *player) refuse(code string) {
	p.deliver(message{T: "error", Code: code})
	p.hangUp()
}

// read passes everything the player sends to the hub until the connection ends.
func (p *player) read(h *Hub) {
	defer func() {
		h.leave(p)
		_ = p.conn.Close()
	}()
	p.conn.SetReadLimit(maxMessageSize)
	_ = p.conn.SetReadDeadline(time.Now().Add(helloWait))
	p.conn.SetPongHandler(func(string) error {
		return p.conn.SetReadDeadline(time.Now().Add(pongWait))
	})
	for first := true; ; first = false {
		kind, data, err := p.conn.ReadMessage()
		if err != nil {
			return
		}
		if first {
			_ = p.conn.SetReadDeadline(time.Now().Add(pongWait))
		}
		if kind == websocket.TextMessage {
			h.handle(p, data)
		}
	}
}

func (p *player) write() {
	ping := time.NewTicker(pingPeriod)
	defer func() {
		ping.Stop()
		_ = p.conn.Close()
	}()
	for {
		select {
		case data, ok := <-p.send:
			_ = p.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if !ok {
				bye := websocket.FormatCloseMessage(websocket.CloseNormalClosure, "")
				_ = p.conn.WriteMessage(websocket.CloseMessage, bye)
				return
			}
			if err := p.conn.WriteMessage(websocket.TextMessage, data); err != nil {
				return
			}
		case <-ping.C:
			_ = p.conn.SetWriteDeadline(time.Now().Add(writeWait))
			if err := p.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}
