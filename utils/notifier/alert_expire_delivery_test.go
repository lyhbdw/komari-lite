package notifier

import (
	"testing"
	"time"

	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/internal/config"
	v2 "github.com/lyhbdw/komari-lite/protocol/v2"
	runtimeagent "github.com/lyhbdw/komari-lite/web/agent"
)

func TestExpireFailedDeliveryDoesNotConsumeReminder(t *testing.T) {
	db, sender := auditFixture(t, "expire-delivery-retry")
	expireCache = expireStateMap{}
	defer func() { expireCache = expireStateMap{} }()
	if err := config.Set(config.ExpireNotificationEnabledKey, true); err != nil {
		t.Fatal(err)
	}
	if err := config.Set(config.ExpireNotificationLeadDaysKey, 2); err != nil {
		t.Fatal(err)
	}
	expires := time.Now().UTC().Add(24 * time.Hour)
	if err := db.Model(&models.Client{}).Where("uuid = ?", "expire-delivery-retry").Update("expired_at", expires).Error; err != nil {
		t.Fatal(err)
	}
	clients.InvalidateClientsCache()
	sender.setFail(true)
	CheckExpire()
	if calls, successes := sender.counts(); calls != 3 || successes != 0 {
		t.Fatalf("first expired reminder calls=%d successes=%d, want 3/0", calls, successes)
	}
	sender.setFail(false)
	CheckExpire()
	if calls, successes := sender.counts(); calls != 4 || successes != 1 {
		t.Fatalf("failed reminder consumed its state: calls=%d successes=%d, want 4/1", calls, successes)
	}
}

func TestAlertFailedDeliveryDoesNotConsumeReminder(t *testing.T) {
	_, sender := auditFixture(t, "alert-delivery-retry")
	alertCache = alertStateMap{}
	defer func() { alertCache = alertStateMap{} }()
	for key, value := range map[string]any{
		AlertEnabledKey:   true,
		AlertCpuKey:       90.0,
		AlertMemoryKey:    0.0,
		AlertDiskKey:      0.0,
		AlertCooldownKey:  30,
	} {
		if err := config.Set(key, value); err != nil {
			t.Fatal(err)
		}
	}
	runtimeagent.RecordReport(v2.Report{UUID: "alert-delivery-retry", CPU: v2.CPUReport{Usage: 95}})
	sender.setFail(true)
	CheckAlert()
	if calls, successes := sender.counts(); calls != 3 || successes != 0 {
		t.Fatalf("first resource alert calls=%d successes=%d, want 3/0", calls, successes)
	}
	sender.setFail(false)
	CheckAlert()
	if calls, successes := sender.counts(); calls != 4 || successes != 1 {
		t.Fatalf("failed resource alert consumed its state: calls=%d successes=%d, want 4/1", calls, successes)
	}
}
