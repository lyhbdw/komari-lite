package notifier

import (
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/internal/config"
	v2 "github.com/lyhbdw/komari-lite/protocol/v2"
	"github.com/lyhbdw/komari-lite/utils/messageSender"
	runtimeagent "github.com/lyhbdw/komari-lite/web/agent"
	"gorm.io/gorm"
)

func alertDeliveryFixture(t *testing.T, id string) *auditSender {
	t.Helper()
	_, sender := auditFixture(t, id)
	alertCache = alertStateMap{}
	t.Cleanup(func() { alertCache = alertStateMap{} })
	for key, value := range map[string]any{
		AlertEnabledKey:  true,
		AlertCpuKey:      90.0,
		AlertMemoryKey:   90.0,
		AlertDiskKey:     90.0,
		AlertCooldownKey: 30,
	} {
		if err := config.Set(key, value); err != nil {
			t.Fatal(err)
		}
	}
	runtimeagent.RecordReport(v2.Report{
		UUID: id, CPU: v2.CPUReport{Usage: 95},
		Ram:  v2.RamReport{Total: 100, Used: 95},
		Disk: v2.DiskReport{Total: 100, Used: 95},
	})
	return sender
}

func expireDeliveryFixture(t *testing.T, id string) (*gorm.DB, *auditSender) {
	t.Helper()
	db, sender := auditFixture(t, id)
	expireCache = expireStateMap{}
	t.Cleanup(func() { expireCache = expireStateMap{} })
	for key, value := range map[string]any{
		config.ExpireNotificationEnabledKey:  true,
		config.ExpireNotificationLeadDaysKey: 7,
	} {
		if err := config.Set(key, value); err != nil {
			t.Fatal(err)
		}
	}
	setReminderExpiry(t, db, id, time.Now().UTC().Add(36*time.Hour))
	return db, sender
}

func setReminderExpiry(t *testing.T, db *gorm.DB, id string, expiry time.Time) {
	t.Helper()
	if err := db.Model(&models.Client{}).Where("uuid = ?", id).Update("expired_at", expiry).Error; err != nil {
		t.Fatal(err)
	}
	clients.InvalidateClientsCache()
}

// A recovered provider panic must not leave notification claims permanently held.
// Recovery belongs to this test caller; a sender implementation may recover too.
func runReminderCheck(check func()) (panicked any) {
	defer func() { panicked = recover() }()
	check()
	return nil
}

func concurrentReminderChecks(check func()) {
	var peers sync.WaitGroup
	for i := 0; i < 16; i++ {
		peers.Add(1)
		go func() {
			defer peers.Done()
			check()
		}()
	}
	peers.Wait()
}

func checkReminderSingleFlight(t *testing.T, sender *auditSender, check func(), fail bool) {
	t.Helper()
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var once sync.Once
	defer once.Do(func() { close(release) })
	var attempts atomic.Int32
	sender.setFail(fail)
	sender.beforeSend = func(event models.EventMessage) {
		if attempts.Add(1) == 1 {
			close(entered)
			<-release
		}
	}
	go func() { defer close(done); check() }()
	<-entered // The real provider is blocked with all relevant claims held.
	concurrentReminderChecks(check)
	if got := attempts.Load(); got != 1 {
		t.Errorf("same-key checks reached blocked provider %d times, want 1", got)
	}
	if calls, successes := sender.counts(); calls != 0 || successes != 0 {
		t.Errorf("in-flight delivery was counted as complete: calls=%d successes=%d want 0/0", calls, successes)
	}
	once.Do(func() { close(release) })
	<-done
	firstCalls := 1
	if fail {
		firstCalls = 3 // Unknown provider errors retain sender's three attempts.
	}
	wantSuccesses := 1
	if fail {
		wantSuccesses = 0
	}
	if calls, successes := sender.counts(); calls != firstCalls || successes != wantSuccesses {
		t.Fatalf("first delivery calls=%d successes=%d want %d/%d", calls, successes, firstCalls, wantSuccesses)
	}
	sender.setFail(false)
	concurrentReminderChecks(check)
	wantCalls := 1
	if fail {
		wantCalls = 4
	}
	if calls, successes := sender.counts(); calls != wantCalls || successes != 1 {
		t.Fatalf("success-only cooldown/retry calls=%d successes=%d want %d/1", calls, successes, wantCalls)
	}
	check()
	if calls, successes := sender.counts(); calls != wantCalls || successes != 1 {
		t.Fatalf("successful delivery did not deduplicate: calls=%d successes=%d want %d/1", calls, successes, wantCalls)
	}
}

