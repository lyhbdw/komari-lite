package public

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestAgentAssetMutableAliasesAndMissesAreNotCached(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	versionDir := filepath.Join(dir, AgentAssetVersion)
	if err := os.MkdirAll(versionDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{"", ".sha256", ".sig.json"} {
		if err := os.WriteFile(filepath.Join(versionDir, "komari-agent-linux-amd64"+suffix), []byte("current release"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv(agentAssetDirEnv, dir)
	router := gin.New()
	router.GET("/download/agent/:version/:asset", ServeAgentAsset)
	for _, tc := range []struct {
		name, version, asset string
		status               int
		mutable              bool
	}{
		{"latest binary", "latest", "komari-agent-linux-amd64", 200, true},
		{"latest CDN alias", "latest", "komari-agent-linux-amd64.bin", 200, true},
		{"latest checksum", "latest", "komari-agent-linux-amd64.sha256", 200, true},
		{"latest manifest", "latest", "komari-agent-linux-amd64.bin.sig.json", 200, true},
		{"pinned binary", AgentAssetVersion, "komari-agent-linux-amd64", 200, false},
		{"pinned manifest", AgentAssetVersion, "komari-agent-linux-amd64.sig.json", 200, false},
		{"missing architecture", "latest", "komari-agent-linux-arm64", 404, true},
		{"missing version", "99.99.99", "komari-agent-linux-amd64", 404, true},
		{"unknown asset", "latest", "not-a-release", 404, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := httptest.NewRecorder()
			router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/download/agent/"+tc.version+"/"+tc.asset, nil))
			if response.Code != tc.status {
				t.Fatalf("status=%d, want %d", response.Code, tc.status)
			}
			for _, header := range []string{"Cache-Control", "CDN-Cache-Control", "Cloudflare-CDN-Cache-Control"} {
				value := response.Header().Get(header)
				if tc.mutable {
					if !strings.Contains(value, "no-store") || strings.Contains(value, "immutable") {
						t.Errorf("mutable alias or miss has %s=%q; stale downloads must not be cached", header, value)
					}
				} else if !strings.Contains(value, "max-age=31536000") {
					t.Errorf("pinned release lost its cache policy: %s=%q", header, value)
				}
			}
		})
	}
}

func TestAgentLatestIgnoresStalePhysicalDirectory(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	for _, version := range []string{"latest", AgentAssetVersion} {
		if err := os.MkdirAll(filepath.Join(dir, version), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, arch := range []string{"amd64", "arm64"} {
		for _, suffix := range []string{"", ".bin", ".sha256", ".bin.sha256", ".sig.json", ".bin.sig.json"} {
			asset := "komari-agent-linux-" + arch + suffix
			for _, version := range []string{"latest", AgentAssetVersion} {
				data := []byte(fmt.Sprintf("%s/%s", version, asset))
				if err := os.WriteFile(filepath.Join(dir, version, asset), data, 0o644); err != nil {
					t.Fatal(err)
				}
			}
			t.Run(asset, func(t *testing.T) {
				t.Setenv(agentAssetDirEnv, dir)
				router := gin.New()
				router.GET("/download/agent/:version/:asset", ServeAgentAsset)
				response := httptest.NewRecorder()
				router.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/download/agent/latest/"+asset, nil))
				want := AgentAssetVersion + "/" + asset
				if response.Code != 200 || response.Body.String() != want {
					t.Fatalf("latest served stale physical directory: status=%d body=%q want=%q", response.Code, response.Body.String(), want)
				}
			})
		}
	}
}

func TestHostedAgentVersionMatchesAgentBuildVersion(t *testing.T) {
	data, err := os.ReadFile("../../agent/version/version.go")
	if err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile(`(?m)^var Current = "([^"]+)"`).FindSubmatch(data)
	if len(match) != 2 {
		t.Fatal("cannot identify the agent build version")
	}
	if got, want := strings.TrimPrefix(AgentAssetVersion, "v"), string(match[1]); got != want {
		t.Fatalf("hosted agent version %q differs from the agent build version %q", got, want)
	}
}
