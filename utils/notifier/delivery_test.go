package notifier

import (
	"errors"
	"fmt"
	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/database/models"
	messageevent "github.com/lyhbdw/komari-lite/database/models/messageEvent"
	"github.com/lyhbdw/komari-lite/internal/config"
	v2 "github.com/lyhbdw/komari-lite/protocol/v2"
	"github.com/lyhbdw/komari-lite/utils/messageSender"
	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
	runtimeagent "github.com/lyhbdw/komari-lite/web/agent"
	"github.com/lyhbdw/komari-lite/web/connection"
	"gorm.io/gorm"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

type auditSender struct {
	mu               sync.Mutex
	fail             bool
	calls, successes int
	beforeSend       func(models.EventMessage)
	events           []any
}

func (*auditSender) GetName() string                         { return "audit-memory-notifier" }
func (*auditSender) GetConfiguration() factory.Configuration { return &struct{}{} }
func (*auditSender) Init() error                             { return nil }
func (*auditSender) Destroy() error                          { return nil }
func (s *auditSender) SendTextMessage(string, string) error  { panic("unexpected text sender") }
func (s *auditSender) SendEvent(e models.EventMessage) error {
	if s.beforeSend != nil {
		s.beforeSend(e)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls++
	if s.fail {
		return errors.New("deterministic notification failure")
	}
	s.successes++
	s.events = append(s.events, e.Event)
	return nil
}
func (s *auditSender) counts() (int, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls, s.successes
}
func (s *auditSender) setFail(f bool) { s.mu.Lock(); defer s.mu.Unlock(); s.fail = f }
func auditFixture(t *testing.T, id string) (*gorm.DB, *auditSender) {
	t.Helper()
	db := dbcore.OpenTestDB(t)
	sqlDB, _ := db.DB()
	sqlDB.SetMaxOpenConns(1)
	dbcore.SwapInstance(t, db)
	if err := db.AutoMigrate(&models.Client{}, &models.OfflineNotification{}, &models.Log{}); err != nil {
		t.Fatal(err)
	}
	if err := config.SetDb(db); err != nil {
		t.Fatal(err)
	}
	for k, v := range map[string]any{config.NotificationEnabledKey: true, config.TrafficLimitPercentageKey: 80.0, config.NotificationTemplateKey: "{{message}}"} {
		if err := config.Set(k, v); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&models.Client{UUID: id, Name: id, TrafficLimit: 100, TrafficLimitType: "up"}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.OfflineNotification{Client: id, Enable: true, GracePeriod: 1}).Error; err != nil {
		t.Fatal(err)
	}
	clients.InvalidateClientsCache()
	trafficCache.Flush()
	clientStates.Delete(id)
	t.Cleanup(func() {
		clients.InvalidateClientsCache()
		trafficCache.Flush()
		clientStates.Delete(id)
		runtimeagent.DeleteLatestReport(id)
		_ = messageSender.Shutdown()
	})
	sender := installAuditSender(t)
	return db, sender
}

func installAuditSender(t *testing.T) *auditSender {
	t.Helper()
	sender := &auditSender{}
	factory.RegisterMessageSender(func() factory.IMessageSender { return sender })
	if err := messageSender.LoadProvider(sender.GetName(), "{}"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = messageSender.Shutdown() })
	return sender
}
func auditTraffic(id string, used int64) {
	runtimeagent.RecordReport(v2.Report{UUID: id, Network: v2.NetworkReport{TotalUp: used}})
	CheckTraffic()
}
func TestRenewalReconnectsSingleflightSameExpiry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "renewal-reconnect-singleflight"
		db, sender := auditFixture(t, id)
		expired := time.Now().Add(-time.Hour)
		if err := db.Model(&models.Client{}).Where("uuid = ?", id).Updates(map[string]any{"auto_renewal": true, "billing_cycle": 30, "expired_at": expired}).Error; err != nil {
			t.Fatal(err)
		}
		clients.InvalidateClientsCache()
		runtimeagent.SetConnectedClients(id, &connection.SafeConn{ID: 42})
		t.Cleanup(func() { runtimeagent.DeleteConnectedClients(id) })
		entered, release := make(chan struct{}), make(chan struct{})
		var writes atomic.Int32
		const callback = "notifier:test-renewal-overlap"
		if err := db.Callback().Update().Before("gorm:begin_transaction").Register(callback, func(tx *gorm.DB) {
			if tx.Statement.Table != "clients" {
				return
			}
			values, ok := tx.Statement.Dest.(map[string]interface{})
			if !ok || values["expired_at"] == nil {
				return
			}
			if writes.Add(1) == 1 {
				close(entered)
				<-release
			}
		}); err != nil {
			t.Fatal(err)
		}
		defer db.Callback().Update().Remove(callback)
		OnlineNotification(id, 42)
		<-entered // First real renewal UPDATE paused before acquiring a SQL transaction.
		runtimeagent.SetConnectedClients(id, &connection.SafeConn{ID: 43})
		OnlineNotification(id, 43)
		synctest.Wait()
		close(release)
		synctest.Wait()
		var audits int64
		if err := db.Model(&models.Log{}).Where("msg_type = ? AND message LIKE ?", "renewal", "Auto-renewed client:%").Count(&audits).Error; err != nil {
			t.Fatal(err)
		}
		if calls, successes := sender.counts(); writes.Load() != 1 || calls != 1 || successes != 1 || audits != 1 {
			t.Fatalf("same expiry renewed twice after reconnect: writes=%d Renew calls=%d successes=%d audits=%d; want one each", writes.Load(), calls, successes, audits)
		}
	})
}

