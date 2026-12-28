package game

import (
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"

	"github.com/gorilla/websocket"
	"github.com/labstack/echo/v4"
)

var upgrader = websocket.Upgrader{CheckOrigin: fromThisSite}

// fromThisSite keeps other websites from opening rooms with the browsers of
// their visitors.
func fromThisSite(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return true // not a browser
	}
	u, err := url.Parse(origin)
	if err != nil {
		return false
	}
	if strings.EqualFold(u.Host, r.Host) {
		return true
	}
	// During development the page comes from Vite, on another port.
	host, _, err := net.SplitHostPort(r.Host)
	return err == nil && host == "localhost"
}

// Register mounts the relay at /api/game/ws.
func Register(api *echo.Group, hub *Hub) {
	api.GET("/game/ws", func(c echo.Context) error {
		conn, err := upgrader.Upgrade(c.Response(), c.Request(), nil)
		if err != nil {
			slog.Debug("game websocket upgrade failed", "error", err)
			return nil // Upgrade already wrote the HTTP error response
		}
		p := newPlayer(conn, limitKey(c.RealIP()))
		go p.write()
		go p.read(hub)
		return nil
	})
}