func TestAlertConcurrentDeliverySingleFlight(t *testing.T) {
	for _, fail := range []bool{false, true} {
		name := "success"
		if fail {
			name = "error_then_retry"
		}
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				sender := alertDeliveryFixture(t, "alert-singleflight-"+name)
				checkReminderSingleFlight(t, sender, CheckAlert, fail)
			})
		})
	}
}

func TestExpireConcurrentDeliverySingleFlight(t *testing.T) {
	for _, fail := range []bool{false, true} {
		name := "success"
		if fail {
			name = "error_then_retry"
		}
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				_, sender := expireDeliveryFixture(t, "expire-singleflight-"+name)
				checkReminderSingleFlight(t, sender, CheckExpire, fail)
			})
		})
	}
}

func TestAlertProviderPanicReleasesAllClaims(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		sender := alertDeliveryFixture(t, "alert-provider-panic")
		entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var unblock sync.Once
		defer unblock.Do(func() { close(release) })
		var panicNow atomic.Bool
		panicNow.Store(true)
		var attempts atomic.Int32
		var enteredOnce sync.Once
		sender.beforeSend = func(event models.EventMessage) {
			attempts.Add(1)
			if panicNow.Load() {
				enteredOnce.Do(func() { close(entered) })
				<-release
				panic("deterministic resource-alert provider panic")
			}
			for _, metric := range []string{"cpu", "memory", "disk"} {
				if !strings.Contains(event.Message.(string), metric+" 95.0%") {
					t.Errorf("panic stranded %s claim: %q", metric, event.Message)
				}
			}
		}
		go func() { defer close(done); runReminderCheck(CheckAlert) }()
		<-entered
		concurrentReminderChecks(CheckAlert)
		if got := attempts.Load(); got != 1 {
			t.Errorf("same-key panic delivery overlapped: attempts=%d want 1", got)
		}
		unblock.Do(func() { close(release) })
		<-done
		panicNow.Store(false)
		if calls, successes := sender.counts(); calls != 0 || successes != 0 {
			t.Fatalf("panicked delivery unexpectedly completed: calls=%d successes=%d want 0/0", calls, successes)
		}
		CheckAlert()
		if calls, successes := sender.counts(); calls != 1 || successes != 1 {
			t.Fatalf("provider panic permanently held alert claims: calls=%d successes=%d want 1/1", calls, successes)
		}
		CheckAlert()
		if calls, successes := sender.counts(); calls != 1 || successes != 1 {
			t.Fatalf("recovered success did not cool down: calls=%d successes=%d want 1/1", calls, successes)
		}
	})
}

func TestExpireProviderPanicReleasesClaim(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		_, sender := expireDeliveryFixture(t, "expire-provider-panic")
		entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var unblock sync.Once
		defer unblock.Do(func() { close(release) })
		var panicNow atomic.Bool
		panicNow.Store(true)
		var attempts atomic.Int32
		var enteredOnce sync.Once
		sender.beforeSend = func(models.EventMessage) {
			attempts.Add(1)
			if panicNow.Load() {
				enteredOnce.Do(func() { close(entered) })
				<-release
				panic("deterministic expiry provider panic")
			}
		}
		go func() { defer close(done); runReminderCheck(CheckExpire) }()
		<-entered
		concurrentReminderChecks(CheckExpire)
		if got := attempts.Load(); got != 1 {
			t.Errorf("same-key panic delivery overlapped: attempts=%d want 1", got)
		}
		unblock.Do(func() { close(release) })
		<-done
		panicNow.Store(false)
		if calls, successes := sender.counts(); calls != 0 || successes != 0 {
			t.Fatalf("panicked delivery unexpectedly completed: calls=%d successes=%d want 0/0", calls, successes)
		}
		CheckExpire()
		if calls, successes := sender.counts(); calls != 1 || successes != 1 {
			t.Fatalf("provider panic permanently held expiry claim: calls=%d successes=%d want 1/1", calls, successes)
		}
		CheckExpire()
		if calls, successes := sender.counts(); calls != 1 || successes != 1 {
			t.Fatalf("recovered success did not deduplicate: calls=%d successes=%d want 1/1", calls, successes)
		}
	})
}

