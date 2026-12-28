package game

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/labstack/echo/v4"
)

func setup(t *testing.T) (string, *Hub) {
	t.Helper()
	hub := NewHub()
	e := echo.New()
	e.IPExtractor = echo.ExtractIPFromXFFHeader() // like main.go
	Register(e.Group("/api"), hub)
	srv := httptest.NewServer(e)
	t.Cleanup(srv.Close)
	return "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/game/ws", hub
}

type client struct {
	t *testing.T
	*websocket.Conn
}

func dial(t *testing.T, url string, header http.Header) client {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial(url, header)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return client{t, conn}
}

func (c client) say(msg message) {
	c.t.Helper()
	msg.V = protocolVersion
	if err := c.WriteJSON(msg); err != nil {
		c.t.Fatal(err)
	}
}

// hear returns the next message, which has to be of type want.
func (c client) hear(want string) message {
	c.t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	var msg message
	if err := c.ReadJSON(&msg); err != nil {
		c.t.Fatalf("waiting for %q: %v", want, err)
	}
	if msg.T != want {
		c.t.Fatalf("got %+v, want %q", msg, want)
	}
	if msg.V != protocolVersion || msg.ID == "" {
		c.t.Fatalf("incomplete envelope: %+v", msg)
	}
	return msg
}

func (c client) hearError(code string) {
	c.t.Helper()
	if got := c.hear("error"); got.Code != code {
		c.t.Fatalf("got error %q, want %q", got.Code, code)
	}
	c.hearEnd()
}

// hearEnd checks that the server has closed the connection in an orderly way.
func (c client) hearEnd() {
	c.t.Helper()
	_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, data, err := c.ReadMessage()
	if !websocket.IsCloseError(err, websocket.CloseNormalClosure) {
		c.t.Fatalf("got %q, %v, want the connection closed", data, err)
	}
}

func host(t *testing.T, url string) (client, message) {
	t.Helper()
	c := dial(t, url, nil)
	c.say(message{T: "create", Era: "armistice", HostFactionID: "charter"})
	return c, c.hear("created")
}

func join(t *testing.T, url, code string) client {
	t.Helper()
	c := dial(t, url, nil)
	c.say(message{T: "join", RoomID: code})
	return c
}

func from(address string) http.Header {
	return http.Header{echo.HeaderXForwardedFor: {address}}
}

