package public

import (
	"github.com/gin-gonic/gin"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestStaticAssetCacheHeaders(t *testing.T) {
	r, _ := staticTestEngine(t)
	defaultDistFiles["assets/app-a1b2C3d4.js"] = []byte("public fingerprinted")
	adminDistFiles["assets/app-a1b2C3d4.js"] = []byte("admin fingerprinted")

	for _, files := range []map[string][]byte{defaultDistFiles, adminDistFiles} {
		files[".vite/manifest.json"] = []byte(`{"entry":{"file":"assets/app-a1b2C3d4.js"}}`)
	}
	r = gin.New()
	Static(r.Group("/"), func(h ...gin.HandlerFunc) { r.NoRoute(h...) })

	const immutable = "public, max-age=31536000, immutable"
	for _, tt := range []struct {
		name, method, path, referer, wantCache string
	}{
		{"hashed public asset", http.MethodGet, "/assets/app-a1b2C3d4.js", "", immutable},
		{"hashed admin asset", http.MethodGet, "/assets/app-a1b2C3d4.js", "https://example.com/admin", immutable},
		{"hashed asset HEAD", http.MethodHead, "/assets/app-a1b2C3d4.js", "", immutable},
		{"explicit theme hashed asset", http.MethodGet, "/themes/Lite/dist/assets/app-a1b2C3d4.js", "", immutable},
		{"unhashed asset", http.MethodGet, "/assets/shared.js", "", ""},
		{"html document", http.MethodGet, "/", "", ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest(tt.method, tt.path, nil)
			req.Header.Set("Referer", tt.referer)
			response := httptest.NewRecorder()
			r.ServeHTTP(response, req)
			if response.Code != http.StatusOK {
				t.Fatalf("status=%d, want %d", response.Code, http.StatusOK)
			}
			if got := response.Header().Get("Cache-Control"); got != tt.wantCache {
				t.Fatalf("Cache-Control=%q, want %q", got, tt.wantCache)
			}
		})
	}
}

func TestGeneratedAssetMembership(t *testing.T) {
	files := map[string][]byte{
		".vite/manifest.json":      []byte(`{"entry":{"file":"assets/index-a1b2C3d4.js","css":["assets/chunk-t0CFn_ju.css"]}}`),
		"assets/index-a1b2C3d4.js": []byte("js"), "assets/chunk-t0CFn_ju.css": []byte("css"),
	}
	generated := generatedAssetPaths(files)
	for _, tt := range []struct {
		name string
		want bool
	}{
		{"index-a1b2C3d4.js", true},
		{"chunk-t0CFn_ju.css", true},
		{"shared.js", false},
		{"my-internal-file-worker.js", false},
		{"theme-processor.css", false},
		{"theme-process.css", false},
		{"logo-a1b2.svg", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if got := generated["assets/"+tt.name]; got != tt.want {
				t.Fatalf("generatedAssetPaths(%q)=%v, want %v", tt.name, got, tt.want)
			}
		})
	}
}

func TestManifestCacheRoutes(t *testing.T) {
	r, _ := staticTestEngine(t)
	generated := []string{"assets/vueuse-abc123-.js", "assets/chunk-activity-abc-123.js", "assets/chunk-api-abc123.js", "assets/chunk-button--abc123.js", "assets/app-abc123.css", "assets/imported-abc123.svg"}
	fixed := []string{"assets/logo/os-openSUSE.svg", "assets/logo/os-OpenCloudOS.webp", "report-20241231.html", "assets/logo-20241231.svg", "favicon.svg", "apple-touch-icon.png"}
	for _, files := range []map[string][]byte{defaultDistFiles, adminDistFiles} {
		for _, name := range append(append([]string(nil), generated...), fixed...) {
			files[name] = []byte(name)
		}
		files[".vite/manifest.json"] = []byte(`{"index.html":{"file":"assets/vueuse-abc123-.js","css":["assets/app-abc123.css"],"assets":["assets/imported-abc123.svg"]},"activity":{"file":"assets/chunk-activity-abc-123.js"},"api":{"file":"assets/chunk-api-abc123.js"},"button":{"file":"assets/chunk-button--abc123.js"}}`)
	}
	// Re-register after setting the dist fixture, as production does after decode.
	r = gin.New()
	Static(r.Group("/"), func(h ...gin.HandlerFunc) { r.NoRoute(h...) })
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		for _, referer := range []string{"", "https://example.com/admin"} {
			for _, prefix := range []string{"/", "/themes/Lite/dist/", "/themes/__admin__/dist/"} {
				for _, name := range append(append([]string(nil), generated...), fixed...) {
					response := httptest.NewRecorder()
					request := httptest.NewRequest(method, prefix+name, nil)
					request.Header.Set("Referer", referer)
					r.ServeHTTP(response, request)
					want := ""
					for _, output := range generated {
						if output == name {
							want = immutableAssetCacheControl
						}
					}
					if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != want {
						t.Errorf("%s %s ref=%q status=%d cache=%q want=%q", method, prefix+name, referer, response.Code, response.Header().Get("Cache-Control"), want)
					}
					if prefix == "/" && name != "favicon.svg" && name != "apple-touch-icon.png" && !strings.Contains(response.Header().Get("Vary"), "Referer") {
						t.Errorf("%s %s missing Vary: Referer", method, prefix+name)
					}
				}
			}
		}
	}
}