func TestExpireRenewalKeepsInFlightClaim(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "expire-renewal-inflight"
		db, sender := expireDeliveryFixture(t, id)
		entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var unblock sync.Once
		defer unblock.Do(func() { close(release) })
		var attempts atomic.Int32
		sender.beforeSend = func(models.EventMessage) {
			if attempts.Add(1) == 1 {
				close(entered)
				<-release
			}
		}
		go func() { defer close(done); CheckExpire() }()
		<-entered
		setReminderExpiry(t, db, id, time.Now().UTC().Add(30*24*time.Hour))
		CheckExpire() // Renewal clears the completed reminder tier, not the live claim.
		setReminderExpiry(t, db, id, time.Now().UTC().Add(40*time.Hour))
		concurrentReminderChecks(CheckExpire)
		if got := attempts.Load(); got != 1 {
			t.Errorf("renewal cleared an in-flight expiry claim: attempts=%d want 1", got)
		}
		unblock.Do(func() { close(release) })
		<-done
		if calls, successes := sender.counts(); calls != 1 || successes != 1 {
			t.Fatalf("renewal overlap sent duplicates: calls=%d successes=%d want 1/1", calls, successes)
		}
	})
}

func TestExpireRenewalRejectsStaleCompletion(t *testing.T) {
	for _, outcome := range []string{"success", "error", "panic"} {
		t.Run(outcome, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				id := "expire-renewal-completion-" + outcome
				db, sender := expireDeliveryFixture(t, id)
				entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
				var unblock sync.Once
				defer unblock.Do(func() { close(release) })
				var attempts atomic.Int32
				var panicNow atomic.Bool
				panicNow.Store(outcome == "panic")
				sender.setFail(outcome == "error")
				sender.beforeSend = func(models.EventMessage) {
					if attempts.Add(1) == 1 {
						close(entered)
						<-release
					}
					if panicNow.Load() {
						panic("deterministic obsolete expiry delivery panic")
					}
				}
				go func() { defer close(done); runReminderCheck(CheckExpire) }()
				<-entered
				setReminderExpiry(t, db, id, time.Now().UTC().Add(30*24*time.Hour))
				CheckExpire()
				CheckExpire() // Repeated renewal checks must keep invalidation idempotent.
				unblock.Do(func() { close(release) })
				<-done
				sender.setFail(false)
				panicNow.Store(false)
				firstCalls, firstSuccesses := 1, 1
				switch outcome {
				case "error":
					firstCalls, firstSuccesses = 3, 0
				case "panic":
					firstCalls, firstSuccesses = 0, 0
				}
				if calls, successes := sender.counts(); calls != firstCalls || successes != firstSuccesses {
					t.Fatalf("obsolete %s delivery calls=%d successes=%d want %d/%d", outcome, calls, successes, firstCalls, firstSuccesses)
				}
				// Reenter the same day tier under a new expiry without another far-future check.
				// A late successful send must not resurrect the tier cleared by renewal.
				setReminderExpiry(t, db, id, time.Now().UTC().Add(40*time.Hour))
				concurrentReminderChecks(CheckExpire)
				if calls, successes := sender.counts(); calls != firstCalls+1 || successes != firstSuccesses+1 {
					t.Fatalf("stale %s completion suppressed new reminder: calls=%d successes=%d want %d/%d", outcome, calls, successes, firstCalls+1, firstSuccesses+1)
				}
				CheckExpire()
				if calls, successes := sender.counts(); calls != firstCalls+1 || successes != firstSuccesses+1 {
					t.Fatalf("new reminder did not deduplicate: calls=%d successes=%d want %d/%d", calls, successes, firstCalls+1, firstSuccesses+1)
				}
			})
		})
	}
}

