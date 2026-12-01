package notifier

import (
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/models"
	messageevent "github.com/lyhbdw/komari-lite/database/models/messageEvent"
	"github.com/lyhbdw/komari-lite/internal/config"
	logger "github.com/lyhbdw/komari-lite/utils/log"
	"github.com/lyhbdw/komari-lite/utils/messageSender"
	"github.com/lyhbdw/komari-lite/utils/ttlcache"
	agent_runtime "github.com/lyhbdw/komari-lite/web/agent"
)

// trafficCache 用于记录每个客户端已触发的阈值步进，避免重复提醒
// key: "traffic:"+clientUUID, value: int 步进百分比（例如 80, 85, 90 ... 100）
// 惰性过期：条目量级为节点数（几十），无需后台清理。
var trafficCache = ttlcache.New(30 * 24 * time.Hour)

// 合并重叠检查，保护“读取步进—发送—提交”整体，不在慢提供者后堆积检查。
var trafficCheckMu sync.Mutex

// CheckTraffic 检查各客户端流量使用情况，并在达到阈值和每+5%时提醒一次；100%时额外提醒一次
// 由外部协程每分钟调用一次
func CheckTraffic() {
	if !trafficCheckMu.TryLock() {
		return
	}
	defer trafficCheckMu.Unlock()
	// 获取最新上报与客户端配置
	reports := agent_runtime.GetLatestReport()
	if len(reports) == 0 {
		return
	}
	cfg, err := config.GetAs[float64](config.TrafficLimitPercentageKey, 80.0)
	if err != nil {
		logger.Error("notifier", "failed to get traffic limit percentage", "error", err)
	}

	if cfg <= 0 {
		return
	}

	// 起始阈值：例如 80%，非5的倍数则从上取整到最近的5的倍数，例如 83->85
	startThreshold := cfg
	if startThreshold < 0 {
		startThreshold = 0
	}
	baseStep := int(math.Ceil(startThreshold/5.0) * 5.0)
	if baseStep > 100 {
		baseStep = 100
	}

	allClients, err := clients.GetAllClientBasicInfo()
	if err != nil {
		return
	}

	for _, c := range allClients {
		if c.TrafficLimit <= 0 {
			continue
		}

		r, ok := reports[c.UUID]
		if !ok || r == nil {
			continue
		}

		// 计算不同类型的使用值
		used := computeUsedByType(strings.ToLower(c.TrafficLimitType), r.Network.TotalUp, r.Network.TotalDown)
		key := "traffic:" + c.UUID
		pct := float64(used) / float64(c.TrafficLimit) * 100.0
		if used <= 0 || pct < startThreshold {
			// 观察到周期回落后重新布防，包括下一周期回到相同步进。
			trafficCache.Set(key, 0)
			continue
		}

		// 当前所在阈值步进（5%的倍数）
		curStep := int(math.Floor(pct/5.0) * 5.0)
		if curStep < baseStep {
			curStep = baseStep
		}

		last, _ := trafficCache.Get(key)
		lastStep, _ := last.(int)

		// 修复：当检测到当前进度小于历史记录时，说明流量已重置，将基准归零
		if curStep < lastStep {
			lastStep = 0
			trafficCache.Set(key, 0)
		}

		if curStep > lastStep { // 只在进入新步进时提醒一次
			msg := fmt.Sprintf("used %d%% (%s / %s), type=%s", curStep, humanBytes(used), humanBytes(c.TrafficLimit), strings.ToLower(c.TrafficLimitType))
			// 发送通知（内部会检查 NotificationEnabled）
			delivered, err := sendNotification(models.EventMessage{
				Event:   messageevent.Traffic,
				Clients: []models.Client{c},
				Time:    time.Now().UTC(),
				Emoji:   "⚠️",
				Message: msg,
			})
			if err != nil {
				logger.Error("notifier", "failed to send traffic notification", "client", c.UUID, "error", err)
			}
			if !delivered {
				continue
			}
			trafficCache.Set(key, curStep)
		}
	}
}

// sendNotification 以本次调用的提供者回执区分禁用跳过与实际接受。
// 发送后再次检查开关，保守处理发送期间的禁用；不提供外部 exactly-once 保证。
func sendNotification(event models.EventMessage) (bool, error) {
	enabled, err := config.GetAs[bool](config.NotificationEnabledKey, false)
	if err != nil || !enabled {
		return false, err
	}
	accepted, err := messageSender.SendNotificationWithResult(event)
	if err != nil {
		return false, err
	}
	enabled, err = config.GetAs[bool](config.NotificationEnabledKey, false)
	return accepted && enabled && err == nil, err
}

func computeUsedByType(t string, up, down int64) int64 {
	switch t {
	case "up":
		return up
	case "down":
		return down
	case "sum":
		return up + down
	case "min":
		if up < down {
			return up
		}
		return down
	case "max":
		fallthrough
	default:
		if up > down {
			return up
		}
		return down
	}
}

func humanBytes(b int64) string {
	const unit = 1024
	if b < unit {
		return fmt.Sprintf("%d B", b)
	}
	div, exp := int64(unit), 0
	for n := b / unit; n >= unit; n /= unit {
		div *= unit
		exp++
	}
	// KMGTPE
	prefixes := []string{"K", "M", "G", "T", "P", "E"}
	if exp >= len(prefixes) {
		exp = len(prefixes) - 1
	}
	return fmt.Sprintf("%.2f %sB", float64(b)/float64(div), prefixes[exp])
}
