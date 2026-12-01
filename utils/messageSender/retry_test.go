package messageSender

import (
	"errors"
	"fmt"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
)

type retryDecisionError struct {
	cause error
	retry bool
}

func (e *retryDecisionError) Error() string   { return e.cause.Error() }
func (e *retryDecisionError) Unwrap() error   { return e.cause }
func (e *retryDecisionError) Retryable() bool { return e.retry }

func retryProvider(t *testing.T, eventAPI bool, send func() error) *lifecycleTestProvider {
	t.Helper()
	lifecycleConfig(t)
	p := &lifecycleTestProvider{name: "retry-" + t.Name(), send: send}
	var provider factory.IMessageSender = p
	if eventAPI {
		provider = &lifecycleEventProvider{p}
	}
	lifecycleInstall(t, provider)
	return p
}

func TestSendEventDoesNotRetryPermanentError(t *testing.T) {
	for _, eventAPI := range []bool{false, true} {
		t.Run(fmt.Sprint(eventAPI), func(t *testing.T) {
			cause := errors.New("fixture permanent authentication failure")
			expected := fmt.Errorf("wrapped: %w", &retryDecisionError{cause: cause, retry: false})
			p := retryProvider(t, eventAPI, func() error { return expected })
			err := SendEvent(models.EventMessage{Event: "permanent"})
			if !errors.Is(err, cause) || p.calls.Load() != 1 {
				t.Fatalf("permanent error must return after one attempt: calls=%d err=%v", p.calls.Load(), err)
			}
		})
	}
}
func TestSendEventRetriesWithBoundedBackoff(t *testing.T) {
	for _, eventAPI := range []bool{false, true} {
		for _, kind := range []string{"temporary", "unknown", "recover"} {
			t.Run(fmt.Sprintf("event=%v/%s", eventAPI, kind), func(t *testing.T) {
				var offsets []time.Duration
				var start time.Time
				cause := errors.New("fixture transient failure")
				var failure error = cause
				if kind != "unknown" {
					failure = &retryDecisionError{cause: cause, retry: true}
				}
				retryProvider(t, eventAPI, func() error {
					offsets = append(offsets, time.Since(start))
					if kind == "recover" && len(offsets) == 2 {
						return nil
					}
					return failure
				})
				synctest.Test(t, func(t *testing.T) {
					start = time.Now()
					err := SendEvent(models.EventMessage{Event: "backoff"})
					want := []time.Duration{0, 250 * time.Millisecond, 750 * time.Millisecond}
					if kind == "recover" {
						want = want[:2]
					}
					if !slices.Equal(offsets, want) || time.Since(start) != want[len(want)-1] || (kind == "recover" && err != nil) || (kind != "recover" && !errors.Is(err, cause)) {
						t.Fatalf("retries need bounded exponential backoff and no final sleep: offsets=%v elapsed=%v want=%v err=%v", offsets, time.Since(start), want, err)
					}
				})
			})
		}
	}
}

func TestSendEventPreservesQQShortResponseSuccess(t *testing.T) {
	for _, eventAPI := range []bool{false, true} {
		t.Run(fmt.Sprint(eventAPI), func(t *testing.T) {
			p := retryProvider(t, eventAPI, func() error { return errors.New(`short response: \x00\x00\x00\x1a\x00\x00\x00`) })
			if err := SendEvent(models.EventMessage{}); err != nil || p.calls.Load() != 1 {
				t.Fatalf("QQ short response must succeed once: calls=%d err=%v", p.calls.Load(), err)
			}
		})
	}
}

type retryAfterError struct {
	cause error
	after time.Duration
}

func (e *retryAfterError) Error() string             { return e.cause.Error() }
func (e *retryAfterError) Unwrap() error             { return e.cause }
func (e *retryAfterError) RetryAfter() time.Duration { return e.after }

func TestSendEventHonorsRetryAfterWithinTotalWaitBudget(t *testing.T) {
	for _, eventAPI := range []bool{false, true} {
		for _, tc := range []struct {
			name  string
			after []time.Duration
			want  []time.Duration
		}{
			{"server-minimum", []time.Duration{2 * time.Second, 2 * time.Second}, []time.Duration{0, 2 * time.Second, 4 * time.Second}},
			{"too-long-do-not-truncate", []time.Duration{time.Hour}, []time.Duration{0}},
			{"cumulative-budget", []time.Duration{3 * time.Second, 3 * time.Second}, []time.Duration{0, 3 * time.Second}},
			{"exact-budget", []time.Duration{2 * time.Second, 3 * time.Second}, []time.Duration{0, 2 * time.Second, 5 * time.Second}},
			{"backoff-floor", []time.Duration{-time.Second, time.Millisecond}, []time.Duration{0, 250 * time.Millisecond, 750 * time.Millisecond}},
		} {
			t.Run(fmt.Sprintf("event=%v/%s", eventAPI, tc.name), func(t *testing.T) {
				var offsets []time.Duration
				var start time.Time
				cause := errors.New("fixture throttled")
				retryProvider(t, eventAPI, func() error {
					offsets = append(offsets, time.Since(start))
					i := len(offsets) - 1
					if i >= len(tc.after) {
						i = len(tc.after) - 1
					}
					return fmt.Errorf("wrapped: %w", &retryAfterError{cause: cause, after: tc.after[i]})
				})
				synctest.Test(t, func(t *testing.T) {
					start = time.Now()
					err := SendEvent(models.EventMessage{Event: "rate-limit"})
					if !errors.Is(err, cause) || !slices.Equal(offsets, tc.want) || time.Since(start) != tc.want[len(tc.want)-1] {
						t.Fatalf("retry_after must be honored in full or returned without sleeping/requesting early: offsets=%v want=%v elapsed=%v err=%v", offsets, tc.want, time.Since(start), err)
					}
				})
			})
		}
	}
}
