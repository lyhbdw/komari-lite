package server

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lyhbdw/komari-lite/agent/internal/releasesign"
	v2 "github.com/lyhbdw/komari-lite/agent/protocol/v2"
)

func TestSignedUpdateSharedDeadlineStopsLaterCandidates(t *testing.T) {
	private := ed25519.NewKeyFromSeed(make([]byte, 32))
	oldPub, oldID := TrustedReleasePublicKey, TrustedReleaseKeyID
	TrustedReleasePublicKey = base64.StdEncoding.EncodeToString(private.Public().(ed25519.PublicKey))
	TrustedReleaseKeyID = "test"
	defer func() { TrustedReleasePublicKey, TrustedReleaseKeyID = oldPub, oldID }()

	var manifestRequests atomic.Int32
	controller := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		manifestRequests.Add(1)
		select {
		case <-r.Context().Done():
			return
		case <-time.After(time.Second):
			w.WriteHeader(http.StatusGatewayTimeout)
		}
	}))
	defer controller.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	started := time.Now()
	err := installSignedUpdateWithContext(ctx, []string{controller.URL + "/first", controller.URL + "/second"}, "9.0.0", assetName(), "", filepath.Join(t.TempDir(), "agent"))
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("update error = %v, want shared context deadline", err)
	}
	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("expired update budget took %s, want under 500ms", elapsed)
	}
	if got := manifestRequests.Load(); got != 1 {
		t.Fatalf("manifest requests = %d, want no later candidate after shared deadline", got)
	}
}

func TestSignedUpdateSharedDeadlineStopsSlowSmokeTest(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	private := ed25519.NewKeyFromSeed(make([]byte, 32))
	oldPub, oldID := TrustedReleasePublicKey, TrustedReleaseKeyID
	TrustedReleasePublicKey = base64.StdEncoding.EncodeToString(private.Public().(ed25519.PublicKey))
	TrustedReleaseKeyID = "test"
	defer func() { TrustedReleasePublicKey, TrustedReleaseKeyID = oldPub, oldID }()

	binary := []byte("#!/bin/sh\nexec sleep 1\n")
	hash := sha256.Sum256(binary)
	manifest := releasesign.Manifest{Version: "9.0.0", Asset: assetName(), SHA256: hex.EncodeToString(hash[:]), KeyID: "test"}
	manifest.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(private, manifest.Canonical()))
	controller := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".sig.json") {
			_ = json.NewEncoder(w).Encode(manifest)
			return
		}
		_, _ = w.Write(binary)
	}))
	defer controller.Close()

	exe := filepath.Join(t.TempDir(), "agent")
	original := []byte("old")
	if err := os.WriteFile(exe, original, 0o755); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	started := time.Now()
	err := installSignedUpdateWithContext(ctx, []string{controller.URL + "/valid"}, "9.0.0", assetName(), "", exe)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("update error = %v, want shared context deadline during smoke test", err)
	}
	if elapsed := time.Since(started); elapsed > 500*time.Millisecond {
		t.Fatalf("expired smoke-test budget took %s, want under 500ms", elapsed)
	}
	got, readErr := os.ReadFile(exe)
	if readErr != nil || string(got) != string(original) {
		t.Fatalf("original executable changed: %q, %v", got, readErr)
	}
}

func TestSignedUpdateFallsBackWithoutTrustingMirrorKey(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	private := ed25519.NewKeyFromSeed(make([]byte, 32))
	oldPub, oldID := TrustedReleasePublicKey, TrustedReleaseKeyID
	TrustedReleasePublicKey = base64.StdEncoding.EncodeToString(private.Public().(ed25519.PublicKey))
	TrustedReleaseKeyID = "test"
	defer func() { TrustedReleasePublicKey, TrustedReleaseKeyID = oldPub, oldID }()
	data := []byte("#!/bin/sh\nexit 0\n")
	manifest := releasesign.Manifest{Version: "9.0.0", Asset: assetName(), SHA256: checksum(string(data)), KeyID: "test"}
	manifest.Signature = base64.StdEncoding.EncodeToString(ed25519.Sign(private, manifest.Canonical()))
	var binaries atomic.Int32
	controller := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".sig.json") {
			switch {
			case strings.HasPrefix(r.URL.Path, "/bad-key"):
				// Even a matching digest with a mirror-provided trust key is invalid.
				json.NewEncoder(w).Encode(map[string]any{"version": manifest.Version, "asset": manifest.Asset, "sha256": manifest.SHA256, "key_id": "mirror", "signature": manifest.Signature, "public_key": TrustedReleasePublicKey})
			case strings.HasPrefix(r.URL.Path, "/missing"):
				w.WriteHeader(404)
			default:
				json.NewEncoder(w).Encode(manifest)
			}
			return
		}
		binaries.Add(1)
		if strings.HasPrefix(r.URL.Path, "/bad-binary") {
			w.Write([]byte("attacker bytes"))
			return
		}
		w.Write(data)
	}))
	defer controller.Close()
	exe := filepath.Join(t.TempDir(), "agent")
	if err := os.WriteFile(exe, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	candidates := []string{controller.URL + "/bad-key", controller.URL + "/missing", controller.URL + "/bad-binary", controller.URL + "/valid"}
	if err := installSignedUpdate(candidates, "9.0.0", assetName(), "", exe); err != nil {
		t.Fatal(err)
	}
	if got := binaries.Load(); got != 2 {
		t.Fatalf("binary requests=%d, expected only authenticated candidates", got)
	}
	got, _ := os.ReadFile(exe)
	if string(got) != string(data) {
		t.Fatal("fallback did not install authentic binary")
	}
}

func TestUpdateWithoutPinnedKeyRejectsWithoutDedup(t *testing.T) {
	resetRawEventState(t)
	oldPub, oldID := TrustedReleasePublicKey, TrustedReleaseKeyID
	TrustedReleasePublicKey, TrustedReleaseKeyID = "", ""
	defer func() { TrustedReleasePublicKey, TrustedReleaseKeyID = oldPub, oldID }()
	if processV2Event(nil, v2.MethodAgentUpdate, map[string]string{"version": "9.0.0"}, "no-trust") {
		t.Fatal("unconfigured update accepted")
	}
	v2AckMu.Lock()
	_, seen := v2SeenEvents["no-trust"]
	v2AckMu.Unlock()
	if seen {
		t.Fatal("unconfigured update marked seen")
	}
}
