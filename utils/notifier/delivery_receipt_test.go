package notifier

import (
	"testing"

	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/internal/config"
	"github.com/lyhbdw/komari-lite/utils/messageSender"
	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
	"gorm.io/gorm"
)

// Deliberately does not implement IEventMessageSender: exercise text fallback too.
type receiptTextSender struct{ audit *auditSender }

func (*receiptTextSender) GetName() string                         { return "receipt-text-notifier" }
func (*receiptTextSender) GetConfiguration() factory.Configuration { return &struct{}{} }
func (*receiptTextSender) Init() error                             { return nil }
func (*receiptTextSender) Destroy() error                          { return nil }
func (s *receiptTextSender) SendTextMessage(message, title string) error {
	return s.audit.SendEvent(models.EventMessage{Event: title, Message: message})
}

// Only the sender's GetMany sees disabled. The helper's pre/post reads both see
// enabled; real GORM callbacks fix the otherwise racy true -> false -> true order.
func receiptDisableDuringSenderRead(t *testing.T, db *gorm.DB) func() {
	t.Helper()
	disabled, restored := false, false
	const before = "receipt:disable-before-send"
	const after = "receipt:restore-after-send-read"
	if err := db.Callback().Query().Before("gorm:query").Register(before, func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*[]config.ConfigItem); !ok || disabled {
			return
		}
		disabled = true
		if err := db.Model(&config.ConfigItem{}).Where("key = ?", config.NotificationEnabledKey).Update("value", "false").Error; err != nil {
			t.Fatal(err)
		}
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.Callback().Query().After("gorm:query").Register(after, func(tx *gorm.DB) {
		if _, ok := tx.Statement.Dest.(*[]config.ConfigItem); !ok || !disabled || restored {
			return
		}
		restored = true
		if err := db.Model(&config.ConfigItem{}).Where("key = ?", config.NotificationEnabledKey).Update("value", "true").Error; err != nil {
			t.Fatal(err)
		}
	}); err != nil {
		t.Fatal(err)
	}
	removed := false
	cleanup := func() {
		if !removed {
			db.Callback().Query().Remove(before)
			db.Callback().Query().Remove(after)
			removed = true
		}
	}
	t.Cleanup(cleanup)
	return func() {
		cleanup()
		if !disabled || !restored {
			t.Fatal("fixture did not cycle the sender's real configuration read")
		}
	}
}

func TestDeliveryReceiptDisabledABADoesNotCommit(t *testing.T) {
	for _, branch := range []string{"event", "text"} {
		for _, kind := range []string{"direct", "alert", "expire"} {
			t.Run(branch+"/"+kind, func(t *testing.T) {
				id := "receipt-disabled-aba-" + branch + "-" + kind
				var db *gorm.DB
				var sender *auditSender
				check := CheckAlert
				switch kind {
				case "direct":
					db, sender = auditFixture(t, id)
				case "alert":
					sender = alertDeliveryFixture(t, id)
					db = dbcore.GetDBInstance()
				case "expire":
					db, sender = expireDeliveryFixture(t, id)
					check = CheckExpire
				}
				if branch == "text" {
					text := &receiptTextSender{audit: sender}
					factory.RegisterMessageSender(func() factory.IMessageSender { return text })
					if err := messageSender.LoadProvider(text.GetName(), "{}"); err != nil {
						t.Fatal(err)
					}
				}
				cleanup := receiptDisableDuringSenderRead(t, db)
				if kind == "direct" {
					delivered, err := sendNotification(models.EventMessage{Event: "receipt", Clients: []models.Client{{UUID: id}}})
					cleanup()
					calls, successes := sender.counts()
					if err != nil || calls != 0 || successes != 0 {
						t.Fatalf("fixture must skip provider: delivered=%v err=%v calls=%d successes=%d", delivered, err, calls, successes)
					}
					if delivered {
						t.Fatal("zero provider calls reported delivered after disabled ABA")
					}
					return
				}
				check()
				cleanup()
				if calls, successes := sender.counts(); calls != 0 || successes != 0 {
					t.Fatalf("fixture called provider while disabled: %d/%d", calls, successes)
				}
				check()
				if calls, successes := sender.counts(); calls != 1 || successes != 1 {
					t.Fatalf("zero-delivery ABA consumed %s reminder: calls=%d successes=%d want=1/1", kind, calls, successes)
				}
				check()
				if calls, successes := sender.counts(); calls != 1 || successes != 1 {
					t.Fatalf("successful %s reminder not deduplicated: %d/%d", kind, calls, successes)
				}
			})
		}
	}
}
