package notifier

import (
	logger "github.com/lyhbdw/komari-lite/utils/log"
	"sync"
	"time"

	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/database/models"
	messageevent "github.com/lyhbdw/komari-lite/database/models/messageEvent"
	"github.com/lyhbdw/komari-lite/internal/config"
	"github.com/lyhbdw/komari-lite/utils/renewal"
)

// notificationAttempt 将在途声明绑定到连接会话。
type notificationAttempt struct {
	connectionID int64
}

// notificationState 保存单个客户端的通知状态。
type notificationState struct {
	deliveryMu          sync.Mutex           // 串行化离线/恢复投递及持久提交，不阻塞连接状态更新
	mu                  sync.Mutex           // 互斥锁，保护该客户端状态
	pendingOfflineSince time.Time            // 客户端离线的时间。为零值表示客户端在线或已发送离线通知。
	isFirstConnection   bool                 // 标记是否为首次上线连接。
	isConnExist         bool                 // 标记是否存在连接
	connectionID        int64                // 连接ID，用于区分不同的连接会话，防止竞态条件
	offlineInFlight     *notificationAttempt // 宽限期或离线发送在途，失败后可重新声明
	recoveryInFlight    *notificationAttempt // 恢复通知绑定会话，重复检查不能重置失败退避
	recoveryPending     bool                 // 仅重放在途期间到达的新会话
	recoveryOwed        bool                 // 补偿写入失败时保留进程内恢复义务，直到当前会话投递提交成功
	renewalInFlight     bool                 // 每个 UUID 的异步续费单飞，不阻塞会话状态更新
}

// clientStates 使用 sync.Map 实现对客户端状态的并发访问。
// 映射关系：clientID (string) -> *notificationState
var clientStates sync.Map

// getNotificationConfig 获取指定客户端的通知配置。
// 返回配置对象和一个布尔值，指示全局和该客户端是否启用通知。
func getNotificationConfig(clientID string) (*models.OfflineNotification, bool) {
	conf, err := config.GetAs[bool](config.NotificationEnabledKey, false)
	if err != nil || !conf {
		return nil, false
	}

	notiConf := models.OfflineNotification{Client: clientID}
	db := dbcore.GetDBInstance()
	if err := db.Model(&models.OfflineNotification{}).Where("client = ?", clientID).FirstOrCreate(&notiConf).Error; err != nil {
		logger.Errorf("notifier", "Failed to get or create offline notification config for client %s: %v", clientID, err)
		return nil, false
	}

	return &notiConf, notiConf.Enable
}

// getOrInitState 从 sync.Map 获取客户端状态，不存在则新建并存储。
func getOrInitState(clientID string) *notificationState {
	// 原子性地加载或存储该客户端的状态。
	val, _ := clientStates.LoadOrStore(clientID, &notificationState{isFirstConnection: true})
	return val.(*notificationState)
}

// OfflineNotification 在启用通知且未在宽限期内发送的情况下，发送客户端离线通知。
func OfflineNotification(clientID string, endedConnectionID int64) {
	scheduleOfflineNotification(clientID, endedConnectionID, 0, time.Time{})
}

