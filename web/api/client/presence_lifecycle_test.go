package client

import (
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/lyhbdw/komari-lite/cmd/flags"
	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/database/models"
	messageevent "github.com/lyhbdw/komari-lite/database/models/messageEvent"
	"github.com/lyhbdw/komari-lite/internal/config"
	"github.com/lyhbdw/komari-lite/utils/messageSender"
	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
	runtimeagent "github.com/lyhbdw/komari-lite/web/agent"
	"github.com/lyhbdw/komari-lite/web/connection"
)

type auditClientSender struct {
	mu         sync.Mutex
	offline    int
	name       string
	beforeSend func(models.EventMessage)
}

func (s *auditClientSender) GetName() string                       { return s.name }
func (*auditClientSender) GetConfiguration() factory.Configuration { return &struct{}{} }
func (*auditClientSender) Init() error                             { return nil }
func (*auditClientSender) Destroy() error                          { return nil }
func (*auditClientSender) SendTextMessage(string, string) error    { panic("unexpected text send") }
func (s *auditClientSender) SendEvent(e models.EventMessage) error {
	if s.beforeSend != nil {
		s.beforeSend(e)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.EqualFold(fmt.Sprint(e.Event), "offline") {
		s.offline++
	}
	return nil
}
func (s *auditClientSender) offlineCount() int { s.mu.Lock(); defer s.mu.Unlock(); return s.offline }

var auditClientSequence atomic.Uint64

func auditInitializeDB() {
	oldType, oldFile := flags.DatabaseType, flags.DatabaseFile
	flags.DatabaseType, flags.DatabaseFile = "sqlite", "file:presence_fixture?mode=memory&cache=shared"
	dbcore.GetDBInstance()
	flags.DatabaseType, flags.DatabaseFile = oldType, oldFile
}

func auditClientFixture(t *testing.T) (string, *auditClientSender) {
	t.Helper()
	// Initialize only an explicit in-memory database, then restore both global DB users.
	auditInitializeDB()
	original := dbcore.GetDBInstance()
	db := dbcore.OpenTestDB(t)
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	dbcore.SwapInstance(t, db)
	t.Cleanup(func() {
		if err := config.SetDb(original); err != nil {
			t.Error(err)
		}
	})
	if err := db.AutoMigrate(&models.Client{}, &models.OfflineNotification{}, &models.Log{}); err != nil {
		t.Fatal(err)
	}
	if err := config.SetDb(db); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&config.ConfigItem{Key: config.NotificationEnabledKey, Value: "true"}).Error; err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprintf("%s-%d", t.Name(), auditClientSequence.Add(1))
	if err := db.Create(&models.Client{UUID: id, Name: id}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.OfflineNotification{Client: id, Enable: true, GracePeriod: 1}).Error; err != nil {
		t.Fatal(err)
	}
	clients.InvalidateClientsCache()
	sender := &auditClientSender{name: "audit-memory-" + id}
	factory.RegisterMessageSender(func() factory.IMessageSender { return sender })
	if err := messageSender.LoadProvider(sender.GetName(), "{}"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		postPresenceMu.Lock()
		if e := postPresenceStates[id]; e != nil {
			e.timer.Stop()
			delete(postPresenceStates, id)
			runtimeagent.SetPresence(id, e.connID, false)
		}
		delete(clientPresenceStates, id)
		postPresenceMu.Unlock()
		runtimeagent.DeleteConnectedClients(id)
		clients.InvalidateClientsCache()
		_ = messageSender.Shutdown()
	})
	return id, sender
}

func auditWSOnline(id string, wsID int64) *connection.SafeConn {
	conn := &connection.SafeConn{ID: wsID}
	runtimeagent.SetConnectedClients(id, conn)
	runtimeagent.MarkV2Client(id)
	notifierOnline(id, wsID)
	return conn
}
func auditWSOffline(id string, conn *connection.SafeConn) {
	runtimeagent.DeleteClientConditionally(id, conn)
	notifierOffline(id, conn.ID)
}
func auditIsOnline(id string) bool {
	for _, online := range runtimeagent.GetAllOnlineUUIDs() {
		if online == id {
			return true
		}
	}
	return false
}

