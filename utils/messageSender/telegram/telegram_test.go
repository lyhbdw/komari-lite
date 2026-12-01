package telegram

import (
	"encoding/json"
	"errors"
	"fmt"

	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

type telegramRoundTripFunc func(*http.Request) (*http.Response, error)

func (f telegramRoundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

type telegramTrackedBody struct {
	io.Reader
	read   int
	closed bool
}

func (b *telegramTrackedBody) Read(p []byte) (int, error) {
	n, err := b.Reader.Read(p)
	b.read += n
	return n, err
}

func (b *telegramTrackedBody) Close() error {
	b.closed = true
	return nil
}

func TestSendTextMessageBoundsResponseBytes(t *testing.T) {
	originalTransport := http.DefaultTransport
	defer func() { http.DefaultTransport = originalTransport }()
	body := &telegramTrackedBody{Reader: strings.NewReader(`{"ok":false,"description":"` + strings.Repeat("x", 1<<20) + `"}`)}
	http.DefaultTransport = telegramRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: http.StatusBadGateway, Body: body, Header: make(http.Header)}, nil
	})
	sender := &TelegramSender{Addition: Addition{
		Endpoint: "https://telegram.invalid/bot", BotToken: "fixture-token", ChatID: "fixture-chat",
	}}
	err := sender.SendTextMessage("fixture message", "")
	t.Logf("response bytes read=%d body closed=%v", body.read, body.closed)
	if err == nil || body.read > 64<<10 || !body.closed {
		t.Fatalf("response exceeded 64 KiB read budget or was not closed: bytes=%d closed=%v error=%v", body.read, body.closed, err != nil)
	}
}

func TestSendTextMessageRedactsBotToken(t *testing.T) {
	const token = "12345:fixture-token"
	for _, tc := range []struct {
		name, endpoint, description string
		status                      int
		transportError              bool
	}{
		{name: "transport", transportError: true},
		{name: "status", status: http.StatusForbidden, description: "fixture rejection " + token},
		{name: "api", status: http.StatusOK, description: "fixture rejection " + token},
		{name: "encoded-description", status: http.StatusForbidden, description: "fixture rejection " + url.QueryEscape(token)},
		{name: "malformed-endpoint", endpoint: "http://["},
	} {
		t.Run(tc.name, func(t *testing.T) {
			originalTransport := http.DefaultTransport
			defer func() { http.DefaultTransport = originalTransport }()
			http.DefaultTransport = telegramRoundTripFunc(func(r *http.Request) (*http.Response, error) {
				if tc.transportError {
					return nil, errors.New("fixture rejection")
				}
				body, err := json.Marshal(map[string]any{"ok": false, "description": tc.description})
				if err != nil {
					t.Fatal(err)
				}
				return &http.Response{StatusCode: tc.status, Body: io.NopCloser(strings.NewReader(string(body))), Header: make(http.Header)}, nil
			})
			endpoint := tc.endpoint
			if endpoint == "" {
				endpoint = "https://telegram.invalid/bot"
			}
			sender := &TelegramSender{Addition: Addition{Endpoint: endpoint, BotToken: token, ChatID: "fixture-chat"}}
			err := sender.SendTextMessage("fixture message", "")
			if err == nil {
				t.Fatal("fixture rejection must return an error")
			}
			for _, secret := range []string{token, url.PathEscape(token), url.QueryEscape(token)} {
				if strings.Contains(err.Error(), secret) {
					t.Fatalf("bot token leaked in %s error: %v", tc.name, err)
				}
			}
			if !strings.Contains(err.Error(), "[REDACTED]") {
				t.Fatalf("redacted error must retain a placeholder: %v", err)
			}
		})
	}
}

type telegramReadFunc func([]byte) (int, error)

func (f telegramReadFunc) Read(p []byte) (int, error) { return f(p) }

func TestSendTextMessageCancelsStalledBodyRead(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		originalTransport := http.DefaultTransport
		defer func() { http.DefaultTransport = originalTransport }()
		var body *telegramTrackedBody
		cancelled := false
		http.DefaultTransport = telegramRoundTripFunc(func(r *http.Request) (*http.Response, error) {
			body = &telegramTrackedBody{Reader: telegramReadFunc(func([]byte) (int, error) {
				select {
				case <-r.Context().Done():
					cancelled = true
					return 0, r.Context().Err()
				case <-time.After(16 * time.Second):
					return 0, errors.New("fixture released stalled body")
				}
			})}
			return &http.Response{StatusCode: http.StatusOK, Body: body, Header: make(http.Header)}, nil
		})
		sender := &TelegramSender{Addition: Addition{
			Endpoint: "https://telegram.invalid/bot", BotToken: "fixture-token", ChatID: "fixture-chat",
		}}
		start := time.Now()
		err := sender.SendTextMessage("fixture message", "")
		if err == nil || !cancelled || time.Since(start) != 15*time.Second || body == nil || !body.closed {
			t.Fatalf("stalled response must cancel and close after 15s: cancelled=%v elapsed=%v body=%+v error=%v", cancelled, time.Since(start), body, err)
		}
	})
}