func TestRenewalWorkerRereadsClientBeforeExecution(t *testing.T) {
	for _, change := range []string{"expiry", "disabled"} {
		t.Run(change, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				id := "renewal-latest-" + change
				db, sender := auditFixture(t, id)
				expired, future := time.Now().Add(-time.Hour), time.Now().AddDate(0, 2, 0)
				if err := db.Model(&models.Client{}).Where("uuid = ?", id).Updates(map[string]any{"auto_renewal": true, "billing_cycle": 30, "expired_at": expired}).Error; err != nil {
					t.Fatal(err)
				}
				clients.InvalidateClientsCache()
				runtimeagent.SetConnectedClients(id, &connection.SafeConn{ID: 42})
				t.Cleanup(func() { runtimeagent.DeleteConnectedClients(id) })
				var changed atomic.Bool
				const callback = "notifier:test-renewal-latest"
				if err := db.Callback().Query().After("gorm:query").Register(callback, func(tx *gorm.DB) {
					if tx.Statement.Table != "clients" || !changed.CompareAndSwap(false, true) {
						return
					}
					// Caller has read the old snapshot; persist the newer truth before it starts the worker.
					updates := map[string]interface{}{"uuid": id, "expired_at": future}
					if change == "disabled" {
						updates = map[string]interface{}{"uuid": id, "auto_renewal": false}
					}
					if err := clients.SaveClient(updates); err != nil {
						t.Error(err)
					}
				}); err != nil {
					t.Fatal(err)
				}
				defer db.Callback().Query().Remove(callback)
				OnlineNotification(id, 42)
				synctest.Wait()
				if !changed.Load() {
					t.Fatal("fixture did not replace the caller snapshot")
				}
				if calls, _ := sender.counts(); calls != 0 {
					t.Fatalf("renewal worker used stale %s snapshot: Renew calls=%d want=0", change, calls)
				}
			})
		})
	}
}

func TestRenewalClaimReusableAfterWorkerExit(t *testing.T) {
	for _, outcome := range []string{"provider_failure", "save_failure", "offline_return", "not_due", "read_failure", "provider_panic"} {
		t.Run(outcome, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				id := "renewal-release-" + outcome
				db, sender := auditFixture(t, id)
				expired := time.Now().Add(-time.Hour)
				initialExpiry := expired
				if outcome == "not_due" {
					initialExpiry = time.Now().AddDate(0, 2, 0)
				}
				if err := db.Model(&models.Client{}).Where("uuid = ?", id).Updates(map[string]any{"auto_renewal": true, "billing_cycle": 30, "expired_at": initialExpiry}).Error; err != nil {
					t.Fatal(err)
				}
				clients.InvalidateClientsCache()
				if outcome != "offline_return" {
					runtimeagent.SetConnectedClients(id, &connection.SafeConn{ID: 42})
				}
				t.Cleanup(func() { runtimeagent.DeleteConnectedClients(id) })
				var fired atomic.Bool
				const callback = "notifier:test-renewal-release"
				switch outcome {
				case "provider_failure":
					sender.setFail(true)
				case "save_failure":
					if err := db.Callback().Update().Before("gorm:begin_transaction").Register(callback, func(tx *gorm.DB) {
						if tx.Statement.Table == "clients" && fired.CompareAndSwap(false, true) {
							tx.AddError(errors.New("deterministic renewal save failure"))
						}
					}); err != nil {
						t.Fatal(err)
					}
					defer db.Callback().Update().Remove(callback)
				case "read_failure":
					if err := db.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
						if _, workerRead := tx.Statement.Dest.(*models.Client); workerRead && fired.CompareAndSwap(false, true) {
							tx.AddError(errors.New("deterministic renewal refresh failure"))
						}
					}); err != nil {
						t.Fatal(err)
					}
					defer db.Callback().Query().Remove(callback)
				case "provider_panic":
					sender.beforeSend = func(event models.EventMessage) {
						if event.Event == messageevent.Renew && fired.CompareAndSwap(false, true) {
							panic("deterministic renewal provider panic")
						}
					}
				}
				OnlineNotification(id, 42)
				synctest.Wait()
				// synctest.Wait reports durable quiescence, including a worker
				// blocked on retry backoff; advance the bubble clock so the full
				// retry batch can finish before inspecting the sender.
				if outcome == "provider_failure" {
					time.Sleep(750 * time.Millisecond)
					synctest.Wait()
				}
				firstCalls := 0
				if outcome == "provider_failure" {
					firstCalls = 3
				}
				if calls, _ := sender.counts(); calls != firstCalls {
					t.Fatalf("first %s exit: calls=%d want=%d", outcome, calls, firstCalls)
				}
				if (outcome == "save_failure" || outcome == "read_failure" || outcome == "provider_panic") && !fired.Load() {
					t.Fatal("fixture did not exercise the injected failure")
				}
				sender.setFail(false)
				// Rearm a due row after the first worker has returned. A new session must reuse its claim.
				if err := clients.SaveClient(map[string]interface{}{"uuid": id, "expired_at": expired}); err != nil {
					t.Fatal(err)
				}
				runtimeagent.SetConnectedClients(id, &connection.SafeConn{ID: 43})
				OnlineNotification(id, 43)
				synctest.Wait()
				if calls, successes := sender.counts(); calls != firstCalls+1 || successes != 1 {
					t.Fatalf("renewal claim not reusable after %s: calls=%d successes=%d want=%d/1", outcome, calls, successes, firstCalls+1)
				}
			})
		})
	}
}

