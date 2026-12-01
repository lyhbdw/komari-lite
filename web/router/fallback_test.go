package router

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/internal/config"
	"github.com/lyhbdw/komari-lite/web/security"
	"gorm.io/gorm"
)

func fallbackTestRouter(t *testing.T) (*gin.Engine, *gorm.DB) {
	t.Helper()
	t.Chdir(t.TempDir())
	db := dbcore.OpenTestDB(t)
	if err := config.SetDb(db); err != nil {
		t.Fatal(err)
	}
	return liteTestRouter(), db
}

func TestUnknownAPIRoutesReturnJSON404(t *testing.T) {
	r, db := fallbackTestRouter(t)
	queries := 0
	if err := db.Callback().Query().After("gorm:query").Register(t.Name(), func(db *gorm.DB) {
		if db.Statement.Table == "configs" {
			queries++
		}
	}); err != nil {
		t.Fatal(err)
	}

	for _, path := range []string{"/api", "/api/", "/api/not-found", "/api/admin/not-found", "/api/v3/not-found"} {
		for _, method := range []string{http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodDelete} {
			t.Run(method+" "+path, func(t *testing.T) {
				queries = 0
				w := httptest.NewRecorder()
				r.ServeHTTP(w, httptest.NewRequest(method, path, nil))
				if w.Code != http.StatusNotFound || !strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") {
					t.Fatalf("%s status=%d type=%q", method, w.Code, w.Header().Get("Content-Type"))
				}
				if method != http.MethodHead {
					assertDisabledResponse(t, w.Code, w.Header(), w.Body.Bytes())
				}
				if queries != 0 {
					t.Errorf("unknown API performed %d configuration queries", queries)
				}
			})
		}
	}

	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodPut, "/api/login", nil))
	assertDisabledResponse(t, w.Code, w.Header(), w.Body.Bytes())
}

func TestUnknownAPIFallbackPreservesSPARoutes(t *testing.T) {
	r, _ := fallbackTestRouter(t)
	for _, path := range []string{"/instance/example", "/admin/settings", "/apiary"} {
		t.Run(path, func(t *testing.T) {
			w := httptest.NewRecorder()
			r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
			if w.Code != http.StatusOK || !strings.HasPrefix(w.Header().Get("Content-Type"), "text/html") || !strings.Contains(w.Body.String(), "<html") {
				t.Fatalf("SPA route changed: status=%d type=%q", w.Code, w.Header().Get("Content-Type"))
			}
		})
	}
}

func TestUnknownAPIFallbackPreservesCORS(t *testing.T) {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.Use(security.NewCorsController("").Middleware())
	Register(r)
	for _, tt := range []struct {
		name, method, origin string
		status               int
	}{
		{"allowed preflight", http.MethodOptions, "http://example.com", http.StatusNoContent},
		{"denied preflight", http.MethodOptions, "https://untrusted.example", http.StatusForbidden},
		{"denied origin", http.MethodGet, "https://untrusted.example", http.StatusForbidden},
	} {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest(tt.method, "http://example.com/api/not-found", nil)
			req.Header.Set("Origin", tt.origin)
			w := httptest.NewRecorder()
			r.ServeHTTP(w, req)
			if w.Code != tt.status {
				t.Fatalf("CORS status=%d, want %d", w.Code, tt.status)
			}
		})
	}
}