func TestTwoPlayersMeet(t *testing.T) {
	var log bytes.Buffer
	before := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&log, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(before) })

	url, hub := setup(t)
	h, created := host(t, url)
	if !regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{6}$`).MatchString(created.RoomID) {
		t.Errorf("room code %q", created.RoomID)
	}
	g := join(t, url, created.RoomID)
	joined := g.hear("peer-joined")
	guest := h.hear("peer-joined")

	// Both have to know both ids, because the game sorts commands by them.
	if joined.PeerID != created.PeerID || joined.SelfPeerID != guest.PeerID {
		t.Errorf("ids differ: host sees %q and %q, guest sees %q and %q",
			created.PeerID, guest.PeerID, joined.PeerID, joined.SelfPeerID)
	}
	if !strings.HasPrefix(created.PeerID, "host-") || !strings.HasPrefix(guest.PeerID, "guest-") {
		t.Errorf("ids don't begin with the role: %q, %q", created.PeerID, guest.PeerID)
	}
	if joined.Era != "armistice" || joined.HostFactionID != "charter" || joined.GuestFactionID != "marshalate" {
		t.Errorf("guest was told %+v", joined)
	}
	// The game tells the two kinds of "peer-joined" apart by this field.
	if guest.Era != "" {
		t.Errorf("host was told the era: %+v", guest)
	}
	if len(created.ICEServers) == 0 || len(joined.ICEServers) == 0 {
		t.Error("no ICE servers")
	}

	payload := `{"kind":"offer","description":{"sdp":"do-not-log-me <&>"}}`
	h.say(message{T: "signal", ID: "1", To: guest.PeerID, MsgID: "m1", Payload: json.RawMessage(payload)})
	got := g.hear("signal")
	if got.From != created.PeerID || got.ID != "1" || got.MsgID != "m1" {
		t.Errorf("relayed %+v", got)
	}
	var a, b any
	_ = json.Unmarshal([]byte(payload), &a)
	_ = json.Unmarshal(got.Payload, &b)
	if x, y := mustJSON(t, a), mustJSON(t, b); x != y {
		t.Errorf("payload changed from %s to %s", x, y)
	}
	g.say(message{T: "signal", ID: "2", To: created.PeerID, MsgID: "m2", Payload: json.RawMessage(`{"kind":"answer"}`)})
	if got := h.hear("signal"); got.From != guest.PeerID {
		t.Errorf("relayed %+v", got)
	}

	// The room is gone when both have left.
	_ = g.Close()
	if left := h.hear("peer-left"); left.PeerID != guest.PeerID || left.Reason != codePeerDisconnected {
		t.Errorf("got %+v", left)
	}
	h.say(message{T: "leave"})
	h.hearEnd()
	waitForRooms(t, hub, 0)

	hub.mu.Lock() // nobody writes to the log anymore
	defer hub.mu.Unlock()
	for _, secret := range []string{"do-not-log-me", created.RoomID} {
		if strings.Contains(log.String(), secret) {
			t.Errorf("%q was logged:\n%s", secret, log.String())
		}
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func waitForRooms(t *testing.T, hub *Hub, want int) {
	t.Helper()
	var got int
	for range 100 {
		hub.mu.Lock()
		got = len(hub.rooms)
		hub.mu.Unlock()
		if got == want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%d rooms, want %d", got, want)
}

func TestGuestGetsTheOtherSide(t *testing.T) {
	url, _ := setup(t)
	h := dial(t, url, nil)
	h.say(message{T: "create", Era: "armistice", HostFactionID: "marshalate"})
	g := join(t, url, h.hear("created").RoomID)
	if got := g.hear("peer-joined"); got.GuestFactionID != "charter" {
		t.Errorf("guest plays %q", got.GuestFactionID)
	}
}

func TestFullRoom(t *testing.T) {
	url, _ := setup(t)
	h, created := host(t, url)
	g := join(t, url, created.RoomID)
	g.hear("peer-joined")
	guest := h.hear("peer-joined")
	join(t, url, created.RoomID).hearError(codeRoomFull)

	// The two in it don't notice.
	h.say(message{T: "signal", To: guest.PeerID, MsgID: "m", Payload: json.RawMessage(`1`)})
	g.hear("signal")
}

func TestWrongCode(t *testing.T) {
	url, _ := setup(t)
	host(t, url)
	for _, code := range []string{"000000", "", "not a code"} {
		join(t, url, code).hearError(codeRoomNotFound)
	}
}

func TestExpiredRoom(t *testing.T) {
	url, hub := setup(t)
	h, created := host(t, url)
	hub.sweep(time.Now().Add(roomTTL - time.Minute))
	waitForRooms(t, hub, 1)

	// A guest starts the ten minutes again.
	hub.mu.Lock()
	hub.rooms[created.RoomID].expires = time.Now().Add(time.Second)
	hub.mu.Unlock()
	g := join(t, url, created.RoomID)
	g.hear("peer-joined")
	h.hear("peer-joined")
	hub.sweep(time.Now().Add(roomTTL - time.Minute))
	waitForRooms(t, hub, 1)

	hub.sweep(time.Now().Add(roomTTL + time.Second))
	h.hearError(codeRoomExpired)
	g.hearError(codeRoomExpired)
	join(t, url, created.RoomID).hearError(codeRoomNotFound)
}

func TestHostLeaves(t *testing.T) {
	url, hub := setup(t)
	h, created := host(t, url)
	g := join(t, url, created.RoomID)
	g.hear("peer-joined")
	_ = h.Close() // like a closed tab
	if left := g.hear("peer-left"); left.PeerID != created.PeerID {
		t.Errorf("got %+v", left)
	}
	g.hearEnd()
	waitForRooms(t, hub, 0)
	join(t, url, created.RoomID).hearError(codeRoomNotFound)
}

func TestNextGuestAfterOneLeft(t *testing.T) {
	url, _ := setup(t)
	h, created := host(t, url)
	first := join(t, url, created.RoomID)
	first.hear("peer-joined")
	gone := h.hear("peer-joined").PeerID
	_ = first.Close()
	h.hear("peer-left")

	// What was still on its way to the first guest goes nowhere.
	h.say(message{T: "signal", To: gone, MsgID: "late", Payload: json.RawMessage(`1`)})

	second := join(t, url, created.RoomID)
	self := second.hear("peer-joined").SelfPeerID
	if got := h.hear("peer-joined").PeerID; got != self || got == gone {
		t.Errorf("host sees %q, the second guest is %q, the first was %q", got, self, gone)
	}
	h.say(message{T: "signal", To: self, MsgID: "new", Payload: json.RawMessage(`2`)})
	if got := second.hear("signal"); got.MsgID != "new" {
		t.Errorf("the second guest got %+v", got)
	}
}

func TestLimits(t *testing.T) {
	url, hub := setup(t)
	create := func(address string) client {
		c := dial(t, url, from(address))
		c.say(message{T: "create", Era: "armistice", HostFactionID: "charter"})
		return c
	}
	for range maxCreates {
		create("203.0.113.7").hear("created")
	}
	create("203.0.113.7").hearError(codeRateLimited)
	// An address that the visitor made up stands before the one the proxy has added.
	create("198.51.100.1, 203.0.113.7").hearError(codeRateLimited)
	create("203.0.113.7, 10.0.0.12").hearError(codeRateLimited)
	create("203.0.113.8").hear("created")

	try := func(address string) client {
		c := dial(t, url, from(address))
		c.say(message{T: "join", RoomID: "000000"})
		return c
	}
	for range maxJoins {
		try("203.0.113.7").hearError(codeRoomNotFound)
	}
	try("203.0.113.7").hearError(codeRateLimited)

	hub.mu.Lock()
	defer hub.mu.Unlock()
	later := time.Now().Add(limitWindow)
	if !hub.creates.allow("203.0.113.7", later) || !hub.joins.allow("203.0.113.7", later) {
		t.Error("still limited after a minute")
	}
	hub.creates.sweep(later.Add(limitWindow))
	hub.joins.sweep(later.Add(limitWindow))
	if n := len(hub.creates.seen) + len(hub.joins.seen); n != 0 {
		t.Errorf("%d addresses are never forgotten", n)
	}
}

func TestLimitKey(t *testing.T) {
	for ip, want := range map[string]string{
		"203.0.113.7":          "203.0.113.7",
		"::ffff:203.0.113.7":   "203.0.113.7",
		"2001:db8:1:2:3:4:5:6": "2001:db8:1:2::/64",
		"2001:db8:1:2:ffff::1": "2001:db8:1:2::/64",
		"fe80::1%eth0":         "fe80::/64",
		"":                     "",
	} {
		if got := limitKey(ip); got != want {
			t.Errorf("limitKey(%q) = %q, want %q", ip, got, want)
		}
	}
}

func TestTooManyRooms(t *testing.T) {
	url, hub := setup(t)
	hub.mu.Lock()
	filler := &player{closed: true}
	for range maxRooms {
		code := hub.freeCode()
		hub.rooms[code] = &room{code: code, host: filler, expires: time.Now().Add(roomTTL)}
	}
	hub.mu.Unlock()
	c := dial(t, url, nil)
	c.say(message{T: "create", Era: "armistice", HostFactionID: "charter"})
	c.hearError(codeFailed)
}

func TestBadMessages(t *testing.T) {
	url, _ := setup(t)
	for name, raw := range map[string]string{
		"no JSON":       `hello`,
		"no object":     `null`,
		"old version":   `{"v":1,"t":"create","id":"1","era":"armistice","hostFactionId":"charter"}`,
		"unknown type":  `{"v":2,"t":"dance","id":"1"}`,
		"unknown era":   `{"v":2,"t":"create","id":"1","era":"other","hostFactionId":"charter"}`,
		"unknown side":  `{"v":2,"t":"create","id":"1","era":"armistice","hostFactionId":"other"}`,
		"no side":       `{"v":2,"t":"create","id":"1","era":"other"}`,
		"not in a room": `{"v":2,"t":"signal","id":"1","to":"x","msgId":"1","payload":{}}`,
	} {
		t.Run(name, func(t *testing.T) {
			c := dial(t, url, nil)
			if err := c.WriteMessage(websocket.TextMessage, []byte(raw)); err != nil {
				t.Fatal(err)
			}
			c.hearError(codeFailed)
		})
	}
	t.Run("two rooms at once", func(t *testing.T) {
		h, _ := host(t, url)
		h.say(message{T: "create", Era: "armistice", HostFactionID: "charter"})
		h.hearError(codeFailed)
	})
	t.Run("too long", func(t *testing.T) {
		h, _ := host(t, url)
		_ = h.WriteMessage(websocket.TextMessage, bytes.Repeat([]byte("x"), maxMessageSize+1))
		_ = h.SetReadDeadline(time.Now().Add(3 * time.Second))
		if _, _, err := h.ReadMessage(); !websocket.IsCloseError(err, websocket.CloseMessageTooBig) {
			t.Errorf("got %v", err)
		}
	})
}

func TestOnlyFromThisSite(t *testing.T) {
	for _, c := range []struct {
		host, origin string
		want         bool
	}{
		{"lystic.dev", "https://lystic.dev", true},
		{"lystic.dev", "https://example.com", false},
		{"lystic.dev", "null", false},
		{"lystic.dev", "", true},
		{"localhost:8080", "http://localhost:5173", true},
	} {
		r := httptest.NewRequest(http.MethodGet, "http://"+c.host+"/api/game/ws", nil)
		if c.origin != "" {
			r.Header.Set("Origin", c.origin)
		}
		if got := fromThisSite(r); got != c.want {
			t.Errorf("%+v: got %v", c, got)
		}
	}
}

// The game has its own copy of these.
func TestSameAsInTheGame(t *testing.T) {
	read := func(name string) string {
		data, err := os.ReadFile("../../../game/src/" + name)
		if err != nil {
			t.Fatal(err)
		}
		return string(data)
	}
	if !strings.Contains(read("net/wireProtocol.ts"), "PROTOCOL_VERSION = 2 as const") || protocolVersion != 2 {
		t.Error("the versions of the messages differ")
	}
	code := read("net/signaling.ts")
	if !strings.Contains(code, "ROOM_ID_ALPHABET = '"+codeAlphabet+"'") || !strings.Contains(code, "ROOM_ID_LENGTH = 6") || codeLength != 6 {
		t.Error("the room codes differ")
	}
	era := regexp.MustCompile(`id: '(\w+)',\s+\.\.\.ERAS\.\w+,\s+factions: \[faction\('(\w+)'\), faction\('(\w+)'\)\]`)
	found := era.FindAllStringSubmatch(read("core/eras.ts"), -1)
	if len(found) == 0 {
		t.Fatal("no eras found in eras.ts")
	}
	for _, m := range found {
		if m[1] == "tutorial" {
			continue // only for one player
		}
		if sides[m[1]] != [2]string{m[2], m[3]} {
			t.Errorf("%s has the sides %s and %s in the game, but %v here", m[1], m[2], m[3], sides[m[1]])
		}
	}
	if len(found)-1 != len(sides) {
		t.Errorf("%d eras for two players in the game, %d here", len(found)-1, len(sides))
	}
}
