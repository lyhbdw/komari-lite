package public

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/internal/config"
)

func TestNormalizeHTMLLanguage(t *testing.T) {
	tests := map[string]struct {
		input string
		want  string
	}{
		"hyphen language": {
			input: "zh-CN",
			want:  "zh-CN",
		},
		"underscore language": {
			input: "zh_CN",
			want:  "zh-CN",
		},
		"reject script injection": {
			input: `zh-CN" autofocus`,
		},
		"reject too short": {
			input: "z",
		},
		"trim and normalize": {
			input: " en_US ",
			want:  "en-US",
		},
		"reject empty": {},
		"reject single quote injection": {
			input: `ja-JP' onload='alert(1)`,
		},
		"reject script tag": {
			input: `<script>alert(1)</script>`,
		},
		"reject too long": {
			input: strings.Repeat("a", 33),
		},
	}

	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			if got := normalizeHTMLLanguage(tt.input); got != tt.want {
				t.Fatalf("normalizeHTMLLanguage(%q) = %q, want %q", tt.input, got, tt.want)
			}
		})
	}
}

func TestReplaceHTMLLanguage(t *testing.T) {
	tests := map[string]struct {
		html     string
		language string
		want     string
	}{
		"replace existing lang": {
			html:     `<html lang="en"><head></head></html>`,
			language: "zh-CN",
			want:     `<html lang="zh-CN"><head></head></html>`,
		},
		"replace existing single quoted lang": {
			html:     `<html lang='en'><head></head></html>`,
			language: "ja-JP",
			want:     `<html lang='ja-JP'><head></head></html>`,
		},
		"replace current zh-CN template": {
			html:     `<html lang="zh-CN"><head></head></html>`,
			language: "en-US",
			want:     `<html lang="en-US"><head></head></html>`,
		},
		"replace single quoted zh-CN template": {
			html:     `<html lang='zh-CN'><head></head></html>`,
			language: "ja-JP",
			want:     `<html lang='ja-JP'><head></head></html>`,
		},
		"replace legacy empty template": {
			html:     `<html lang=""><head></head></html>`,
			language: "en-US",
			want:     `<html lang="en-US"><head></head></html>`,
		},
		"replace single quoted legacy empty template": {
			html:     `<html lang=''><head></head></html>`,
			language: "ja_JP",
			want:     `<html lang='ja-JP'><head></head></html>`,
		},
		"empty cookie preserves zh-CN": {
			html: `<html lang="zh-CN"><head></head></html>`,
			want: `<html lang="zh-CN"><head></head></html>`,
		},
		"empty cookie preserves legacy empty lang": {
			html: `<html lang=''><head></head></html>`,
			want: `<html lang=''><head></head></html>`,
		},
		"reject injection in zh-CN template": {
			html:     `<html lang="zh-CN"><head></head></html>`,
			language: `en-US" onload="alert(1)`,
			want:     `<html lang="zh-CN"><head></head></html>`,
		},
		"reject injection in legacy empty template": {
			html:     `<html lang=''><head></head></html>`,
			language: `ja-JP' onload='alert(1)`,
			want:     `<html lang=''><head></head></html>`,
		},
		"preserve unrelated theme language": {
			html:     `<html lang="de-DE"><head></head></html>`,
			language: "en-US",
			want:     `<html lang="de-DE"><head></head></html>`,
		},
		"preserve unrelated theme attributes": {
			html:     `<html lang="zh-CN" dir="ltr"><head></head></html>`,
			language: "en-US",
			want:     `<html lang="zh-CN" dir="ltr"><head></head></html>`,
		},
		"insert missing lang": {
			html:     `<html><head></head></html>`,
			language: "ja_JP",
			want:     `<html lang="ja-JP"><head></head></html>`,
		},
		"ignore invalid lang": {
			html:     `<html lang="en"><head></head></html>`,
			language: `zh-CN" autofocus`,
			want:     `<html lang="en"><head></head></html>`,
		},
	}

	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			if got := replaceHTMLLanguage(tt.html, tt.language); got != tt.want {
				t.Fatalf("replaceHTMLLanguage() = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestReplaceHTMLLanguageCookieTemplates(t *testing.T) {
	// Read before staticTestEngine switches to an isolated temporary directory.
	template, err := os.ReadFile("../../theme/index.html")
	if err != nil {
		t.Fatal(err)
	}
	currentHTML := string(template)
	if !strings.Contains(currentHTML, `<html lang="zh-CN">`) {
		t.Fatal("current theme no longer contains the expected zh-CN opening tag")
	}

	engine, _ := staticTestEngine(t)
	for _, template := range []struct {
		name, html, defaultLanguage string
	}{
		{"current zh-CN", currentHTML, "zh-CN"},
		{"legacy empty", strings.Replace(currentHTML, `<html lang="zh-CN">`, `<html lang="">`, 1), ""},
	} {
		t.Run(template.name, func(t *testing.T) {
			defaultDistFiles[IndexFile] = []byte(template.html)
			for _, cookie := range []struct {
				name, header, wantLanguage string
			}{
				{"no cookie", "", template.defaultLanguage},
				{"empty cookie", "language=", template.defaultLanguage},
				{"English cookie", "language=en-US", "en-US"},
				{"Japanese cookie", "language=ja-JP", "ja-JP"},
				{"underscore cookie", "language=ja_JP", "ja-JP"},
				{"reject double quote injection", "language=en-US%22%20onload%3D%22alert%281%29", template.defaultLanguage},
				{"reject single quote injection", "language=ja-JP%27%20onload%3D%27alert%281%29", template.defaultLanguage},
			} {
				t.Run(cookie.name, func(t *testing.T) {
					for _, path := range []string{"/", "/instance/language-regression"} {
						req := httptest.NewRequest(http.MethodGet, path, nil)
						if cookie.header != "" {
							req.Header.Set("Cookie", cookie.header)
						}
						response := httptest.NewRecorder()
						engine.ServeHTTP(response, req)
						body := response.Body.String()
						wantTag := `<html lang="` + cookie.wantLanguage + `">`
						if response.Code != http.StatusOK || !strings.Contains(body, wantTag) {
							t.Errorf("GET %s with Cookie %q: status=%d, want %q in body %q", path, cookie.header, response.Code, wantTag, body)
						}
						if strings.Contains(body, "onload=") || strings.Contains(body, "alert(1)") {
							t.Errorf("GET %s reflected an unsafe language cookie: %q", path, body)
						}
					}
				})
			}
		})
	}
}

func TestEmbeddedDistDoesNotEmbedRawFiles(t *testing.T) {
	if _, err := PublicFS.ReadFile("defaultTheme/dist/index.html"); err == nil {
		t.Fatal("PublicFS still embeds the raw frontend files")
	}
	if content, ok := defaultDistFiles[IndexFile]; !ok || len(content) == 0 {
		t.Fatalf("embedded dist does not contain a non-empty %q", IndexFile)
	}
}

func TestServeIndexWithAdminReferer(t *testing.T) {
	db := dbcore.OpenTestDB(t)
	if err := config.SetDb(db); err != nil {
		t.Fatal(err)
	}

	gin.SetMode(gin.TestMode)
	engine := gin.New()
	Static(engine.Group("/"), func(handlers ...gin.HandlerFunc) {
		engine.NoRoute(handlers...)
	})

	// 1. GET / with Referer /admin should serve Lite theme, NOT __admin__
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Referer", "https://komari.beaver1376.top/admin")
	w := httptest.NewRecorder()
	engine.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", w.Code)
	}
	body := w.Body.String()
	if strings.Contains(body, `og:title" content="Monitor"`) {
		t.Fatalf("GET / with admin referer served __admin__ theme instead of default Lite theme: %s", body)
	}

	// 2. GET /admin should serve __admin__ theme
	reqAdmin := httptest.NewRequest(http.MethodGet, "/admin", nil)
	wAdmin := httptest.NewRecorder()
	engine.ServeHTTP(wAdmin, reqAdmin)
	if wAdmin.Code != http.StatusOK {
		t.Fatalf("expected 200 for /admin, got %d", wAdmin.Code)
	}
	bodyAdmin := wAdmin.Body.String()
	if !strings.Contains(bodyAdmin, `<div id="root"></div>`) {
		t.Fatalf("expected /admin to serve __admin__ SPA (root div): %s", bodyAdmin)
	}

	// 3. HEAD / should return 200
	reqHead := httptest.NewRequest(http.MethodHead, "/", nil)
	wHead := httptest.NewRecorder()
	engine.ServeHTTP(wHead, reqHead)
	if wHead.Code != http.StatusOK {
		t.Fatalf("expected 200 for HEAD /, got %d", wHead.Code)
	}

	// 4. Missing asset under /assets/ should return 404, not 200 HTML
	reqMissingAsset := httptest.NewRequest(http.MethodGet, "/assets/not-found-12345.js", nil)
	wMissingAsset := httptest.NewRecorder()
	engine.ServeHTTP(wMissingAsset, reqMissingAsset)
	if wMissingAsset.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing asset, got %d", wMissingAsset.Code)
	}
}
