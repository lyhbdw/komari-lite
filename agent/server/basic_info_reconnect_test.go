package server

import (
	"encoding/json"
	"io"
	"net/http"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lyhbdw/komari-lite/agent/dnsresolver"
	monitoring "github.com/lyhbdw/komari-lite/agent/monitoring/unit"
)

type auditRoundTripper func(*http.Request) (*http.Response, error)

func (f auditRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Retained from the read-only AGENT-01 overlay probe: count actual upload stacks.
func auditQueuedUploads() int {
	b := make([]byte, 1<<19)
	n := runtime.Stack(b, true)
	count := 0
	for _, part := range strings.Split(string(b[:n]), "\n\n") {
		if strings.Contains(part, "/server.uploadBasicInfo(") {
			count++
		}
	}
	return count
}

func auditReconnectWorkers() int {
	b := make([]byte, 1<<19)
	n := runtime.Stack(b, true)
	count := 0
	for _, part := range strings.Split(string(b[:n]), "\n\n") {
		if strings.Contains(part, "created by github.com/lyhbdw/komari-lite/agent/server.onReconnected") {
			count++
		}
	}
	return count
}

func auditWaitReconnectIdle(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for auditReconnectWorkers() != 0 {
		if time.Now().After(deadline) {
			t.Fatal("reconnect upload workers did not exit")
		}
		runtime.Gosched()
	}
}

// Copied from agent_audit_test.go; drain by worker completion rather than
// requiring all eight requests, so the same assertion can verify coalescing.
func TestAuditReconnectBasicInfoWorkMustBeBounded(t *testing.T) {
	requests := make(chan struct{}, 16)
	auditBasicInfoFixture(t, auditRoundTripper(func(*http.Request) (*http.Response, error) {
		requests <- struct{}{}
		return auditBasicInfoResponse(http.StatusInternalServerError), nil
	}))
	basicInfoUpload.Lock()
	for i := 0; i < 8; i++ {
		onReconnected()
	}
	deadline := time.Now().Add(100 * time.Millisecond)
	queued := 0
	for time.Now().Before(deadline) {
		queued = auditQueuedUploads()
		if queued >= 8 {
			break
		}
		runtime.Gosched()
	}
	basicInfoUpload.Unlock()
	// Wait for all real work, including a coalesced trailing refresh, before
	// restoring shared flags/client state (also safe under the race detector).
	auditWaitReconnectIdle(t)
	t.Logf("8 reconnect callbacks: blocked upload goroutines=%d, requests after drain=%d", queued, len(requests))
	if count := len(requests); count < 1 || count > 2 {
		t.Errorf("requests after reconnect burst=%d; want at most initial plus one merged retry", count)
	}
	if queued == 0 {
		t.Fatal("fixture did not observe a blocked upload")
	}
	if queued > 1 {
		t.Fatalf("8 reconnect callbacks created %d upload goroutines blocked on the same mutex; want bounded/coalesced reconnect work", queued)
	}
}

func auditBasicInfoFixture(t *testing.T, transport http.RoundTripper) {
	t.Helper()
	auditWaitReconnectIdle(t)
	saved := *flags
	flags.Endpoint = "http://127.0.0.1:1"
	flags.Token = "reconnect-test-token"
	flags.CustomIpv4, flags.CustomIpv6 = "192.0.2.1", "2001:db8::1"
	flags.GetIpAddrFromNic = false
	flags.PreferIPVersion = ""
	flags.DisableCompression = true
	flags.InfoReportInterval = 5
	flags.MigrationReadyFile = ""
	monitoring.InvalidateIPCache()
	cachedBasicInfo()
	client := dnsresolver.GetHTTPClientWithPreference(30*time.Second, "")
	previousTransport := client.Transport
	client.Transport = transport
	basicInfoUpload.Lock()
	previousPayload, previousSentAt := basicInfoUpload.lastPayload, basicInfoUpload.sentAt
	basicInfoUpload.lastPayload, basicInfoUpload.sentAt = "", time.Time{}
	basicInfoUpload.Unlock()
	googleRegionState.Lock()
	previousChecks := googleRegionState.checks
	googleRegionState.checks = initialGoogleRegionChecks()
	googleRegionState.Unlock()
	t.Cleanup(func() {
		auditWaitReconnectIdle(t)
		// Synchronize with the last uploader before restoring shared fixtures.
		basicInfoUpload.Lock()
		basicInfoUpload.lastPayload, basicInfoUpload.sentAt = previousPayload, previousSentAt
		client.Transport = previousTransport
		*flags = saved
		basicInfoUpload.Unlock()
		googleRegionState.Lock()
		googleRegionState.checks = previousChecks
		googleRegionState.Unlock()
		monitoring.InvalidateIPCache()
	})
}

func auditSetGoogleCountry(country string) {
	now := time.Now().UTC()
	googleRegionState.Lock()
	googleRegionState.checks = initialGoogleRegionChecks()
	googleRegionState.checks.CheckedAt = &now
	googleRegionState.checks.IPv4.GoogleAccounts = regionProbeResult{Country: country, Status: regionProbeStatusOK, CheckedAt: &now}
	googleRegionState.Unlock()
}

func auditBasicInfoResponse(status int) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader("")), Header: make(http.Header)}
}