func TestBlockedRenewalDoesNotBlockOtherPresenceLifecycles(t *testing.T) {
	auditInitializeDB()
	for _, transport := range []string{"post", "ws"} {
		t.Run(transport, func(t *testing.T) {
			deadline := time.After(2 * time.Second) // Outside virtual time and mutex waiters.
			synctest.Test(t, func(t *testing.T) {
				id, sender := auditClientFixture(t)
				db := dbcore.GetDBInstance()
				expired := time.Now().Add(-time.Hour)
				if err := db.Model(&models.Client{}).Where("uuid = ?", id).Updates(map[string]any{"auto_renewal": true, "billing_cycle": 30, "expired_at": expired}).Error; err != nil {
					t.Fatal(err)
				}
				other := id + "-other"
				if err := db.Create(&models.Client{UUID: other, Token: other, Name: other}).Error; err != nil {
					t.Fatal(err)
				}
				clients.InvalidateClientsCache()
				t.Cleanup(func() {
					postPresenceMu.Lock()
					if post := postPresenceStates[other]; post != nil {
						post.timer.Stop()
						runtimeagent.SetPresence(other, post.connID, false)
						delete(postPresenceStates, other)
					}
					delete(clientPresenceStates, other)
					postPresenceMu.Unlock()
					runtimeagent.DeleteConnectedClients(other)
				})
				entered, release := make(chan struct{}), make(chan struct{})
				var once sync.Once
				sender.beforeSend = func(event models.EventMessage) {
					if event.Event == messageevent.Renew {
						once.Do(func() { close(entered) })
						<-release
					}
				}
				initialDone := make(chan struct{})
				go func() {
					if transport == "post" {
						// Renewal requires an online WS, even when POST creates aggregate presence.
						runtimeagent.SetConnectedClients(id, &connection.SafeConn{ID: 7001})
						refreshPostPresence(id)
					} else {
						takeoverMu.Lock()
						auditWSOnline(id, 7001)
						takeoverMu.Unlock()
					}
					close(initialDone)
				}()
				<-entered // Real renewal and DB update reached only the isolated fake provider.
				otherDone := make(chan struct{})
				go func() {
					refreshPostPresence(other)
					takeoverMu.Lock()
					ws := auditWSOnline(other, 7002)
					auditWSOffline(other, ws)
					takeoverMu.Unlock()
					close(otherDone)
				}()
				blocked := false
				select {
				case <-otherDone:
				case <-deadline:
					blocked = true
				}
				close(release)
				<-initialDone
				<-otherDone
				synctest.Wait() // Drain async renewal/recovery before DB/provider cleanup.
				if blocked {
					t.Fatal("blocked renewal provider held global presence/takeover locks and blocked another UUID POST/WS lifecycle")
				}
				if !auditIsOnline(other) || runtimeagent.GetConnectedClient(other) != nil {
					t.Fatal("other UUID POST refresh / WS cleanup did not preserve aggregate presence")
				}
			})
		})
	}
}

// Replays ALERT-02 through the production transport lifecycle, not notifier internals.
func TestAuditMixedTransportMustNotNotifyOffline(t *testing.T) {
	// Keep the shared baseline DB opener outside the virtual-time bubble.
	auditInitializeDB()
	synctest.Test(t, func(t *testing.T) {
		id, sender := auditClientFixture(t)
		refreshPostPresence(id)
		synctest.Wait()
		ws := auditWSOnline(id, 98765)
		synctest.Wait()
		auditWSOffline(id, ws)
		refreshPostPresence(id)
		synctest.Wait()
		time.Sleep(2 * time.Second)
		synctest.Wait()
		if !auditIsOnline(id) {
			t.Fatal("fixture lost live POST presence")
		}
		if sent := sender.offlineCount(); sent != 0 {
			t.Fatalf("POST still online after WS ended, but emitted %d offline alert", sent)
		}
		// The final POST must still expire and notify with the correct aggregate generation.
		time.Sleep(postPresenceTTL)
		synctest.Wait()
		if auditIsOnline(id) {
			t.Fatal("last POST did not expire")
		}
		if sent := sender.offlineCount(); sent != 1 {
			t.Fatalf("final POST expiry emitted %d offline alerts, want exactly one", sent)
		}
		time.Sleep(postPresenceTTL)
		synctest.Wait()
		if sent := sender.offlineCount(); sent != 1 {
			t.Fatalf("duplicate offline alerts after final expiry: %d", sent)
		}
	})
}

