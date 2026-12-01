package factory

import "time"

// Retryable is optional. An explicitly permanent delivery error must not be
// retried. Providers that do not classify errors retain the legacy attempt cap.
type Retryable interface {
	error
	Retryable() bool
}

// RetryAfter supplies the minimum delay before another attempt. The caller must
// wait the full interval or return the error; it must never cap the delay and
// issue an early request. A non-positive interval leaves backoff unchanged.
type RetryAfter interface {
	error
	RetryAfter() time.Duration
}

// DeliveryError preserves a provider's retry classification across wrapping.
type DeliveryError struct {
	Err       error
	Temporary bool
	After     time.Duration
}

func (e *DeliveryError) Error() string             { return e.Err.Error() }
func (e *DeliveryError) Unwrap() error             { return e.Err }
func (e *DeliveryError) Retryable() bool           { return e.Temporary }
func (e *DeliveryError) RetryAfter() time.Duration { return e.After }
