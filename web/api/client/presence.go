package client

import (
	"sync"
	"time"

	"github.com/lyhbdw/komari-lite/utils/notifier"
	agent_runtime "github.com/lyhbdw/komari-lite/web/agent"
)

const (
	// 如果超过这个时间没有收到任何消息（含 pong 控制帧），则认为连接已死。
	// 兼容上报间隔较长的 agent（komari-agent-lite 可能 30s+ 上报一次），
	// 由服务端心跳 ping 周期性保活。
	readWait = 60 * time.Second
	// 服务端心跳间隔，必须显著小于 readWait。
	pingPeriod      = 30 * time.Second
	postPresenceTTL = 35 * time.Second
)

type postPresenceEntry struct {
	connID     int64
	timer      *time.Timer
	generation uint64
	expiresAt  time.Time
}

// A notification session belongs to the UUID's aggregate presence, not to
// whichever transport happened to connect last. WS takeover replaces wsConnID;
// POST refreshes retain their own timer generation.
type clientPresenceEntry struct {
	connID   int64
	wsConnID int64
}

var (
	postPresenceMu       sync.Mutex
	postPresenceStates   = make(map[string]*postPresenceEntry)
	clientPresenceStates = make(map[string]*clientPresenceEntry)
	presenceSequence     int64
)

// Called with postPresenceMu held. Even reconnects in the same clock tick must
// have different IDs so an old grace-period callback cannot match a new session.
func nextPresenceIDLocked() int64 {
	id := time.Now().UnixNano()
	if id <= presenceSequence {
		id = presenceSequence + 1
	}
	presenceSequence = id
	return id
}

func onlinePresenceLocked(uuid string) *clientPresenceEntry {
	if entry := clientPresenceStates[uuid]; entry != nil {
		return entry
	}
	entry := &clientPresenceEntry{connID: nextPresenceIDLocked()}
	clientPresenceStates[uuid] = entry
	// Serialize notification state transitions with transport changes. Launching
	// online in a detached goroutine lets a quick disconnect overtake it.
	safeOnlineNotification(uuid, entry.connID)
	return entry
}

func offlinePresenceLocked(uuid string) {
	entry := clientPresenceStates[uuid]
	if entry == nil || entry.wsConnID != 0 {
		return
	}
	if post := postPresenceStates[uuid]; post != nil {
		if post.expiresAt.After(time.Now()) {
			return
		}
		// The timer may be waiting for this lock. Retire an already-expired
		// POST here, too; its eventual callback will fail the generation check.
		post.timer.Stop()
		delete(postPresenceStates, uuid)
		agent_runtime.SetPresence(uuid, post.connID, false)
	}
	delete(clientPresenceStates, uuid)
	agent_runtime.ClearV2ClientIfOffline(uuid)
	agent_runtime.DeleteV2EventQueue(uuid)
	safeOfflineNotification(uuid, entry.connID)
}

// refreshPostPresence 管理 HTTP POST 上报者的在线/离线状态。
func refreshPostPresence(uuid string) {
	postPresenceMu.Lock()
	defer postPresenceMu.Unlock()

	if entry, exists := postPresenceStates[uuid]; exists {
		entry.generation++
		entry.timer.Stop()
		entry.expiresAt = time.Now().Add(postPresenceTTL)
		gen := entry.generation
		entry.timer = time.AfterFunc(postPresenceTTL, func() {
			postPresenceExpired(uuid, entry.connID, gen)
		})
		agent_runtime.KeepAlivePresence(uuid, entry.connID, postPresenceTTL)
		return
	}

	connID := nextPresenceIDLocked()
	agent_runtime.KeepAlivePresence(uuid, connID, postPresenceTTL)
	agent_runtime.MarkV2Client(uuid)

	defaultGeneration := uint64(0)
	entry := &postPresenceEntry{connID: connID, generation: defaultGeneration, expiresAt: time.Now().Add(postPresenceTTL)}
	entry.timer = time.AfterFunc(postPresenceTTL, func() {
		postPresenceExpired(uuid, connID, defaultGeneration)
	})
	postPresenceStates[uuid] = entry
	onlinePresenceLocked(uuid)
}

func postPresenceExpired(uuid string, connID int64, gen uint64) {
	// Timer callbacks must not let notification/runtime panics escape.
	defer func() { _ = recover() }()
	postPresenceMu.Lock()
	defer postPresenceMu.Unlock()
	e, ok := postPresenceStates[uuid]
	if !ok || e.connID != connID || e.generation != gen {
		return
	}
	delete(postPresenceStates, uuid)
	agent_runtime.SetPresence(uuid, connID, false)
	offlinePresenceLocked(uuid)
}

// safeOnlineNotification 更新通知会话状态，panic 不外泄。
func safeOnlineNotification(uuid string, connID int64) {
	defer func() { _ = recover() }()
	notifier.OnlineNotification(uuid, connID)
}

// safeOfflineNotification 做下线通知，panic 不外泄。
func safeOfflineNotification(uuid string, connID int64) {
	defer func() { _ = recover() }()
	notifier.OfflineNotification(uuid, connID)
}
