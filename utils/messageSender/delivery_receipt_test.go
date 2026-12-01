package messageSender

import (
	"errors"
	"testing"

	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/internal/config"
	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
)

type receiptResult struct {
	accepted bool
	err      error
}

// The ABA integration test is the RED for the new receipt path. These guards
// pin its contract independently of notifier's conservative pre/post checks.
func TestDeliveryReceiptOutcomesAndLeaseRelease(t *testing.T) {
	for _, branch := range []string{"text", "event"} {
		for _, api := range []string{"event", "notification"} {
			for _, outcome := range []string{"disabled", "failure", "success", "config-error"} {
				t.Run(branch+"/"+api+"/"+outcome, func(t *testing.T) {
					lifecycleConfig(t)
					cause := errors.New("receipt fixture failure")
					p := &lifecycleTestProvider{name: "receipt-" + t.Name()}
					var provider factory.IMessageSender = p
					if branch == "event" {
						provider = &lifecycleEventProvider{p}
					}
					lifecycleInstall(t, provider)
					wantAccepted, wantCalls := false, int32(0)
					switch outcome {
					case "disabled":
						if err := config.Set(config.NotificationEnabledKey, false); err != nil {
							t.Fatal(err)
						}
					case "failure":
						p.send = func() error { return &retryDecisionError{cause: cause, retry: false} }
						wantCalls = 1
					case "success":
						wantAccepted, wantCalls = true, 1
					case "config-error":
						if err := dbcore.GetDBInstance().Migrator().DropTable(&config.ConfigItem{}); err != nil {
							t.Fatal(err)
						}
					}
					send := SendEventWithResult
					legacy := SendEvent
					if api == "notification" {
						send, legacy = SendNotificationWithResult, SendNotification
					}
					accepted, err := send(models.EventMessage{Event: "receipt", Message: "fixture"})
					wantError := outcome == "failure" || outcome == "config-error"
					if accepted != wantAccepted || (err != nil) != wantError || p.calls.Load() != wantCalls {
						t.Fatalf("receipt accepted=%v err=%v calls=%d; want %v error=%v calls=%d", accepted, err, p.calls.Load(), wantAccepted, wantError, wantCalls)
					}
					if outcome == "failure" && !errors.Is(err, cause) {
						t.Fatalf("receipt lost provider error: %v", err)
					}
					if outcome == "disabled" {
						if err := legacy(models.EventMessage{}); err != nil || p.calls.Load() != 0 {
							t.Fatalf("legacy disabled API must retain nil without delivery: err=%v calls=%d", err, p.calls.Load())
						}
					}
					if err := Shutdown(); err != nil {
						t.Fatal(err)
					}
					if p.destroys.Load() != 1 {
						t.Fatalf("receipt leaked lease on %s: destroys=%d", outcome, p.destroys.Load())
					}
				})
			}
		}
	}
}

func TestDeliveryReceiptIsBoundToConcurrentCall(t *testing.T) {
	for _, branch := range []string{"text", "event"} {
		t.Run(branch, func(t *testing.T) {
			lifecycleConfig(t)
			entered, release := make(chan struct{}), make(chan struct{})
			defer func() {
				select {
				case <-release:
				default:
					close(release)
				}
			}()
			p := &lifecycleTestProvider{name: "receipt-concurrent-" + branch}
			p.send = func() error { close(entered); <-release; return nil }
			var provider factory.IMessageSender = p
			if branch == "event" {
				provider = &lifecycleEventProvider{p}
			}
			lifecycleInstall(t, provider)
			done := make(chan receiptResult, 1)
			go func() {
				accepted, err := SendEventWithResult(models.EventMessage{Event: "inflight"})
				done <- receiptResult{accepted, err}
			}()
			lifecycleWait(t, entered)
			if err := config.Set(config.NotificationEnabledKey, false); err != nil {
				t.Fatal(err)
			}
			if accepted, err := SendNotificationWithResult(models.EventMessage{Event: "disabled-peer"}); accepted || err != nil {
				t.Fatalf("disabled peer inherited another call's receipt: accepted=%v err=%v", accepted, err)
			}
			if err := Shutdown(); err != nil {
				t.Fatal(err)
			}
			if p.destroys.Load() != 0 {
				t.Fatal("disabled peer released the in-flight call's provider lease")
			}
			close(release)
			result := lifecycleWait(t, done)
			if !result.accepted || result.err != nil || p.calls.Load() != 1 || p.destroys.Load() != 1 {
				t.Fatalf("accepted call lost its own result/lease after peer disabled: result=%+v calls=%d destroys=%d", result, p.calls.Load(), p.destroys.Load())
			}
		})
	}
}

func TestDeliveryReceiptValidationEarlyReturns(t *testing.T) {
	lifecycleConfig(t)
	if accepted, err := SendEventWithResult(models.EventMessage{}); accepted || err == nil {
		t.Fatalf("uninitialized send receipt: accepted=%v err=%v", accepted, err)
	}
	db := dbcore.GetDBInstance()
	if err := db.AutoMigrate(&models.Client{}); err != nil {
		t.Fatal(err)
	}
	p := &lifecycleTestProvider{name: "receipt-client-validation"}
	lifecycleInstall(t, p)
	if accepted, err := SendNotificationWithResult(models.EventMessage{Clients: []models.Client{{UUID: "missing-receipt-client"}}}); accepted || err == nil || p.calls.Load() != 0 {
		t.Fatalf("invalid clients must not get acceptance: accepted=%v err=%v calls=%d", accepted, err, p.calls.Load())
	}
	if err := Shutdown(); err != nil || p.destroys.Load() != 1 {
		t.Fatalf("client validation leaked provider: err=%v destroys=%d", err, p.destroys.Load())
	}
}