func TestAuditTrafficFailedSendDoesNotConsumeStep(t *testing.T) {
	_, s := auditFixture(t, "audit-traffic-fail")
	s.setFail(true)
	auditTraffic("audit-traffic-fail", 80)
	if calls, _ := s.counts(); calls != 3 {
		t.Fatalf("fixture expected 3 provider retries, got %d", calls)
	}
	s.setFail(false)
	auditTraffic("audit-traffic-fail", 80)
	calls, success := s.counts()
	if success != 1 {
		t.Fatalf("after provider recovered: calls=%d successful=%d; same step never retried", calls, success)
	}
}

func TestAuditTrafficResetRearmsSameStep(t *testing.T) {
	_, s := auditFixture(t, "audit-traffic-reset")
	auditTraffic("audit-traffic-reset", 80)
	auditTraffic("audit-traffic-reset", 10)
	auditTraffic("audit-traffic-reset", 80)
	calls, success := s.counts()
	if calls != 2 || success != 2 {
		t.Fatalf("80 -> 10 -> 80: sends=%d successful=%d; want 2 successful threshold notifications", calls, success)
	}
}

func TestTrafficDisabledDoesNotConsumeStep(t *testing.T) {
	_, s := auditFixture(t, "disabled-traffic")
	if err := config.Set(config.NotificationEnabledKey, false); err != nil {
		t.Fatal(err)
	}
	auditTraffic("disabled-traffic", 80)
	if calls, _ := s.counts(); calls != 0 {
		t.Fatalf("disabled sent %d", calls)
	}
	if err := config.Set(config.NotificationEnabledKey, true); err != nil {
		t.Fatal(err)
	}
	auditTraffic("disabled-traffic", 80)
	if calls, success := s.counts(); calls != 1 || success != 1 {
		t.Fatalf("after re-enable calls=%d successful=%d", calls, success)
	}
}

func TestAuditOfflineFailedSendDoesNotMarkDelivered(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "audit-offline-fail"
		db, s := auditFixture(t, id)
		s.setFail(true)
		updateOnlineState(id, 42)
		OfflineNotification(id, 42)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		var n models.OfflineNotification
		db.Where("client = ?", id).First(&n)
		calls, success := s.counts()
		if n.NotifiedOffline || n.LastNotified != nil {
			t.Fatalf("all offline sends failed: calls=%d success=%d notified_offline=%v last_notified_set=%v", calls, success, n.NotifiedOffline, n.LastNotified != nil)
		}
		time.Sleep(2 * time.Minute)
		synctest.Wait()
	})
}

func TestAuditRecoveryFailedSendKeepsRecoveryPending(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "audit-recovery-fail"
		db, s := auditFixture(t, id)
		s.setFail(true)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		OnlineNotification(id, 42)
		synctest.Wait()
		// Wait also returns while the worker is sleeping between attempts.
		// Finish all three failed attempts before recovering the provider.
		time.Sleep(750 * time.Millisecond)
		synctest.Wait()
		if calls, success := s.counts(); calls != 3 || success != 0 {
			t.Fatalf("failed recovery batch: calls=%d success=%d want=3/0", calls, success)
		}
		s.setFail(false)
		OnlineNotification(id, 42)
		synctest.Wait()
		var n models.OfflineNotification
		db.Where("client = ?", id).First(&n)
		calls, success := s.counts()
		if success != 1 {
			t.Fatalf("recovery delivery failed then recovered: calls=%d success=%d notified_offline=%v; pending recovery was consumed before delivery", calls, success, n.NotifiedOffline)
		}
		time.Sleep(2 * time.Minute)
		synctest.Wait()
	})
}

func TestOfflineFailedSendCanRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "offline-retry"
		db, s := auditFixture(t, id)
		s.setFail(true)
		updateOnlineState(id, 42)
		OfflineNotification(id, 42)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		s.setFail(false)
		OfflineNotification(id, 42)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		var n models.OfflineNotification
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		if calls, success := s.counts(); success != 1 || !n.NotifiedOffline || n.LastNotified == nil {
			t.Fatalf("retry calls=%d success=%d state=%+v", calls, success, n)
		}
		time.Sleep(2 * time.Minute)
		synctest.Wait()
	})
}

func TestOfflineFailureRetriesWithBackoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "offline-backoff"
		db, s := auditFixture(t, id)
		s.setFail(true)
		updateOnlineState(id, 42)
		OfflineNotification(id, 42)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		s.setFail(false)
		time.Sleep(2 * time.Minute)
		synctest.Wait()
		var n models.OfflineNotification
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		if calls, success := s.counts(); success != 1 || !n.NotifiedOffline {
			t.Fatalf("automatic retry calls=%d success=%d notified=%v", calls, success, n.NotifiedOffline)
		}
	})
}