func TestReminderUnavailableDeliveryDoesNotConsumeState(t *testing.T) {
	for _, kind := range []string{"alert", "expire"} {
		for _, unavailable := range []string{"disabled", "empty", "uninitialized"} {
			t.Run(kind+"/"+unavailable, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					id := "reminder-unavailable-" + kind + "-" + unavailable
					var sender *auditSender
					check := CheckAlert
					if kind == "alert" {
						sender = alertDeliveryFixture(t, id)
					} else {
						_, sender = expireDeliveryFixture(t, id)
						check = CheckExpire
					}
					var err error
					switch unavailable {
					case "disabled":
						err = config.Set(config.NotificationEnabledKey, false)
					case "empty":
						err = messageSender.LoadProvider("empty", "{}")
					case "uninitialized":
						err = messageSender.Shutdown()
					}
					if err != nil {
						t.Fatal(err)
					}
					check()
					if calls, successes := sender.counts(); calls != 0 || successes != 0 {
						t.Fatalf("unavailable provider sent: calls=%d successes=%d want 0/0", calls, successes)
					}
					if err := config.Set(config.NotificationEnabledKey, true); err != nil {
						t.Fatal(err)
					}
					if err := messageSender.LoadProvider(sender.GetName(), "{}"); err != nil {
						t.Fatal(err)
					}
					concurrentReminderChecks(check)
					check()
					if calls, successes := sender.counts(); calls != 1 || successes != 1 {
						t.Fatalf("%s consumed %s state: calls=%d successes=%d want 1/1", unavailable, kind, calls, successes)
					}
				})
			})
		}
	}
}

func TestReminderDisabledDuringDeliveryRemainsRetryable(t *testing.T) {
	for _, kind := range []string{"alert", "expire"} {
		t.Run(kind, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				id := "reminder-disabled-during-" + kind
				var sender *auditSender
				check := CheckAlert
				if kind == "alert" {
					sender = alertDeliveryFixture(t, id)
				} else {
					_, sender = expireDeliveryFixture(t, id)
					check = CheckExpire
				}
				entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
				var unblock sync.Once
				defer unblock.Do(func() { close(release) })
				var attempts atomic.Int32
				sender.beforeSend = func(models.EventMessage) {
					if attempts.Add(1) == 1 {
						close(entered)
						<-release
					}
				}
				go func() { defer close(done); check() }()
				<-entered
				if err := config.Set(config.NotificationEnabledKey, false); err != nil {
					t.Fatal(err)
				}
				concurrentReminderChecks(check)
				unblock.Do(func() { close(release) })
				<-done
				if calls, successes := sender.counts(); calls != 1 || successes != 1 {
					t.Fatalf("fixture failed to complete blocked provider: calls=%d successes=%d want 1/1", calls, successes)
				}
				if err := config.Set(config.NotificationEnabledKey, true); err != nil {
					t.Fatal(err)
				}
				concurrentReminderChecks(check)
				check()
				if calls, successes := sender.counts(); calls != 2 || successes != 2 {
					t.Fatalf("disabled-during-delivery consumed state: calls=%d successes=%d want 2/2", calls, successes)
				}
			})
		})
	}
}

func TestAlertCooldownStartsAfterDelivery(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		sender := alertDeliveryFixture(t, "alert-cooldown-after-delivery")
		entered, release, done := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var once sync.Once
		defer once.Do(func() { close(release) })
		var attempts atomic.Int32
		sender.beforeSend = func(event models.EventMessage) {
			if attempts.Add(1) == 1 {
				for _, metric := range []string{"cpu", "memory", "disk"} {
					if !strings.Contains(event.Message.(string), metric+" 95.0%") {
						t.Errorf("missing %s in combined alert: %q", metric, event.Message)
					}
				}
				close(entered)
				<-release
			}
		}
		go func() { defer close(done); CheckAlert() }()
		<-entered
		time.Sleep(31 * time.Minute) // A slow provider must not age out its in-flight claim.
		concurrentReminderChecks(CheckAlert)
		if got := attempts.Load(); got != 1 {
			t.Errorf("in-flight claim aged out: attempts=%d want 1", got)
		}
		once.Do(func() { close(release) })
		<-done
		time.Sleep(29 * time.Minute)
		CheckAlert()
		if calls, successes := sender.counts(); calls != 1 || successes != 1 {
			t.Fatalf("cooldown began before success: calls=%d successes=%d want 1/1", calls, successes)
		}
		time.Sleep(2 * time.Minute)
		CheckAlert()
		if calls, successes := sender.counts(); calls != 2 || successes != 2 {
			t.Fatalf("cooldown never rearmed: calls=%d successes=%d want 2/2", calls, successes)
		}
	})
}
