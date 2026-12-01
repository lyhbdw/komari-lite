package messageSender

import (
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/lyhbdw/komari-lite/database/models"
)

// Construct actual HEAD-compatible control bytes, not raw printable \\x00 text.
func legacyQQBinaryResponse() error {
	return errors.New("short response: " + string([]byte{0x00, 0x00, 0x00, 0x1a, 0x00, 0x00, 0x00}))
}

func TestRetryLegacyQQBinarySuccessWithoutSleep(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		calls := 0
		start := time.Now()
		attempts, err := sendWithRetry(func() error { calls++; return legacyQQBinaryResponse() })
		t.Logf("legacy bytes=% x attempts=%d calls=%d elapsed=%s err=%v", []byte(legacyQQBinaryResponse().Error()), attempts, calls, time.Since(start), err)
		if err != nil || attempts != 1 || calls != 1 || time.Since(start) != 0 {
			t.Fatalf("binary QQ success must stop once without sleeping: attempts=%d calls=%d elapsed=%s err=%v", attempts, calls, time.Since(start), err)
		}
	})
}

func TestDeliveryReceiptLegacyQQBinarySuccess(t *testing.T) {
	for _, branch := range []string{"text", "event"} {
		t.Run(branch, func(t *testing.T) {
			p := retryProvider(t, branch == "event", legacyQQBinaryResponse)
			synctest.Test(t, func(t *testing.T) {
				start := time.Now()
				accepted, err := SendEventWithResult(models.EventMessage{Event: "legacy-binary-QQ"})
				if !accepted || err != nil || p.calls.Load() != 1 || time.Since(start) != 0 {
					t.Fatalf("binary QQ receipt must accept once without sleep: accepted=%v err=%v calls=%d elapsed=%s", accepted, err, p.calls.Load(), time.Since(start))
				}
			})
		})
	}
}