func TestRecoveryDuplicatesRespectBackoffAndBatchLimit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "recovery-duplicate-backoff"
		db, sender := auditFixture(t, id)
		sender.setFail(true)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		client, err := clients.GetClientByUUID(id)
		if err != nil {
			t.Fatal(err)
		}
		entered, release := make(chan struct{}), make(chan struct{})
		hooks := 0
		sender.beforeSend = func(models.EventMessage) {
			hooks++
			// Duplicate each of the three permitted batches while its provider is in flight.
			if hooks == 1 || hooks == 4 || hooks == 7 {
				scheduleRecoveryNotification(client, 42, 0)
			}
			if hooks == 1 {
				close(entered)
				<-release
			}
		}
		OnlineNotification(id, 42)
		<-entered
		for i := 0; i < 16; i++ {
			scheduleRecoveryNotification(client, 42, 0)
		}
		close(release)
		synctest.Wait()
		// Scheduler backoff starts only after the 250ms + 500ms provider batch.
		time.Sleep(750 * time.Millisecond)
		synctest.Wait()
		assertCalls := func(want int) {
			t.Helper()
			if calls, success := sender.counts(); calls != want || success != 0 {
				t.Fatalf("same-session duplicate bypassed backoff/batch limit: calls=%d success=%d want=%d", calls, success, want)
			}
		}
		assertCalls(3)
		time.Sleep(29 * time.Second)
		synctest.Wait()
		assertCalls(3)
		time.Sleep(time.Second)
		synctest.Wait()
		assertCalls(4) // The second batch starts exactly 30s after batch one finishes.
		time.Sleep(750 * time.Millisecond)
		synctest.Wait()
		assertCalls(6)
		time.Sleep(59 * time.Second)
		synctest.Wait()
		assertCalls(6)
		time.Sleep(time.Second)
		synctest.Wait()
		assertCalls(7) // The third batch starts exactly 60s after batch two finishes.
		time.Sleep(750 * time.Millisecond)
		synctest.Wait()
		assertCalls(9)
		time.Sleep(3 * time.Minute)
		synctest.Wait()
		assertCalls(9)
	})
}

func TestRecoveryCoalescedSessionRetainsBackoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "recovery-coalesced-backoff"
		db, sender := auditFixture(t, id)
		sender.setFail(true)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		client, err := clients.GetClientByUUID(id)
		if err != nil {
			t.Fatal(err)
		}
		updateOnlineState(id, 42)
		state := getOrInitState(id)
		state.deliveryMu.Lock()
		scheduleRecoveryNotification(client, 42, 0)
		updateOnlineState(id, 43)
		scheduleRecoveryNotification(client, 43, 0)
		state.deliveryMu.Unlock()
		synctest.Wait()
		time.Sleep(750 * time.Millisecond)
		synctest.Wait()
		if calls, _ := sender.counts(); calls != 3 {
			t.Fatalf("already-coalesced session replay bypassed backoff: calls=%d want=3", calls)
		}
		time.Sleep(3 * time.Minute)
		synctest.Wait()
		if calls, _ := sender.counts(); calls != 9 {
			t.Fatalf("coalesced session calls=%d want=9", calls)
		}
	})
}

func TestRecoveryFailureRetriesWithBackoff(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "recovery-backoff"
		db, s := auditFixture(t, id)
		s.setFail(true)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		OnlineNotification(id, 42)
		synctest.Wait()
		// Exhaust sender backoff before checking the failed batch's state.
		time.Sleep(750 * time.Millisecond)
		synctest.Wait()
		if calls, success := s.counts(); calls != 3 || success != 0 {
			t.Fatalf("failed recovery batch before scheduler retry: calls=%d success=%d want=3/0", calls, success)
		}
		var n models.OfflineNotification
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		if !n.NotifiedOffline {
			t.Fatal("failed recovery consumed persistent state")
		}
		s.setFail(false)
		time.Sleep(2 * time.Minute)
		synctest.Wait()
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		if calls, success := s.counts(); success != 1 || n.NotifiedOffline {
			t.Fatalf("automatic recovery retry calls=%d success=%d notified=%v", calls, success, n.NotifiedOffline)
		}
	})
}

func TestNewSessionOfflineIsNotBlockedByOldGrace(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "new-session-grace"
		_, s := auditFixture(t, id)
		updateOnlineState(id, 42)
		OfflineNotification(id, 42)
		time.Sleep(100 * time.Millisecond)
		OnlineNotification(id, 43)
		synctest.Wait()
		OfflineNotification(id, 43)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		if calls, success := s.counts(); calls != 1 || success != 1 {
			t.Fatalf("new session offline blocked by old claim: calls=%d success=%d", calls, success)
		}
	})
}

func TestReconnectDuringOfflineSendIsNonBlockingAndOrdered(t *testing.T) {
	// This deadline is outside the synctest bubble: a worker legitimately
	// waiting on deliveryMu is not a durably blocked goroutine for Wait.
	deadline := time.After(5 * time.Second)
	synctest.Test(t, func(t *testing.T) {
		id := "reconnect-inflight"
		db, s := auditFixture(t, id)
		entered, release, onlineDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var once sync.Once
		s.beforeSend = func(e models.EventMessage) {
			if e.Event == messageevent.Offline {
				once.Do(func() { close(entered) })
				<-release
			}
		}
		updateOnlineState(id, 42)
		OfflineNotification(id, 42)
		time.Sleep(2 * time.Second)
		<-entered
		go func() { OnlineNotification(id, 43); close(onlineDone) }()
		blocked := false
		select {
		case <-onlineDone:
		case <-deadline:
			blocked = true
		}
		close(release)
		synctest.Wait()
		<-onlineDone
		time.Sleep(2 * time.Minute)
		synctest.Wait()
		if blocked {
			t.Fatal("reconnect state blocked on provider I/O")
		}
		var n models.OfflineNotification
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		if len(s.events) != 2 || s.events[0] != messageevent.Offline || s.events[1] != messageevent.Online || n.NotifiedOffline {
			t.Fatalf("events=%v notified=%v", s.events, n.NotifiedOffline)
		}
	})
}