// 最多三个批次，每批使用发送层已有的三次尝试；耗尽后仍保留 pending。
func scheduleOfflineNotification(clientID string, endedConnectionID int64, attempt int, expectedSince time.Time) {
	client, err := clients.GetClientByUUID(clientID)
	if err != nil {
		return
	}

	notiConf, enabled := getNotificationConfig(clientID)
	if !enabled {
		return
	}

	gracePeriod := time.Duration(notiConf.GracePeriod) * time.Second
	if gracePeriod <= 0 {
		gracePeriod = 5 * time.Minute // 默认宽限期
	}

	now := time.Now().UTC()

	// 冷却时间：同一客户端离线通知在冷却期内不重复发送。
	cooldown := time.Duration(notiConf.Cooldown) * time.Second
	if cooldown > 0 && notiConf.LastNotified != nil && now.Sub(*notiConf.LastNotified) < cooldown {
		return
	}

	state := getOrInitState(clientID)

	state.mu.Lock()
	// 在途声明去重；失败后保留原始离线时间，下一次可重新声明。
	if (state.offlineInFlight != nil && state.offlineInFlight.connectionID == endedConnectionID) || state.connectionID != endedConnectionID || (!expectedSince.IsZero() && !state.pendingOfflineSince.Equal(expectedSince)) {
		state.mu.Unlock()
		return
	}
	if state.pendingOfflineSince.IsZero() {
		state.pendingOfflineSince = now
	}
	state.isConnExist = false
	startTime := state.pendingOfflineSince
	claim := &notificationAttempt{connectionID: endedConnectionID}
	state.offlineInFlight = claim
	state.mu.Unlock()

	// 新建协程，等待宽限期后判断是否需要发送通知。
	go func(startTime time.Time, expectedConnectionID int64) {
		time.Sleep(time.Until(startTime.Add(gracePeriod)))

		state.deliveryMu.Lock()
		defer state.deliveryMu.Unlock()
		state.mu.Lock()
		defer state.mu.Unlock()
		defer func() {
			if state.offlineInFlight == claim {
				state.offlineInFlight = nil
			}
		}()

		// 检查离线状态是否仍为本次协程启动时的状态。
		// 若为零值，说明客户端已重连。
		// 当前的 connectionID 是否还是我们触发离线时的那个ID。如果不是，说明客户端重连过，本次离线通知已失效。
		if state.offlineInFlight != claim || !state.pendingOfflineSince.Equal(startTime) || state.connectionID != expectedConnectionID {
			logger.Infof("notifier", "%s is reconnected new connID: %d, old connID: %d", clientID, state.connectionID, expectedConnectionID)
			return
		}

		// 发送时不持有状态锁；重连可取消旧 pending，但不能倒序投递恢复。
		state.mu.Unlock()
		_, enabled := getNotificationConfig(clientID)
		delivered := false
		var err error
		if enabled {
			delivered, err = sendNotification(models.EventMessage{
				Event:   messageevent.Offline,
				Clients: []models.Client{client},
				Time:    time.Now().UTC(),
				Emoji:   "🔴",
				Message: "节点连接已断开",
			})
		}
		state.mu.Lock()
		if err != nil {
			logger.ErrorArgs("notifier", "Failed to send offline notification:", err)
		}
		if !delivered {
			if attempt < 2 {
				time.AfterFunc(30*time.Second<<attempt, func() {
					scheduleOfflineNotification(clientID, expectedConnectionID, attempt+1, startTime)
				})
			}
			return
		}
		if state.connectionID == expectedConnectionID && state.pendingOfflineSince.Equal(startTime) {
			state.pendingOfflineSince = time.Time{}
		}

		// 已被提供者接受的旧会话离线也须先记账，后续恢复在 deliveryMu 后读取。
		// 不修改新会话的连接/pending 状态。
		// 更新数据库中的最后通知时间与已告警离线状态
		state.mu.Unlock()
		db := dbcore.GetDBInstance()
		err = db.Model(&models.OfflineNotification{}).Where("client = ?", clientID).Updates(map[string]any{
			"last_notified":    time.Now().UTC(),
			"notified_offline": true,
		}).Error
		state.mu.Lock()
		if err != nil {
			logger.Errorf("notifier", "Failed to update last_notified/notified_offline for client %s: %v", clientID, err)
		}
	}(startTime, endedConnectionID)
}

// updateOnlineState records a connection before notification configuration is checked.
// It reports whether this connection should produce an online notification.
func updateOnlineState(clientID string, connectionID int64) bool {
	state := getOrInitState(clientID)
	state.mu.Lock()
	defer state.mu.Unlock()
	state.connectionID = connectionID
	wasConnected := state.isConnExist
	state.isConnExist = true

	// 规则1：首次连接不通知。
	if state.isFirstConnection {
		state.isFirstConnection = false
		// 同时清除任何待离线状态（如服务器重启时客户端本已离线）
		state.pendingOfflineSince = time.Time{}
		state.isConnExist = true
		return false
	}

	// 检查客户端是否处于待离线状态。
	wasPending := !state.pendingOfflineSince.IsZero()
	// 上线时总是清除待离线状态。
	state.pendingOfflineSince = time.Time{}

	// 规则2：宽限期内重连，不通知。
	if wasPending {
		return false
	}

	// 规则3: 没断开后重连, 不通知
	// 为了解决OfflineNotify中不是全程加锁
	if wasConnected {
		logger.Infof("notifier", "%s has connection exist: %d", clientID, connectionID)
		return false
	} else {
		state.isConnExist = true
	}

	return true
}

// OnlineNotification records the connection state and, when enabled, sends a client online notification.
func OnlineNotification(clientID string, connectionID int64) {
	client, err := clients.GetClientByUUID(clientID)
	if err != nil {
		return
	}
	// Keep connection transitions synchronous and ordered by the presence lifecycle.
	updateOnlineState(clientID, connectionID)
	// Renewal may synchronously call an unbounded external provider. Never run
	// those side effects under the caller's global presence/takeover locks.
	if client.AutoRenewal {
		state := getOrInitState(clientID)
		state.mu.Lock()
		claimed := !state.renewalInFlight
		if claimed {
			state.renewalInFlight = true
		}
		state.mu.Unlock()
		if claimed {
			go func() {
				defer func() {
					state.mu.Lock()
					state.renewalInFlight = false
					state.mu.Unlock()
					if recovered := recover(); recovered != nil {
						logger.Errorf("notifier", "Auto-renewal for client %s panicked: %v", clientID, recovered)
					}
				}()
				// Do not renew the connection caller's potentially stale snapshot.
				// Read the row after claiming, without holding the state mutex.
				var latest models.Client
				if err := dbcore.GetDBInstance().Where("uuid = ?", clientID).First(&latest).Error; err != nil {
					logger.Errorf("notifier", "Failed to refresh auto-renewal client %s: %v", clientID, err)
					return
				}
				renewal.CheckAndAutoRenewal(latest)
			}()
		}
	}
	_, enabled := getNotificationConfig(clientID)
	if !enabled {
		return
	}

	scheduleRecoveryNotification(client, connectionID, 0)
}