func TestReconnectBasicInfoKeepsLatestRefresh(t *testing.T) {
	seen := make(chan string, 16)
	release := make(chan struct{})
	var releaseOnce sync.Once
	unblock := func() { releaseOnce.Do(func() { close(release) }) }
	defer unblock()
	var calls atomic.Int32
	auditBasicInfoFixture(t, auditRoundTripper(func(r *http.Request) (*http.Response, error) {
		var envelope struct {
			Params struct {
				Info struct {
					Checks googleRegionChecks `json:"google_regions"`
				} `json:"info"`
			} `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&envelope); err != nil {
			return nil, err
		}
		seen <- envelope.Params.Info.Checks.IPv4.GoogleAccounts.Country
		if calls.Add(1) == 1 {
			<-release
		}
		return auditBasicInfoResponse(http.StatusOK), nil
	}))
	auditSetGoogleCountry("US")
	onReconnected()
	select {
	case first := <-seen:
		if first != "US" {
			t.Fatalf("first country=%q; want US", first)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("first upload did not reach transport")
	}
	// The current payload has already been collected. A plain busy/drop gate
	// would lose this final state change even though the upload later succeeds.
	auditSetGoogleCountry("CN")
	var burst sync.WaitGroup
	for i := 0; i < 8; i++ {
		burst.Add(1)
		go func() { defer burst.Done(); onReconnected() }()
	}
	burst.Wait()
	if queued := auditQueuedUploads(); queued != 1 {
		t.Errorf("blocked uploads=%d; want one active upload", queued)
	}
	unblock()
	auditWaitReconnectIdle(t)
	if got := calls.Load(); got != 2 {
		t.Fatalf("latest refresh lost: requests=%d; want initial plus one coalesced refresh", got)
	}
	select {
	case last := <-seen:
		if last != "CN" {
			t.Fatalf("trailing country=%q; want CN", last)
		}
	default:
		t.Fatal("missing trailing payload")
	}
	t.Log("one active upload plus one coalesced refresh delivered latest country CN")
}

func TestReconnectBasicInfoReleasesAdmissionOnEveryResult(t *testing.T) {
	for _, failure := range []string{"http_status", "transport", "response_parse", "request_build", "marshal"} {
		t.Run(failure, func(t *testing.T) {
			var calls atomic.Int32
			var failing atomic.Bool
			failing.Store(true)
			auditBasicInfoFixture(t, auditRoundTripper(func(*http.Request) (*http.Response, error) {
				calls.Add(1)
				if failing.Load() {
					switch failure {
					case "http_status":
						return auditBasicInfoResponse(http.StatusInternalServerError), nil
					case "transport":
						return nil, io.ErrUnexpectedEOF
					case "response_parse":
						response := auditBasicInfoResponse(http.StatusOK)
						response.Body = io.NopCloser(strings.NewReader("not json"))
						return response, nil
					}
				}
				return auditBasicInfoResponse(http.StatusOK), nil
			}))
			basicInfoUpload.Lock()
			previousEndpoint, previousData := flags.Endpoint, staticBasicInfo.data
			expectedFailedCalls := int32(1)
			switch failure {
			case "request_build":
				flags.Endpoint = "://invalid"
				expectedFailedCalls = 0
			case "marshal":
				staticBasicInfo.data = map[string]interface{}{"invalid": make(chan struct{})}
				expectedFailedCalls = 0
			}
			basicInfoUpload.Unlock()

			onReconnected()
			auditWaitReconnectIdle(t)
			basicInfoUpload.Lock()
			if basicInfoUpload.lastPayload != "" || !basicInfoUpload.sentAt.IsZero() {
				t.Error("failed upload consumed the successful payload cache")
			}
			flags.Endpoint, staticBasicInfo.data = previousEndpoint, previousData
			basicInfoUpload.Unlock()
			if state := reconnectBasicInfoState.Load(); state != reconnectBasicInfoIdle {
				t.Fatalf("admission after error=%d; want idle", state)
			}
			if got := calls.Load(); got != expectedFailedCalls {
				t.Fatalf("failed request calls=%d; want %d", got, expectedFailedCalls)
			}

			// An error does not spin/retry by itself, but the next reconnect
			// retries the same payload and succeeds (without cache poisoning).
			failing.Store(false)
			onReconnected()
			auditWaitReconnectIdle(t)
			if got := calls.Load(); got != expectedFailedCalls+1 {
				t.Fatalf("retry requests=%d; want %d", got, expectedFailedCalls+1)
			}
			if state := reconnectBasicInfoState.Load(); state != reconnectBasicInfoIdle {
				t.Fatalf("admission after success=%d; want idle", state)
			}
			basicInfoUpload.Lock()
			if basicInfoUpload.lastPayload == "" || basicInfoUpload.sentAt.IsZero() {
				t.Error("successful upload did not populate the cache")
			}
			basicInfoUpload.Unlock()

			onReconnected()
			auditWaitReconnectIdle(t)
			if got := calls.Load(); got != expectedFailedCalls+1 {
				t.Fatalf("fresh successful payload was not deduplicated: requests=%d", got)
			}
			if state := reconnectBasicInfoState.Load(); state != reconnectBasicInfoIdle {
				t.Fatalf("admission after dedup=%d; want idle", state)
			}

			// DoUploadBasicInfoWorks uses this same upload path. Expiration
			// must still permit periodic reporting of an unchanged payload.
			basicInfoUpload.Lock()
			basicInfoUpload.sentAt = time.Now().Add(-6 * time.Minute)
			basicInfoUpload.Unlock()
			if err := uploadBasicInfo(); err != nil {
				t.Fatalf("periodic upload: %v", err)
			}
			if got := calls.Load(); got != expectedFailedCalls+2 {
				t.Fatalf("expired payload was not reported: requests=%d", got)
			}
			t.Log("error -> idle -> retry success -> idle -> dedup -> idle; expired payload reported again")
		})
	}
}
