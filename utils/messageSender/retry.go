package messageSender

import (
	"errors"
	"time"

	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
)

// Keep a worker's retry waiting finite, independently of per-provider I/O
// timeouts. Excess server delays are returned for a later scheduling cycle.
const maxRetryWait = 5 * time.Second

func sendWithRetry(send func() error) (attempts int, err error) {
	var waited time.Duration
	for attempts < 3 {
		attempts++
		err = send()
		// Accept QQ's legacy control bytes and their printable diagnostic form.
		if err == nil || err.Error() == "short response: \x00\x00\x00\x1a\x00\x00\x00" ||
			err.Error() == "short response: \\x00\\x00\\x00\\x1a\\x00\\x00\\x00" {
			return attempts, nil
		}
		var decision factory.Retryable
		if errors.As(err, &decision) && !decision.Retryable() {
			break
		}
		if attempts == 3 {
			break
		}
		delay := 250 * time.Millisecond << (attempts - 1)
		var after factory.RetryAfter
		if errors.As(err, &after) {
			if minimum := after.RetryAfter(); minimum > delay {
				delay = minimum
			}
		}
		if delay > maxRetryWait-waited {
			break
		}
		time.Sleep(delay)
		waited += delay
	}
	return attempts, err
}
