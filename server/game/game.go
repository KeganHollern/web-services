// Package game serves Armistice, the game in /game. It has its own build and
// its own start page, so it can't go through the handler for the rest of the site.
package game

import (
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/labstack/echo/v4"
)

const (
	home  = "/armistice"
	month = "public, max-age=2592000"
)

// The runtime image has no list of file types, and Go only knows the common ones.
var types = map[string]string{
	".glb":         "model/gltf-binary",
	".ogg":         "audio/ogg",
	".wasm":        "application/wasm",
	".webmanifest": "application/manifest+json",
	".webp":        "image/webp",
	".woff2":       "font/woff2",
}

// Register serves the built game in dir at /armistice/.
func Register(e *echo.Echo, dir string) {
	for ext, typ := range types {
		// Only fails for a malformed type, and these are constants.
		_ = mime.AddExtensionType(ext, typ)
	}
	e.Match([]string{http.MethodGet, http.MethodHead}, home, func(c echo.Context) error {
		target := home + "/"
		if query := c.QueryString(); query != "" {
			target += "?" + query
		}
		return c.Redirect(http.StatusFound, target)
	})
	e.Match([]string{http.MethodGet, http.MethodHead}, home+"/*", serve(dir))
}

// Owns says whether a request is for the game and not for the rest of the site.
func Owns(c echo.Context) bool {
	p := c.Request().URL.Path
	return p == home || strings.HasPrefix(p, home+"/")
}

// HideQuery keeps the room codes of invite links (/armistice/?room=CODE) out of
// the request log. It has to run before the logger.
func HideQuery(next echo.HandlerFunc) echo.HandlerFunc {
	return func(c echo.Context) error {
		if Owns(c) {
			// Only the log uses this field. The address itself is in URL.
			req := c.Request()
			req.RequestURI = req.URL.EscapedPath()
		}
		return next(c)
	}
}

func serve(dir string) echo.HandlerFunc {
	return func(c echo.Context) error {
		// Clean also removes every "..", so the file is always inside dir.
		name := path.Clean("/" + strings.TrimPrefix(c.Request().URL.Path, home+"/"))
		if name == "/" {
			name = "/index.html"
		}
		file := filepath.Join(dir, filepath.FromSlash(name))
		info, err := os.Stat(file)
		if err != nil || info.IsDir() {
			// The site's start page instead of a 404 would leave the game waiting forever.
			// Not kept either, because the file may be there after the next deploy.
			c.Response().Header().Set("Cache-Control", "no-store")
			return c.String(http.StatusNotFound, "not found")
		}
		c.Response().Header().Set("Cache-Control", cacheFor(name))
		return c.File(file)
	}
}

func cacheFor(name string) string {
	switch {
	case strings.HasPrefix(name, "/assets/"):
		// Their names change with their content.
		return "public, max-age=31536000, immutable"
	case name == "/index.html", name == "/version.json":
		return "no-cache"
	default:
		return month
	}
}