func TestRecoverySuccessDoesNotClearNewConnectionState(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "recovery-new-connection"
		db, s := auditFixture(t, id)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		updateOnlineState(id, 1)
		entered, release := make(chan struct{}), make(chan struct{})
		s.beforeSend = func(e models.EventMessage) {
			if e.Event == messageevent.Online {
				close(entered)
				<-release
			}
		}
		OnlineNotification(id, 42)
		<-entered
		updateOnlineState(id, 43)
		close(release)
		synctest.Wait()
		var n models.OfflineNotification
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		if !n.NotifiedOffline {
			t.Fatal("stale recovery cleared the notification state for a newer connection")
		}
	})
}

func TestRecoveryReplaysLatestConnectionAfterInflightSend(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "recovery-latest-connection"
		db, s := auditFixture(t, id)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		entered, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		s.beforeSend = func(e models.EventMessage) {
			if e.Event == messageevent.Online {
				once.Do(func() { close(entered); <-release })
			}
		}
		OnlineNotification(id, 42)
		<-entered
		OnlineNotification(id, 43)
		close(release)
		synctest.Wait()
		var n models.OfflineNotification
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		if calls, success := s.counts(); calls != 2 || success != 2 || n.NotifiedOffline {
			t.Fatalf("latest connection recovery was lost: calls=%d success=%d pending=%v", calls, success, n.NotifiedOffline)
		}
	})
}

func TestRecoveryCompensationFailurePreservesLatestSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "recovery-compensation-failure"
		db, sender := auditFixture(t, id)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		client, err := clients.GetClientByUUID(id)
		if err != nil {
			t.Fatal(err)
		}
		updateOnlineState(id, 42)
		updates, compensationFailed := 0, false
		const callback = "notifier:test-failed-compensation"
		if err := db.Callback().Update().Before("gorm:update").Register(callback, func(tx *gorm.DB) {
			if tx.Statement.Table != "offline_notifications" {
				return
			}
			values, ok := tx.Statement.Dest.(map[string]interface{})
			if !ok {
				return
			}
			value, ok := values["notified_offline"].(bool)
			if !ok {
				return
			}
			updates++
			if updates == 1 && !value {
				// A replacement arrives while the real recovery UPDATE is in flight.
				updateOnlineState(id, 43)
				scheduleRecoveryNotification(client, 43, 0)
			} else if updates == 2 && value {
				compensationFailed = true
				tx.AddError(errors.New("deterministic compensation failure"))
			}
		}); err != nil {
			t.Fatal(err)
		}
		defer db.Callback().Update().Remove(callback)
		scheduleRecoveryNotification(client, 42, 0)
		synctest.Wait()
		var conf models.OfflineNotification
		if err := db.Where("client = ?", id).First(&conf).Error; err != nil {
			t.Fatal(err)
		}
		if !compensationFailed {
			t.Fatal("fixture did not fail the compensation UPDATE")
		}
		if calls, success := sender.counts(); calls != 2 || success != 2 || conf.NotifiedOffline {
			t.Fatalf("compensation failure lost latest session recovery: calls=%d success=%d notified=%v", calls, success, conf.NotifiedOffline)
		}
	})
}

func TestRecoverySQLDoesNotBlockConnectionState(t *testing.T) {
	for _, phase := range []string{"query", "commit"} {
		t.Run(phase, func(t *testing.T) {
			deadline := time.After(5 * time.Second)
			synctest.Test(t, func(t *testing.T) {
				id := "recovery-sql-" + phase
				db, _ := auditFixture(t, id)
				if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
					t.Fatal(err)
				}
				updateOnlineState(id, 42)
				entered, release, updated := make(chan struct{}), make(chan struct{}), make(chan struct{})
				var once sync.Once
				block := func(tx *gorm.DB) {
					if tx.Statement.Table == "offline_notifications" {
						once.Do(func() { close(entered); <-release })
					}
				}
				const callback = "notifier:test-recovery-sql-state"
				if phase == "query" {
					if err := db.Callback().Query().Before("gorm:query").Register(callback, block); err != nil {
						t.Fatal(err)
					}
					defer db.Callback().Query().Remove(callback)
				} else {
					if err := db.Callback().Update().Before("gorm:update").Register(callback, block); err != nil {
						t.Fatal(err)
					}
					defer db.Callback().Update().Remove(callback)
				}
				client, err := clients.GetClientByUUID(id)
				if err != nil {
					t.Fatal(err)
				}
				scheduleRecoveryNotification(client, 42, 0)
				<-entered
				go func() { updateOnlineState(id, 43); close(updated) }()
				blocked := false
				select {
				case <-updated:
				case <-deadline:
					blocked = true
				}
				close(release)
				<-updated
				synctest.Wait()
				if blocked {
					t.Fatal("recovery SQL held the connection-state lock")
				}
				var n models.OfflineNotification
				if err := db.Where("client = ?", id).First(&n).Error; err != nil {
					t.Fatal(err)
				}
				if !n.NotifiedOffline {
					t.Fatal("SQL completion consumed the newer session recovery state")
				}
			})
		})
	}
}

