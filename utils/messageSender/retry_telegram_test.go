package messageSender

import (
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/utils/messageSender/telegram"
)

type retryTelegramTransport func(*http.Request) (*http.Response, error)

func (f retryTelegramTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Exercise the real SendEvent -> retry helper -> Telegram -> redaction pipeline.
// Only the HTTP transport is replaced, so no fixture can contact a recipient.
func TestTelegramRetryPolicyEndToEnd(t *testing.T) {
	const token = "12345:fixture-token"
	for _, tc := range []struct {
		name, body string
		header     string
		status     int
		recover    bool
		network    bool
		want       []time.Duration
	}{
		{name: "long-header-malformed-200", status: 200, body: `not JSON`, header: "3600", want: []time.Duration{0}},
		{name: "http-date-then-success", status: 429, body: `not JSON`, header: "future", recover: true, want: []time.Duration{0, 2 * time.Second}},
		{name: "authentication", status: 401, body: `{"ok":false,"description":"bad token ` + token + `"}`, want: []time.Duration{0}},
		{name: "server", status: 503, body: `upstream unavailable`, want: []time.Duration{0, 250 * time.Millisecond, 750 * time.Millisecond}},
		{name: "network", network: true, want: []time.Duration{0, 250 * time.Millisecond, 750 * time.Millisecond}},
		{name: "rate-limit-then-success", status: 429, body: `{"ok":false,"description":"slow ` + token + `","parameters":{"retry_after":2}}`, recover: true, want: []time.Duration{0, 2 * time.Second}},
		{name: "api-rate-limit", status: 200, body: `{"ok":false,"error_code":429,"parameters":{"retry_after":2}}`, want: []time.Duration{0, 2 * time.Second, 4 * time.Second}},
		{name: "long-rate-limit", status: 429, body: `{"ok":false,"parameters":{"retry_after":3600}}`, want: []time.Duration{0}},
		{name: "cumulative-rate-limit", status: 429, body: `{"ok":false,"parameters":{"retry_after":3}}`, want: []time.Duration{0, 3 * time.Second}},
		{name: "overflow-rate-limit", status: 429, body: `{"ok":false,"parameters":{"retry_after":18446744073709551616}}`, want: []time.Duration{0}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			lifecycleConfig(t)
			sender := &telegram.TelegramSender{Addition: telegram.Addition{Endpoint: "https://telegram.invalid/bot", BotToken: token, ChatID: "fixture-chat"}}
			lifecycleInstall(t, sender)
			original := http.DefaultTransport
			defer func() { http.DefaultTransport = original }()
			var start time.Time
			var offsets []time.Duration
			http.DefaultTransport = retryTelegramTransport(func(r *http.Request) (*http.Response, error) {
				offsets = append(offsets, time.Since(start))
				if r.URL.Host != "telegram.invalid" {
					t.Fatalf("unexpected fixture target: %s", r.URL.Host)
				}
				if tc.network {
					return nil, errors.New("fixture network failure " + token)
				}
				status, body := tc.status, tc.body
				if tc.recover && len(offsets) > 1 {
					status, body = 200, `{"ok":true}`
				}
				header := make(http.Header)
				minimum := tc.header
				if minimum == "future" {
					minimum = time.Now().Add(2 * time.Second).UTC().Format(http.TimeFormat)
				}
				if minimum != "" {
					header.Set("Retry-After", minimum)
				}
				return &http.Response{StatusCode: status, Header: header, Body: io.NopCloser(strings.NewReader(body))}, nil
			})
			synctest.Test(t, func(t *testing.T) {
				start = time.Now()
				err := SendEvent(models.EventMessage{Event: "fixture", Message: "fixture"})
				if (err == nil) != tc.recover || !slices.Equal(offsets, tc.want) || time.Since(start) != tc.want[len(tc.want)-1] {
					t.Fatalf("Telegram retry pipeline mismatch: offsets=%v want=%v elapsed=%v err=%v", offsets, tc.want, time.Since(start), err)
				}
				if err != nil && strings.Contains(err.Error(), token) {
					t.Fatal("token leaked in returned delivery error")
				}
				var logs []models.Log
				if err := dbcore.GetDBInstance().Find(&logs).Error; err != nil {
					t.Fatal(err)
				}
				if len(logs) != 1 {
					t.Fatalf("expected one delivery audit record, got %d", len(logs))
				}
				for _, record := range logs {
					if strings.Contains(record.Message, token) {
						t.Fatal("token leaked into audit log")
					}
				}
			})
		})
	}
}