func TestAuditPresenceTransportGenerations(t *testing.T) {
	auditInitializeDB()
	for _, scenario := range []string{"refreshed_post_timer", "ws_takeover_after_post_expiry", "post_reconnect_during_grace", "ws_reconnect_during_grace"} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				id, sender := auditClientFixture(t)
				refreshPostPresence(id)
				postPresenceMu.Lock()
				firstID, firstGen := postPresenceStates[id].connID, postPresenceStates[id].generation
				postPresenceMu.Unlock()
				switch scenario {
				case "refreshed_post_timer":
					time.Sleep(10 * time.Second)
					refreshPostPresence(id)
					// Emulate a stopped timer whose callback already started before refresh.
					postPresenceExpired(id, firstID, firstGen)
					time.Sleep(postPresenceTTL - 10*time.Second)
					synctest.Wait()
					if !auditIsOnline(id) {
						t.Fatal("old timer retired refreshed POST")
					}
					if sent := sender.offlineCount(); sent != 0 {
						t.Fatalf("refreshed POST emitted %d offline alerts", sent)
					}
					time.Sleep(10 * time.Second)
					synctest.Wait()
					if auditIsOnline(id) {
						t.Fatal("refreshed POST outlived its TTL")
					}
					if sent := sender.offlineCount(); sent != 0 {
						t.Fatal("offline sent before grace elapsed")
					}
				case "ws_takeover_after_post_expiry":
					oldWS := auditWSOnline(id, 111)
					time.Sleep(postPresenceTTL + 2*time.Second)
					synctest.Wait()
					if !auditIsOnline(id) {
						t.Fatal("POST expiry retired active WS")
					}
					if sent := sender.offlineCount(); sent != 0 {
						t.Fatalf("active WS emitted %d offline alerts", sent)
					}
					newWS := auditWSOnline(id, 222)
					auditWSOffline(id, oldWS)
					time.Sleep(2 * time.Second)
					synctest.Wait()
					if runtimeagent.GetConnectedClient(id) != newWS || !runtimeagent.IsV2Client(id) {
						t.Fatal("old WS cleanup retired replacement")
					}
					if sent := sender.offlineCount(); sent != 0 {
						t.Fatalf("stale WS disconnect emitted %d offline alerts", sent)
					}
					auditWSOffline(id, newWS)
					auditWSOffline(id, oldWS)
				case "post_reconnect_during_grace", "ws_reconnect_during_grace":
					time.Sleep(postPresenceTTL)
					synctest.Wait()
					if auditIsOnline(id) {
						t.Fatal("initial POST did not expire")
					}
					if scenario == "post_reconnect_during_grace" {
						refreshPostPresence(id)
						postPresenceMu.Lock()
						replacementID := postPresenceStates[id].connID
						postPresenceMu.Unlock()
						if replacementID == firstID {
							t.Fatal("POST reconnect reused an expired generation")
						}
					} else {
						auditWSOnline(id, 333)
					}
					postPresenceExpired(id, firstID, firstGen)
					time.Sleep(2 * time.Second)
					synctest.Wait()
					if !auditIsOnline(id) {
						t.Fatal("stale expiry retired reconnected presence")
					}
					if sent := sender.offlineCount(); sent != 0 {
						t.Fatalf("reconnect failed to cancel old grace: %d offline alerts", sent)
					}
					if scenario == "post_reconnect_during_grace" {
						time.Sleep(postPresenceTTL)
						synctest.Wait()
					} else {
						auditWSOffline(id, runtimeagent.GetConnectedClient(id))
					}
				}
				time.Sleep(2 * time.Second)
				synctest.Wait()
				if auditIsOnline(id) {
					t.Fatal("last effective transport did not go offline")
				}
				if sent := sender.offlineCount(); sent != 1 {
					t.Fatalf("final transport emitted %d offline alerts, want exactly one", sent)
				}
				postPresenceExpired(id, firstID, firstGen)
				time.Sleep(postPresenceTTL)
				synctest.Wait()
				if sent := sender.offlineCount(); sent != 1 {
					t.Fatalf("stale callback duplicated final offline: %d", sent)
				}
			})
		})
	}
}