func TestSendTextMessagePreservesTelegramForm(t *testing.T) {
	for _, tc := range []struct{ name, message, title, want string }{
		{"prepend-title", "body", "title", "<b>title</b>\nbody"},
		{"existing-title", "title body", "title", "title body"},
		{"no-title", "body", "", "body"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			forms := make(chan url.Values, 1)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/botfixture-token/sendMessage" {
					t.Errorf("unexpected Telegram request: %s %s", r.Method, r.URL.Path)
				}
				if err := r.ParseForm(); err != nil {
					t.Error(err)
				}
				forms <- r.PostForm
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"ok":true,"result":{"message_id":1}}`)
			}))
			defer server.Close()
			sender := &TelegramSender{Addition: Addition{
				Endpoint: server.URL + "/bot", BotToken: "fixture-token", ChatID: "fixture-chat", MessageThreadID: "42",
			}}
			if err := sender.SendTextMessage(tc.message, tc.title); err != nil {
				t.Fatal(err)
			}
			form := <-forms
			if form.Get("text") != tc.want || form.Get("chat_id") != "fixture-chat" || form.Get("message_thread_id") != "42" || form.Get("parse_mode") != "HTML" {
				t.Fatalf("Telegram wire form changed: %v", form)
			}
		})
	}
}

func TestSendTextMessageRejectsEmptyMessage(t *testing.T) {
	originalTransport := http.DefaultTransport
	defer func() { http.DefaultTransport = originalTransport }()
	http.DefaultTransport = telegramRoundTripFunc(func(*http.Request) (*http.Response, error) {
		t.Error("empty message must not start an HTTP request")
		return nil, errors.New("unexpected request")
	})
	if err := (&TelegramSender{}).SendTextMessage("", ""); err == nil || err.Error() != "message is empty" {
		t.Fatalf("unexpected empty-message validation: %v", err)
	}
}

func TestSendTextMessageClosesResponseOnEveryResult(t *testing.T) {
	for _, tc := range []struct {
		name, json string
		status     int
		wantError  bool
	}{
		{"success", `{"ok":true}`, http.StatusOK, false},
		{"bad-json", `not json`, http.StatusOK, true},
		{"api-error", `{"ok":false,"description":"fixture denial"}`, http.StatusOK, true},
		{"status-error", `{"ok":true}`, http.StatusBadGateway, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			originalTransport := http.DefaultTransport
			defer func() { http.DefaultTransport = originalTransport }()
			body := &telegramTrackedBody{Reader: strings.NewReader(tc.json)}
			http.DefaultTransport = telegramRoundTripFunc(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: tc.status, Body: body, Header: make(http.Header)}, nil
			})
			sender := &TelegramSender{Addition: Addition{Endpoint: "https://telegram.invalid/bot", BotToken: "fixture-token", ChatID: "fixture-chat"}}
			err := sender.SendTextMessage("fixture message", "")
			if (err != nil) != tc.wantError || !body.closed {
				t.Fatalf("unexpected response handling: closed=%v err=%v wantError=%v", body.closed, err, tc.wantError)
			}
		})
	}
}

func TestSendTextMessageBoundsRequestDuration(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		originalTransport := http.DefaultTransport
		defer func() { http.DefaultTransport = originalTransport }()
		cancelled := false
		http.DefaultTransport = telegramRoundTripFunc(func(r *http.Request) (*http.Response, error) {
			select {
			case <-r.Context().Done():
				cancelled = true
				return nil, r.Context().Err()
			case <-time.After(16 * time.Second):
				return nil, errors.New("fixture released unbounded request")
			}
		})
		sender := &TelegramSender{Addition: Addition{
			Endpoint: "https://telegram.invalid/bot", BotToken: "fixture-token", ChatID: "fixture-chat",
		}}
		start := time.Now()
		err := sender.SendTextMessage("fixture message", "")
		t.Logf("request cancelled=%v elapsed=%v", cancelled, time.Since(start))
		if err == nil || !cancelled || time.Since(start) != 15*time.Second {
			t.Fatalf("notification request must cancel after 15s: cancelled=%v elapsed=%v err=%v", cancelled, time.Since(start), err)
		}
	})
}
func TestTelegramPermanentFailuresStayClassifiedAfterRedaction(t *testing.T) {
	const token = "12345:fixture-token"
	for _, tc := range []struct {
		name, body string
		status     int
	}{
		{"bad-request", `{"ok":false,"description":"bad HTML ` + token + `"}`, 400},
		{"unauthorized", `{"ok":false,"description":"bad token ` + token + `"}`, 401},
		{"forbidden", `{"ok":false,"description":"blocked ` + token + `"}`, 403},
		{"not-found", `not json ` + token, 404},
		{"unprocessable", `not json`, 422},
		{"api-error-code", `{"ok":false,"error_code":401,"description":"bad token ` + token + `"}`, 200},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer server.Close()
			sender := &TelegramSender{Addition: Addition{Endpoint: server.URL + "/bot", BotToken: token, ChatID: "fixture-chat"}}
			err := sender.SendTextMessage("fixture", "")
			var decision factory.Retryable
			if err == nil || !errors.As(fmt.Errorf("wrapped: %w", err), &decision) || decision.Retryable() || strings.Contains(err.Error(), token) {
				t.Fatalf("permanent Telegram failure lost classification/redaction: classified=%v err=%v", decision != nil, err)
			}
		})
	}
}

func TestTelegramConfigurationFailuresArePermanent(t *testing.T) {
	for _, tc := range []struct {
		name, message string
		addition      Addition
	}{
		{"empty-message", "", Addition{}},
		{"missing-token", "fixture", Addition{Endpoint: "https://telegram.invalid/bot", ChatID: "fixture-chat"}},
		{"missing-chat", "fixture", Addition{Endpoint: "https://telegram.invalid/bot", BotToken: "fixture-token"}},
		{"malformed-endpoint", "fixture", Addition{Endpoint: "http://[", BotToken: "fixture-token", ChatID: "fixture-chat"}},
		{"unsupported-scheme", "fixture", Addition{Endpoint: "ftp://telegram.invalid/bot", BotToken: "fixture-token", ChatID: "fixture-chat"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			original := http.DefaultTransport
			defer func() { http.DefaultTransport = original }()
			requests := 0
			http.DefaultTransport = telegramRoundTripFunc(func(*http.Request) (*http.Response, error) {
				requests++
				return nil, errors.New("fixture: invalid config reached transport")
			})
			err := (&TelegramSender{Addition: tc.addition}).SendTextMessage(tc.message, "")
			var decision factory.Retryable
			if err == nil || !errors.As(err, &decision) || decision.Retryable() || requests != 0 {
				t.Fatalf("invalid config must be permanent before network I/O: requests=%d classified=%v err=%v", requests, decision != nil, err)
			}
		})
	}
}
func TestTelegramTransientFailuresStayClassifiedAfterRedaction(t *testing.T) {
	const token = "12345:fixture-token"
	for _, tc := range []struct {
		name, body            string
		status                int
		transportErr, readErr bool
	}{
		{name: "network", transportErr: true},
		{name: "body-read", status: 200, readErr: true},
		{name: "malformed-success", status: 200, body: `not json`},
		{name: "server-500", status: 500, body: `{"ok":false,"description":"retry ` + token + `"}`},
		{name: "proxy-502-not-json", status: 502, body: `bad gateway`},
		{name: "unavailable-503", status: 503, body: `{"ok":false}`},
		{name: "gateway-504", status: 504, body: `{"ok":false}`},
		{name: "api-503", status: 200, body: `{"ok":false,"error_code":503,"description":"retry ` + token + `"}`},
		{name: "http-status-authoritative", status: 503, body: `{"ok":false,"error_code":401}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			original := http.DefaultTransport
			defer func() { http.DefaultTransport = original }()
			http.DefaultTransport = telegramRoundTripFunc(func(*http.Request) (*http.Response, error) {
				if tc.transportErr {
					return nil, errors.New("fixture connection reset " + token)
				}
				var reader io.Reader = strings.NewReader(tc.body)
				if tc.readErr {
					reader = telegramReadFunc(func([]byte) (int, error) { return 0, io.ErrUnexpectedEOF })
				}
				return &http.Response{StatusCode: tc.status, Header: make(http.Header), Body: io.NopCloser(reader)}, nil
			})
			sender := &TelegramSender{Addition: Addition{Endpoint: "https://telegram.invalid/bot", BotToken: token, ChatID: "fixture-chat"}}
			err := sender.SendTextMessage("fixture", "")
			var decision factory.Retryable
			if err == nil || !errors.As(fmt.Errorf("wrapped: %w", err), &decision) || !decision.Retryable() || strings.Contains(err.Error(), token) {
				t.Fatalf("transient Telegram failure lost classification/redaction: classified=%v err=%v", decision != nil, err)
			}
		})
	}
}
func TestTelegramRateLimitRetainsServerMinimumAfterRedaction(t *testing.T) {
	const token = "12345:fixture-token"
	const maximum = time.Duration(1<<63 - 1)
	for _, tc := range []struct {
		name, body, header string
		status             int
		want               time.Duration
	}{
		{"json", `{"ok":false,"error_code":429,"description":"slow ` + token + `","parameters":{"retry_after":2}}`, "", 429, 2 * time.Second},
		{"api-code", `{"ok":false,"error_code":429,"parameters":{"retry_after":3}}`, "", 200, 3 * time.Second},
		{"long", `{"ok":false,"parameters":{"retry_after":3600}}`, "", 429, time.Hour},
		{"duration-overflow", `{"ok":false,"parameters":{"retry_after":9223372037}}`, "", 429, maximum},
		{"integer-overflow", `{"ok":false,"parameters":{"retry_after":18446744073709551616}}`, "", 429, maximum},
		{"negative", `{"ok":false,"parameters":{"retry_after":-1}}`, "", 429, 0},
		{"http-header", `not JSON`, "4", 429, 4 * time.Second},
		{"header-overflow", `not JSON`, "18446744073709551616", 429, maximum},
		{"largest-minimum", `{"ok":false,"parameters":{"retry_after":2}}`, "5", 429, 5 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			original := http.DefaultTransport
			defer func() { http.DefaultTransport = original }()
			http.DefaultTransport = telegramRoundTripFunc(func(*http.Request) (*http.Response, error) {
				header := make(http.Header)
				if tc.header != "" {
					header.Set("Retry-After", tc.header)
				}
				return &http.Response{StatusCode: tc.status, Header: header, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
			})
			sender := &TelegramSender{Addition: Addition{Endpoint: "https://telegram.invalid/bot", BotToken: token, ChatID: "fixture-chat"}}
			err := sender.SendTextMessage("fixture", "")
			var decision factory.Retryable
			var after factory.RetryAfter
			if err == nil || !errors.As(err, &decision) || !decision.Retryable() || !errors.As(fmt.Errorf("wrapped: %w", err), &after) || after.RetryAfter() != tc.want || strings.Contains(err.Error(), token) {
				t.Fatalf("429 must retain full server minimum through redaction: classified=%v after=%v want=%v err=%v", decision != nil, after, tc.want, err)
			}
		})
	}
}
func TestTelegramPreservesHTTPDateAndMalformedResponseMinimum(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		header string
		want   time.Duration
	}{
		{"http-date", 429, "future", 4 * time.Second},
		{"past-http-date", 429, "past", 0},
		{"invalid-header", 429, "not a delay", 0},
		{"malformed-200-long-minimum", 200, "3600", time.Hour},
		{"http-date-on-server-error", 503, "future", 4 * time.Second},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				original := http.DefaultTransport
				defer func() { http.DefaultTransport = original }()
				header := tc.header
				if header == "future" {
					header = time.Now().Add(4 * time.Second).UTC().Format(http.TimeFormat)
				}
				if header == "past" {
					header = time.Now().Add(-time.Second).UTC().Format(http.TimeFormat)
				}
				http.DefaultTransport = telegramRoundTripFunc(func(*http.Request) (*http.Response, error) {
					h := make(http.Header)
					h.Set("Retry-After", header)
					return &http.Response{StatusCode: tc.status, Header: h, Body: io.NopCloser(strings.NewReader(`not JSON`))}, nil
				})
				sender := &TelegramSender{Addition: Addition{Endpoint: "https://telegram.invalid/bot", BotToken: "fixture-token", ChatID: "fixture-chat"}}
				err := sender.SendTextMessage("fixture", "")
				var after factory.RetryAfter
				if err == nil || !errors.As(err, &after) || after.RetryAfter() != tc.want {
					t.Fatalf("server minimum must survive HTTP dates and malformed bodies: after=%v want=%v err=%v", after, tc.want, err)
				}
			})
		})
	}
}