func TestOfflineCommitDoesNotBlockConnectionState(t *testing.T) {
	deadline := time.After(5 * time.Second)
	synctest.Test(t, func(t *testing.T) {
		id := "offline-sql-state"
		db, _ := auditFixture(t, id)
		entered, release, updated := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var once sync.Once
		const callback = "notifier:test-offline-sql-state"
		if err := db.Callback().Update().Before("gorm:update").Register(callback, func(tx *gorm.DB) {
			if tx.Statement.Table == "offline_notifications" {
				once.Do(func() { close(entered); <-release })
			}
		}); err != nil {
			t.Fatal(err)
		}
		defer db.Callback().Update().Remove(callback)
		updateOnlineState(id, 42)
		OfflineNotification(id, 42)
		time.Sleep(2 * time.Second)
		<-entered
		go func() { updateOnlineState(id, 43); close(updated) }()
		blocked := false
		select {
		case <-updated:
		case <-deadline:
			blocked = true
		}
		close(release)
		<-updated
		synctest.Wait()
		if blocked {
			t.Fatal("offline SQL held the connection-state lock")
		}
		state := getOrInitState(id)
		state.mu.Lock()
		defer state.mu.Unlock()
		if state.connectionID != 43 || !state.isConnExist || !state.pendingOfflineSince.IsZero() {
			t.Fatal("offline SQL completion corrupted the new connection")
		}
	})
}

func TestTrafficConcurrentChecksDeduplicate(t *testing.T) {
	_, s := auditFixture(t, "traffic-concurrent")
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	s.beforeSend = func(models.EventMessage) { once.Do(func() { close(entered) }); <-release }
	runtimeagent.RecordReport(v2.Report{UUID: "traffic-concurrent", Network: v2.NetworkReport{TotalUp: 80}})
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); CheckTraffic() }()
	<-entered
	go func() { defer wg.Done(); CheckTraffic() }()
	for i := 0; i < 100; i++ {
		runtime.Gosched()
	}
	close(release)
	wg.Wait()
	if calls, success := s.counts(); calls != 1 || success != 1 {
		t.Fatalf("concurrent checks calls=%d success=%d", calls, success)
	}
}

func TestAuditControlTrafficSamePeriodDeduplicates(t *testing.T) {
	_, s := auditFixture(t, "audit-traffic-control")
	auditTraffic("audit-traffic-control", 80)
	auditTraffic("audit-traffic-control", 80)
	if n, ok := s.counts(); n != 1 || ok != 1 {
		t.Fatalf("calls=%d success=%d", n, ok)
	}
}
func TestAuditControlOldSessionIsIgnored(t *testing.T) {
	_, s := auditFixture(t, "audit-old-session")
	updateOnlineState("audit-old-session", 43)
	OfflineNotification("audit-old-session", 42)
	state := getOrInitState("audit-old-session")
	state.mu.Lock()
	defer state.mu.Unlock()
	if !state.pendingOfflineSince.IsZero() {
		t.Fatal("old session scheduled offline")
	}
	if n, _ := s.counts(); n != 0 {
		t.Fatal(n)
	}
}
func TestTrafficResetTypesAndZero(t *testing.T) {
	for _, kind := range []string{"up", "down", "sum", "min", "max", "unknown"} {
		for _, low := range []int64{0, 10} {
			t.Run(fmt.Sprintf("%s/reset-%d", kind, low), func(t *testing.T) {
				id := "reset-types"
				db, s := auditFixture(t, id)
				if err := db.Model(&models.Client{}).Where("uuid = ?", id).Updates(map[string]any{"traffic_limit": 1000, "traffic_limit_type": kind}).Error; err != nil {
					t.Fatal(err)
				}
				clients.InvalidateClientsCache()
				if err := config.Set(config.TrafficLimitPercentageKey, 83.0); err != nil {
					t.Fatal(err)
				}
				for _, pct := range []int64{83, 83, low, 83, 83} {
					used := pct * 10
					if kind == "sum" {
						used /= 2
					}
					runtimeagent.RecordReport(v2.Report{UUID: id, Network: v2.NetworkReport{TotalUp: used, TotalDown: used}})
					CheckTraffic()
				}
				if calls, success := s.counts(); calls != 2 || success != 2 {
					t.Fatalf("calls=%d success=%d", calls, success)
				}
			})
		}
	}
}

func TestUnavailableProviderKeepsTrafficPending(t *testing.T) {
	for _, provider := range []string{"nil", "empty"} {
		t.Run(provider, func(t *testing.T) {
			id := "unavailable-traffic"
			_, s := auditFixture(t, id)
			if err := messageSender.Shutdown(); err != nil {
				t.Fatal(err)
			}
			if provider == "empty" {
				if err := messageSender.LoadProvider("empty", "{}"); err != nil {
					t.Fatal(err)
				}
			}
			auditTraffic(id, 80)
			if step, _ := trafficCache.Get("traffic:" + id); step != nil {
				t.Fatalf("unavailable provider consumed step: %v", step)
			}
			if err := messageSender.LoadProvider(s.GetName(), "{}"); err != nil {
				t.Fatal(err)
			}
			auditTraffic(id, 80)
			auditTraffic(id, 80)
			if calls, success := s.counts(); calls != 1 || success != 1 {
				t.Fatalf("calls=%d success=%d", calls, success)
			}
		})
	}
}

func TestRecoveryConcurrentAndRepeatedCallsDeduplicate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "recovery-concurrent"
		db, s := auditFixture(t, id)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		entered, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		s.beforeSend = func(models.EventMessage) { once.Do(func() { close(entered) }); <-release }
		OnlineNotification(id, 42)
		<-entered
		var wg sync.WaitGroup
		for i := 0; i < 16; i++ {
			wg.Add(1)
			go func() { defer wg.Done(); OnlineNotification(id, 42) }()
		}
		wg.Wait()
		close(release)
		synctest.Wait()
		for i := 0; i < 16; i++ {
			OnlineNotification(id, 42)
		}
		synctest.Wait()
		if calls, success := s.counts(); calls != 1 || success != 1 {
			t.Fatalf("calls=%d success=%d", calls, success)
		}
	})
}