func TestManifestMissingInvalidAndDiskOverride(t *testing.T) {
	for _, manifest := range []string{"", "not json", `{}`, `{"entry":{"file":"../escape.js"}}`, `{"entry":{"file":"assets/app-a1b2C3d4.js"},"bad":{"file":"assets/missing.js"}}`} {
		t.Run("untrusted manifest "+manifest, func(t *testing.T) {
			r, _ := staticTestEngine(t)
			defaultDistFiles["assets/app-a1b2C3d4.js"] = []byte("mutable")
			if manifest != "" {
				defaultDistFiles[".vite/manifest.json"] = []byte(manifest)
			}
			r = gin.New()
			Static(r.Group("/"), func(h ...gin.HandlerFunc) { r.NoRoute(h...) })
			for _, method := range []string{http.MethodGet, http.MethodHead} {
				for _, prefix := range []string{"/", "/themes/Lite/dist/"} {
					response := httptest.NewRecorder()
					r.ServeHTTP(response, httptest.NewRequest(method, prefix+"assets/app-a1b2C3d4.js", nil))
					if response.Code != 200 || response.Header().Get("Cache-Control") != "" {
						t.Errorf("untrusted manifest enabled immutable: status=%d cache=%q", response.Code, response.Header().Get("Cache-Control"))
					}
				}
			}
		})
	}
	t.Run("disk supersedes embedded output", func(t *testing.T) {
		r, _ := staticTestEngine(t)
		const name = "assets/app-a1b2C3d4.js"
		defaultDistFiles[name] = []byte("embedded")
		defaultDistFiles[".vite/manifest.json"] = []byte(`{"entry":{"file":"assets/app-a1b2C3d4.js"}}`)
		writeStaticTestFile(t, "data/theme/Lite/dist/"+name, "disk override")
		writeStaticTestFile(t, "data/theme/Lite/dist/.vite/manifest.json", `{"entry":{"file":"assets/app-a1b2C3d4.js"}}`)
		r = gin.New()
		Static(r.Group("/"), func(h ...gin.HandlerFunc) { r.NoRoute(h...) })
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			for _, prefix := range []string{"/", "/themes/Lite/dist/"} {
				response := httptest.NewRecorder()
				r.ServeHTTP(response, httptest.NewRequest(method, prefix+name, nil))
				if response.Code != 200 || response.Header().Get("Cache-Control") != "" {
					t.Errorf("disk override cached immutable: %d %q", response.Code, response.Header().Get("Cache-Control"))
				}
				if method == http.MethodGet && response.Body.String() != "disk override" {
					t.Errorf("wrong source: %q", response.Body.String())
				}
			}
		}
	})
}
func TestManifestSourceSelection(t *testing.T) {
	r, _ := staticTestEngine(t)
	const name = "assets/app-a1b2C3d4.js"
	defaultDistFiles[name], adminDistFiles[name] = []byte("visitor source"), []byte("admin source")
	// Only the admin build declares this output. Membership must follow the
	// selected source, not a URL-shaped global union of both build manifests.
	adminDistFiles[".vite/manifest.json"] = []byte(`{"entry":{"file":"assets/app-a1b2C3d4.js"}}`)
	r = gin.New()
	r.Use(func(c *gin.Context) { c.Writer.Header().Add("Vary", "Accept-Encoding"); c.Next() })
	Static(r.Group("/"), func(h ...gin.HandlerFunc) { r.NoRoute(h...) })
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		for _, tt := range []struct {
			url, referer, body, cache string
			vary                      bool
		}{
			{"/" + name, "", "visitor source", "", true},
			{"/" + name, "https://example.com/admin", "admin source", immutableAssetCacheControl, true},
			{"/themes/Lite/dist/" + name, "https://example.com/admin", "visitor source", "", false},
			{"/themes/__admin__/dist/" + name, "", "admin source", immutableAssetCacheControl, false},
		} {
			response := httptest.NewRecorder()
			request := httptest.NewRequest(method, tt.url, nil)
			request.Header.Set("Referer", tt.referer)
			r.ServeHTTP(response, request)
			if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != tt.cache {
				t.Errorf("%s %s ref=%q status=%d cache=%q want=%q", method, tt.url, tt.referer, response.Code, response.Header().Get("Cache-Control"), tt.cache)
			}
			if method == http.MethodGet && response.Body.String() != tt.body {
				t.Errorf("wrong source %q want %q", response.Body.String(), tt.body)
			}
			vary := strings.Join(response.Header().Values("Vary"), ",")
			if !strings.Contains(vary, "Accept-Encoding") || strings.Contains(vary, "Referer") != tt.vary {
				t.Errorf("Vary=%q want Referer=%v while preserving Accept-Encoding", vary, tt.vary)
			}
		}
	}
}
