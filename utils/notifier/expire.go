package notifier

import (
	"fmt"
	"sync"
	"time"

	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/models"
	messageevent "github.com/lyhbdw/komari-lite/database/models/messageEvent"
	"github.com/lyhbdw/komari-lite/internal/config"
	logger "github.com/lyhbdw/komari-lite/utils/log"
)

type expireStateMap struct {
	mu       sync.Mutex
	last     map[string]int
	inFlight map[string]bool // true 表示在途期间续费清除了旧档位，完成时不得提交
}

func (m *expireStateMap) claim(clientID string, daysLeft int) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.last == nil {
		m.last = make(map[string]int)
		m.inFlight = make(map[string]bool)
	}
	key := "expire:" + clientID
	if _, loaded := m.inFlight[key]; loaded {
		return false
	}
	if last, loaded := m.last[key]; loaded && last == daysLeft {
		return false
	}
	m.inFlight[key] = false
	return true
}

func (m *expireStateMap) commit(clientID string, daysLeft int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.last == nil {
		m.last = make(map[string]int)
		m.inFlight = make(map[string]bool)
	}
	key := "expire:" + clientID
	invalidated := m.inFlight[key]
	delete(m.inFlight, key)
	if !invalidated {
		m.last[key] = daysLeft
	}
}

func (m *expireStateMap) release(clientID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.inFlight, "expire:"+clientID)
}

func (m *expireStateMap) take(clientID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := "expire:" + clientID
	delete(m.last, key)
	if _, loaded := m.inFlight[key]; loaded {
		m.inFlight[key] = true
	}
}

var expireCache = expireStateMap{}

const (
	// expireReminderDaysDefault 默认提前提醒天数（可由 expire_notification_lead_days 配置）
	expireReminderDaysDefault = 7
	// expireLongTermYears 超过该年限视为长期/一次性账单，不提醒
	expireLongTermYears = 100
)

// CheckExpire 检查各客户端的到期时间，在到期前 N 天（每天一次）与已过期时发送提醒。
// 由调度器每小时调用一次（按剩余天数档位去重，同一天不会重复提醒）。
func CheckExpire() {
	enabled, err := config.GetAs[bool](config.ExpireNotificationEnabledKey, false)
	if err != nil || !enabled {
		return
	}
	leadDays, err := config.GetAs[int](config.ExpireNotificationLeadDaysKey, expireReminderDaysDefault)
	if err != nil || leadDays < 0 {
		leadDays = expireReminderDaysDefault
	}

	allClients, err := clients.GetAllClientBasicInfo()
	if err != nil {
		logger.Errorf("notifier", "expire check: failed to list clients: %v", err)
		return
	}

	now := time.Now().UTC()
	for _, c := range allClients {
		if c.ExpiredAt == nil {
			continue
		}
		expireTime := c.ExpiredAt.UTC()
		// 未设置到期时间（0002 年附近）或长期账单，跳过
		if expireTime.Year() < 2 || expireTime.After(now.AddDate(expireLongTermYears, 0, 0)) {
			continue
		}

		daysLeft := int(expireTime.Sub(now).Hours() / 24)

		var emoji, msg string
		switch {
		case daysLeft < 0:
			emoji = "⛔"
			msg = fmt.Sprintf("expired %d day(s) ago", -daysLeft)
		case daysLeft <= leadDays:
			emoji = "⏰"
			msg = fmt.Sprintf("expiring in %d day(s)", daysLeft)
		default:
			// 还早，不提醒；同时清掉旧档位，续费后重新进入提醒窗口时能再次触发
			expireCache.take(c.UUID)
			continue
		}

		// 同一档位（同一天）只提醒一次
		if !expireCache.claim(c.UUID, daysLeft) {
			continue
		}

		func() {
			delivered := false
			defer func() {
				if !delivered {
					expireCache.release(c.UUID)
				}
			}()
			var sendErr error
			delivered, sendErr = sendNotification(models.EventMessage{
				Event:   messageevent.Expire,
				Clients: []models.Client{c},
				Time:    time.Now().UTC(),
				Emoji:   emoji,
				Message: fmt.Sprintf("• %s: %s (expires %s)", c.Name, msg, expireTime.Format("2006-01-02")),
			})
			if delivered {
				expireCache.commit(c.UUID, daysLeft)
			} else if sendErr != nil {
				logger.Error("notifier", "failed to send expiry notification", "client", c.UUID, "error", sendErr)
			}
		}()
	}
}
