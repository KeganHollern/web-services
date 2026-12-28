package game

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/labstack/echo/v4"
	"github.com/labstack/echo/v4/middleware"
)

func server(t *testing.T) *echo.Echo {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "armistice")
	for name, body := range map[string]string{
		"../secret.txt":            "outside",
		"index.html":               "the game",
		"version.json":             `{"buildId":"1"}`,
		"assets/menu-abc123.js":    "code",
		"assets/track-abc123.ogg":  "music",
		"draco/draco_decoder.wasm": "wasm",
	} {
		file := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	e := echo.New()
	Register(e, dir)
	return e
}

func TestServe(t *testing.T) {
	e := server(t)
	const year = "public, max-age=31536000, immutable"
	for _, tt := range []struct {
		path, body, cache, contentType string
		status                         int
	}{
		{"/armistice/", "the game", "no-cache", "text/html; charset=utf-8", 200},
		{"/armistice/?scene=galaxy", "the game", "no-cache", "text/html; charset=utf-8", 200},
		{"/armistice/version.json", `{"buildId":"1"}`, "no-cache", "application/json", 200},
		{"/armistice/assets/menu-abc123.js", "code", year, "text/javascript; charset=utf-8", 200},
		{"/armistice/assets/track-abc123.ogg", "music", year, "audio/ogg", 200},
		{"/armistice/draco/draco_decoder.wasm", "wasm", month, "application/wasm", 200},
		{"/armistice/assets/gone.js", "not found", "no-store", "text/plain; charset=UTF-8", 404},
		{"/armistice/assets/", "not found", "no-store", "text/plain; charset=UTF-8", 404},
		{"/armistice/../secret.txt", "not found", "no-store", "text/plain; charset=UTF-8", 404},
		{"/armistice/..%2fsecret.txt", "not found", "no-store", "text/plain; charset=UTF-8", 404},
	} {
		t.Run(tt.path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			e.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tt.path, nil))
			if rec.Code != tt.status || rec.Body.String() != tt.body {
				t.Errorf("got %d %q, want %d %q", rec.Code, rec.Body, tt.status, tt.body)
			}
			if got := rec.Header().Get("Cache-Control"); got != tt.cache {
				t.Errorf("Cache-Control: got %q, want %q", got, tt.cache)
			}
			if got := rec.Header().Get("Content-Type"); got != tt.contentType {
				t.Errorf("Content-Type: got %q, want %q", got, tt.contentType)
			}
		})
	}
}

func TestAddsTheLastSlash(t *testing.T) {
	e := server(t)
	for path, want := range map[string]string{
		"/armistice":         "/armistice/",
		"/armistice?stats=1": "/armistice/?stats=1",
	} {
		rec := httptest.NewRecorder()
		e.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusFound || rec.Header().Get("Location") != want {
			t.Errorf("%s: got %d to %q, want a redirect to %q", path, rec.Code, rec.Header().Get("Location"), want)
		}
	}
}

func TestOwns(t *testing.T) {
	for path, want := range map[string]bool{
		"/armistice": true, "/armistice/": true, "/armistice/assets/a.js": true,
		"/": false, "/armistices": false, "/blog/armistice": false,
	} {
		c := echo.New().NewContext(httptest.NewRequest(http.MethodGet, path, nil), httptest.NewRecorder())
		if got := Owns(c); got != want {
			t.Errorf("Owns(%s) = %v, want %v", path, got, want)
		}
	}
}

func TestRoomCodesStayOutOfTheLog(t *testing.T) {
	e := server(t)
	var log bytes.Buffer
	e.Use(HideQuery, middleware.LoggerWithConfig(middleware.LoggerConfig{Output: &log})) //nolint:staticcheck // the one that main.go uses
	for _, target := range []string{"/armistice/?room=ABC123", "/armistice?room=ABC123", "/other?page=2"} {
		e.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, target, nil))
	}
	if strings.Contains(log.String(), "ABC123") {
		t.Errorf("a room code is in the log: %s", log.String())
	}
	if !strings.Contains(log.String(), `"uri":"/armistice/"`) || !strings.Contains(log.String(), `"uri":"/other?page=2"`) {
		t.Errorf("the rest of the log should stay as it was: %s", log.String())
	}
}