func TestOfflineAndRecoveryRetriesAreBounded(t *testing.T) {
	for _, recovery := range []bool{false, true} {
		t.Run(fmt.Sprintf("recovery-%v", recovery), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				id := "bounded-retries"
				db, s := auditFixture(t, id)
				s.setFail(true)
				if recovery {
					if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
						t.Fatal(err)
					}
					OnlineNotification(id, 42)
				} else {
					updateOnlineState(id, 42)
					OfflineNotification(id, 42)
				}
				time.Sleep(3 * time.Minute)
				synctest.Wait()
				if calls, success := s.counts(); calls != 9 || success != 0 {
					t.Fatalf("bounded calls=%d success=%d", calls, success)
				}
				state := getOrInitState(id)
				state.mu.Lock()
				busy := state.offlineInFlight != nil || state.recoveryInFlight != nil
				pending := !state.pendingOfflineSince.IsZero()
				state.mu.Unlock()
				if busy || pending == recovery {
					t.Fatalf("busy=%v pending=%v recovery=%v", busy, pending, recovery)
				}
				s.setFail(false)
				if recovery {
					OnlineNotification(id, 42)
				} else {
					OfflineNotification(id, 42)
				}
				time.Sleep(2 * time.Second)
				synctest.Wait()
				if calls, success := s.counts(); calls != 10 || success != 1 {
					t.Fatalf("released claim calls=%d success=%d", calls, success)
				}
			})
		})
	}
}

func TestOfflineFailureRetryCancelledByNewSession(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "cancel-offline-retry"
		db, s := auditFixture(t, id)
		s.setFail(true)
		updateOnlineState(id, 42)
		OfflineNotification(id, 42)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		OnlineNotification(id, 43)
		synctest.Wait()
		s.setFail(false)
		time.Sleep(2 * time.Minute)
		synctest.Wait()
		if calls, success := s.counts(); calls != 3 || success != 0 {
			t.Fatalf("old session retry calls=%d success=%d", calls, success)
		}
		var n models.OfflineNotification
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		if n.NotifiedOffline || n.LastNotified != nil {
			t.Fatal("old failed session committed delivery")
		}
		state := getOrInitState(id)
		state.mu.Lock()
		defer state.mu.Unlock()
		if state.connectionID != 43 || !state.isConnExist || !state.pendingOfflineSince.IsZero() {
			t.Fatalf("old retry changed new session: %+v", state)
		}
	})
}

func TestDisabledDuringOfflineGraceKeepsDeliveryPending(t *testing.T) {
	for _, global := range []bool{false, true} {
		t.Run(fmt.Sprintf("global-%v", global), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				id := "disabled-grace"
				db, s := auditFixture(t, id)
				setEnabled := func(enabled bool) {
					var err error
					if global {
						err = config.Set(config.NotificationEnabledKey, enabled)
					} else {
						err = db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("enable", enabled).Error
					}
					if err != nil {
						t.Fatal(err)
					}
				}
				updateOnlineState(id, 42)
				OfflineNotification(id, 42)
				setEnabled(false)
				time.Sleep(2 * time.Second)
				synctest.Wait()
				var n models.OfflineNotification
				if err := db.Where("client = ?", id).First(&n).Error; err != nil {
					t.Fatal(err)
				}
				if calls, _ := s.counts(); calls != 0 || n.NotifiedOffline || n.LastNotified != nil {
					t.Fatalf("disabled calls=%d notified=%v", calls, n.NotifiedOffline)
				}
				setEnabled(true)
				OfflineNotification(id, 42)
				time.Sleep(2 * time.Minute)
				synctest.Wait()
				if calls, success := s.counts(); calls != 1 || success != 1 {
					t.Fatalf("reenabled calls=%d success=%d", calls, success)
				}
			})
		})
	}
}

func TestTrafficFailedSendAfterAboveThresholdResetKeepsNewCyclePending(t *testing.T) {
	id := "above-threshold-reset"
	_, s := auditFixture(t, id)
	auditTraffic(id, 90)
	s.setFail(true)
	auditTraffic(id, 80)
	s.setFail(false)
	auditTraffic(id, 90)
	auditTraffic(id, 90)
	if calls, success := s.counts(); calls != 5 || success != 2 {
		t.Fatalf("90 -> failed 80 -> 90: calls=%d success=%d", calls, success)
	}
}