func scheduleRecoveryNotification(client models.Client, connectionID int64, attempt int) {
	clientID := client.UUID
	// 内存声明防止同一进程并发恢复重复发送；持久 CAS 只在发送成功后提交。
	state := getOrInitState(clientID)
	state.mu.Lock()
	if state.connectionID != connectionID {
		state.mu.Unlock()
		return
	}
	if state.recoveryInFlight != nil {
		if state.recoveryInFlight.connectionID != connectionID {
			state.recoveryPending = true
		}
		state.mu.Unlock()
		return
	}
	claim := &notificationAttempt{connectionID: connectionID}
	state.recoveryInFlight = claim
	state.mu.Unlock()
	go func() {
		state.deliveryMu.Lock()
		defer state.deliveryMu.Unlock()
		state.mu.Lock()
		defer state.mu.Unlock()
		defer func() {
			state.recoveryInFlight = nil
			if state.recoveryPending {
				state.recoveryPending = false
				nextConnectionID := state.connectionID
				go scheduleRecoveryNotification(client, nextConnectionID, 0)
			}
		}()
		// 一个在途恢复 worker 合并重连，实际发送前按最新在线会话校验。
		if !state.isConnExist || !state.pendingOfflineSince.IsZero() {
			return
		}
		deliveryConnectionID := state.connectionID
		claim.connectionID = deliveryConnectionID
		// Requests already coalesced into this session are served by this worker,
		// not a reason to restart attempt zero after its provider fails.
		state.recoveryPending = false
		state.mu.Unlock()
		db := dbcore.GetDBInstance()
		conf, enabled := getNotificationConfig(clientID)
		state.mu.Lock()
		if !enabled || (!conf.NotifiedOffline && !state.recoveryOwed) || state.connectionID != deliveryConnectionID || !state.isConnExist || !state.pendingOfflineSince.IsZero() {
			return
		}
		state.mu.Unlock()
		delivered, err := sendNotification(models.EventMessage{
			Event:   messageevent.Online,
			Clients: []models.Client{client},
			Time:    time.Now().UTC(),
			Emoji:   "🟢",
			Message: "节点已恢复在线",
		})
		state.mu.Lock()
		// A provider response belongs to the session that started this send,
		// not a replacement connection that arrived while I/O was in flight.
		if state.connectionID != deliveryConnectionID || !state.isConnExist || !state.pendingOfflineSince.IsZero() {
			return
		}
		if err != nil {
			logger.ErrorArgs("notifier", "Failed to send online notification:", err)
		}
		if !delivered {
			if attempt < 2 && state.isConnExist && state.pendingOfflineSince.IsZero() {
				retryConnectionID := state.connectionID
				time.AfterFunc(30*time.Second<<attempt, func() {
					scheduleRecoveryNotification(client, retryConnectionID, attempt+1)
				})
			}
			return
		}
		state.mu.Unlock()
		result := db.Model(&models.OfflineNotification{}).
			Where("client = ? AND notified_offline = ?", clientID, true).
			Update("notified_offline", false)
		state.mu.Lock()
		if result.Error != nil {
			logger.Errorf("notifier", "Failed to commit recovery for client %s: %v", clientID, result.Error)
			return
		}
		if result.RowsAffected > 0 && (state.connectionID != deliveryConnectionID || !state.isConnExist || !state.pendingOfflineSince.IsZero()) {
			// deliveryMu prevents a newer offline/recovery commit from racing
			// this compensation; never make a new connection wait on SQL.
			state.mu.Unlock()
			err := db.Model(&models.OfflineNotification{}).
				Where("client = ? AND notified_offline = ?", clientID, false).
				Update("notified_offline", true).Error
			state.mu.Lock()
			if err != nil {
				state.recoveryOwed = true
				logger.Errorf("notifier", "Failed to preserve newer recovery for client %s: %v", clientID, err)
			}
		}
		if state.connectionID == deliveryConnectionID && state.isConnExist && state.pendingOfflineSince.IsZero() {
			state.recoveryOwed = false
		}
	}()
}