func TestOldOfflineFailureDoesNotClearNewSessionClaim(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "old-failure-new-offline"
		db, s := auditFixture(t, id)
		s.setFail(true)
		entered, release := make(chan struct{}), make(chan struct{})
		onlineEntered, resumeOnline, onlineDone := make(chan struct{}), make(chan struct{}), make(chan struct{})
		var resumed sync.Once
		defer resumed.Do(func() { close(resumeOnline) })
		var once sync.Once
		s.beforeSend = func(e models.EventMessage) {
			if e.Event == messageevent.Offline {
				once.Do(func() { close(entered) })
				<-release
			}
		}
		updateOnlineState(id, 42)
		OfflineNotification(id, 42)
		time.Sleep(2 * time.Second)
		<-entered
		// Pause the real reconnect after it records session 43, before it starts
		// a recovery worker. A deliveryMu waiter is not durably blocked in
		// synctest and would prevent the old sender's retry clock from advancing.
		var paused atomic.Bool
		const callback = "notifier:test-reconnect-before-recovery"
		if err := db.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
			if tx.Statement.Table == "offline_notifications" && paused.CompareAndSwap(false, true) {
				close(onlineEntered)
				<-resumeOnline
			}
		}); err != nil {
			t.Fatal(err)
		}
		defer db.Callback().Query().Remove(callback)
		go func() { OnlineNotification(id, 43); close(onlineDone) }()
		<-onlineEntered
		OfflineNotification(id, 43)
		close(release)
		synctest.Wait()
		time.Sleep(750 * time.Millisecond)
		synctest.Wait()
		if calls, success := s.counts(); calls != 3 || success != 0 {
			t.Fatalf("old offline failure batch: calls=%d success=%d want=3/0", calls, success)
		}
		s.setFail(false)
		resumed.Do(func() { close(resumeOnline) })
		<-onlineDone
		time.Sleep(2 * time.Minute)
		synctest.Wait()
		if calls, success := s.counts(); calls != 4 || success != 1 {
			t.Fatalf("old failure/new offline calls=%d success=%d", calls, success)
		}
		var n models.OfflineNotification
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		if !n.NotifiedOffline {
			t.Fatal("new session delivery not committed")
		}
		state := getOrInitState(id)
		state.mu.Lock()
		defer state.mu.Unlock()
		if state.connectionID != 43 || state.offlineInFlight != nil || !state.pendingOfflineSince.IsZero() {
			t.Fatal("old completion corrupted new claim")
		}
	})
}

func TestRecoveryFailureDoesNotClearNewOfflinePending(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "recovery-failure-new-offline"
		db, s := auditFixture(t, id)
		s.setFail(true)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		entered, release := make(chan struct{}), make(chan struct{})
		var once sync.Once
		s.beforeSend = func(e models.EventMessage) {
			if e.Event == messageevent.Online {
				once.Do(func() { close(entered) })
				<-release
			}
		}
		OnlineNotification(id, 42)
		<-entered
		OfflineNotification(id, 42)
		close(release)
		synctest.Wait()
		// Finish the failed recovery before allowing the new offline send to succeed.
		time.Sleep(750 * time.Millisecond)
		synctest.Wait()
		if calls, success := s.counts(); calls != 3 || success != 0 {
			t.Fatalf("failed recovery batch: calls=%d success=%d want=3/0", calls, success)
		}
		state := getOrInitState(id)
		state.mu.Lock()
		pending := !state.pendingOfflineSince.IsZero()
		state.mu.Unlock()
		if !pending {
			t.Fatal("failed recovery erased newer offline state")
		}
		s.setFail(false)
		time.Sleep(2 * time.Second)
		synctest.Wait()
		OnlineNotification(id, 43)
		synctest.Wait()
		OnlineNotification(id, 43)
		synctest.Wait()
		if calls, success := s.counts(); calls != 5 || success != 2 {
			t.Fatalf("calls=%d success=%d", calls, success)
		}
	})
}

func TestDisabledRecoveryKeepsPersistentState(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		id := "disabled-recovery"
		db, s := auditFixture(t, id)
		if err := db.Model(&models.OfflineNotification{}).Where("client = ?", id).Update("notified_offline", true).Error; err != nil {
			t.Fatal(err)
		}
		if err := config.Set(config.NotificationEnabledKey, false); err != nil {
			t.Fatal(err)
		}
		OnlineNotification(id, 42)
		synctest.Wait()
		var n models.OfflineNotification
		if err := db.Where("client = ?", id).First(&n).Error; err != nil {
			t.Fatal(err)
		}
		if calls, _ := s.counts(); calls != 0 || !n.NotifiedOffline {
			t.Fatalf("disabled recovery calls=%d notified=%v", calls, n.NotifiedOffline)
		}
		if err := config.Set(config.NotificationEnabledKey, true); err != nil {
			t.Fatal(err)
		}
		OnlineNotification(id, 42)
		synctest.Wait()
		OnlineNotification(id, 42)
		synctest.Wait()
		if calls, success := s.counts(); calls != 1 || success != 1 {
			t.Fatalf("calls=%d success=%d", calls, success)
		}
	})
}

func TestSendNotificationDisabledInsideAPIReturnsUndelivered(t *testing.T) {
	id := "disabled-inside-api"
	db, s := auditFixture(t, id)
	fired := false
	const callback = "notifier:test-disable-inside-send"
	if err := db.Callback().Query().Before("gorm:query").Register(callback, func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*[]config.ConfigItem); ok && !fired {
			fired = true
			if err := db.Model(&config.ConfigItem{}).Where("key = ?", config.NotificationEnabledKey).Update("value", "false").Error; err != nil {
				t.Error(err)
			}
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Callback().Query().Remove(callback) })
	delivered, err := sendNotification(models.EventMessage{Event: messageevent.Traffic, Clients: []models.Client{{UUID: id}}})
	if err != nil || delivered || !fired {
		t.Fatalf("API disabled result delivered=%v err=%v hook=%v", delivered, err, fired)
	}
	if calls, _ := s.counts(); calls != 0 {
		t.Fatalf("disabled API called provider %d times", calls)
	}
	if err := config.Set(config.NotificationEnabledKey, true); err != nil {
		t.Fatal(err)
	}
	delivered, err = sendNotification(models.EventMessage{Event: messageevent.Traffic, Clients: []models.Client{{UUID: id}}})
	if err != nil || !delivered {
		t.Fatalf("reenabled result delivered=%v err=%v", delivered, err)
	}
}
