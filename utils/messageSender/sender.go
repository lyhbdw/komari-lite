package messageSender

import (
	"encoding/json"
	"fmt"
	logger "github.com/lyhbdw/komari-lite/utils/log"
	"reflect"
	"strings"
	"sync"
	"time"

	"github.com/lyhbdw/komari-lite/database"
	"github.com/lyhbdw/komari-lite/database/auditlog"
	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/internal/config"
	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
)

var (
	currentProvider *providerLease
	mu              = sync.Mutex{}
	once            = sync.Once{}
	beijingLocation = func() *time.Location {
		loc, err := time.LoadLocation("Asia/Shanghai")
		if err == nil {
			return loc
		}
		return time.FixedZone("CST", 8*3600)
	}()
)

// providerLease pins one initialized instance across the entire send/retry operation.
// mu protects only publication and reference counts, never provider I/O.
type providerLease struct {
	sender  factory.IMessageSender
	users   int
	retired bool
}

// CurrentProvider is a read-only snapshot, not a lease for sending.
func CurrentProvider() factory.IMessageSender {
	mu.Lock()
	defer mu.Unlock()
	if currentProvider == nil {
		return nil
	}
	return currentProvider.sender
}

func acquireProvider() *providerLease {
	mu.Lock()
	defer mu.Unlock()
	p := currentProvider
	if p != nil {
		p.users++
	}
	return p
}

func releaseProvider(p *providerLease) {
	mu.Lock()
	p.users--
	destroy := p.retired && p.users == 0
	mu.Unlock()
	if destroy {
		if err := p.sender.Destroy(); err != nil {
			logger.Errorf("message-sender", "Failed to destroy retired provider: %v", err)
		}
	}
}

// replaceProvider retires the previous instance. Its last sender owns deferred
// cleanup; an idle instance is returned for cleanup outside the publication lock.
func replaceProvider(next factory.IMessageSender) factory.IMessageSender {
	mu.Lock()
	defer mu.Unlock()
	old := currentProvider
	currentProvider = nil
	if next != nil {
		currentProvider = &providerLease{sender: next}
	}
	if old != nil {
		old.retired = true
		if old.users == 0 {
			return old.sender
		}
	}
	return nil
}

// Shutdown unpublishes immediately. In-flight sends retain their instance and
// destroy it exactly once on completion; idle cleanup errors are returned here.
func Shutdown() error {
	if old := replaceProvider(nil); old != nil {
		return old.Destroy()
	}
	return nil
}

func Initialize() {
	go func() {
		once.Do(func() {
			all := factory.GetAllMessageSenders()
			for _, provider := range all {
				if _, err := database.GetMessageSenderConfigByName(provider.GetName()); err == nil {
					continue
				}
				// 如果数据库中没有该提供者的配置，则保存默认配置
				config := provider.GetConfiguration()
				configBytes, err := json.Marshal(config)
				if err != nil {
					logger.Errorf("message-sender", "Failed to marshal config for provider %s: %v", provider.GetName(), err)
					return
				}
				if err := database.SaveMessageSenderConfig(&models.MessageSenderProvider{
					Name:     provider.GetName(),
					Addition: string(configBytes),
				}); err != nil {
					logger.Errorf("message-sender", "Failed to save default config for provider %s: %v", provider.GetName(), err)
					return
				}
			}
		})
	}()
	NotificationMethod, _ := config.GetAs[string](config.NotificationMethodKey, "none")

	if NotificationMethod == "" || NotificationMethod == "none" {
		LoadProvider("empty", "{}")
		return
	}

	// 尝试从数据库加载配置
	senderConfig, err := database.GetMessageSenderConfigByName(NotificationMethod)
	if err != nil {
		// 如果没有找到配置，使用empty provider
		LoadProvider("empty", "{}")
		return
	}
	LoadProvider(NotificationMethod, senderConfig.Addition)
}

// SendNotification 是通知发送的统一实现：解析事件中的客户端 UUID（外部传入可只含
// UUID 字段）后委托 SendEvent。
func SendNotification(event models.EventMessage) error {
	_, err := SendNotificationWithResult(event)
	return err
}

// SendNotificationWithResult resolves clients and reports whether this call was
// accepted by its provider. A disabled send returns (false, nil).
func SendNotificationWithResult(event models.EventMessage) (bool, error) {
	if len(event.Clients) > 0 {
		eventClients := make([]models.Client, 0, len(event.Clients))
		for _, c := range event.Clients {
			if c.UUID == "" {
				continue
			}
			if full, err := clients.GetClientByUUID(c.UUID); err == nil {
				eventClients = append(eventClients, full)
			}
		}
		if len(eventClients) == 0 {
			return false, fmt.Errorf("none of the specified clients exist")
		}
		event.Clients = eventClients
	}
	return SendEventWithResult(event)
}

func SendEvent(event models.EventMessage) error {
	_, err := SendEventWithResult(event)
	return err
}

// SendEventWithResult returns true only when this call's leased provider accepts
// the event (or formatted text). It does not guarantee external delivery.
func SendEventWithResult(event models.EventMessage) (bool, error) {
	lease := acquireProvider()
	if lease == nil {
		return false, fmt.Errorf("message sender provider is not initialized")
	}
	defer releaseProvider(lease)
	provider := lease.sender
	if event.Time.IsZero() {
		event.Time = time.Now().In(beijingLocation)
	} else {
		event.Time = event.Time.In(beijingLocation)
	}
	var err error
	cfg, err := config.GetMany(map[string]any{
		config.NotificationEnabledKey:  false,
		config.NotificationTemplateKey: "{{emoji}} <b>Komari 监控告警 · {{event}}</b>\n━━━━━━━━━━━━━━━━━━\n<b>节点名称</b>：<code>{{client}}</code>\n<b>事件详情</b>：{{message}}\n<b>发生时间</b>：<code>{{time}}</code>",
	})
	if err != nil {
		return false, err
	}
	if !cfg[config.NotificationEnabledKey].(bool) {
		return false, nil
	}

	var send func() error
	if eventSender, ok := provider.(factory.IEventMessageSender); ok {
		send = func() error { return eventSender.SendEvent(event) }
	} else {
		message := parseTemplate(cfg[config.NotificationTemplateKey].(string), event)
		send = func() error { return provider.SendTextMessage(message, fmt.Sprint(event.Event)) }
	}
	attempts, err := sendWithRetry(send)
	if err == nil {
		auditlog.Log("", "", "Event message sent: "+fmt.Sprint(event.Event), "info")
		return true, nil
	}
	auditlog.Log("", "", fmt.Sprintf("Failed to send event message after %d attempts: %s,%v", attempts, err, event.Event), "error")
	return false, err
}

// parseTemplate 通过反射解析 event 持有的结构体的所有字段，将模板中的 {{fieldName}}
// 占位符替换为对应值（字段名小写，如 {{event}}、{{time}}、{{message}}、{{emoji}}）。
// 为兼容旧模板，Clients 字段同时支持 {{client}}（旧）与 {{clients}}（新）两种占位符。
// event 为非结构体（如 map 等）时原样返回模板。
func parseTemplate(messageTemplate string, event any) string {
	eventValue := reflect.ValueOf(event)
	if eventValue.Kind() == reflect.Pointer {
		eventValue = eventValue.Elem()
	}
	if eventValue.Kind() != reflect.Struct {
		return messageTemplate
	}
	eventType := eventValue.Type()
	result := messageTemplate
	for i := 0; i < eventType.NumField(); i++ {
		field := eventType.Field(i)
		placeholder := "{{" + strings.ToLower(field.Name) + "}}"
		value := formatTemplateField(field.Name, eventValue.Field(i))
		result = strings.ReplaceAll(result, placeholder, value)
		if field.Name == "Clients" {
			result = strings.ReplaceAll(result, "{{client}}", value)
		}
	}
	return result
}

// formatTemplateField 将事件字段格式化为模板占位符的值：
// 字符串字段直接取值；any 字段取其实际值格式化；Clients 字段拼接客户端名称
// （无名称时回退为 UUID）；Time 字段按服务器本地时区格式化为 RFC3339；其余类型返回空串。
func formatTemplateField(fieldName string, v reflect.Value) string {
	if v.Kind() == reflect.Interface {
		if v.IsNil() {
			return ""
		}
		return fmt.Sprint(v.Interface())
	}
	switch v.Kind() {
	case reflect.String:
		return v.String()
	case reflect.Slice:
		if fieldName == "Clients" {
			clientNames := make([]string, 0, v.Len())
			for i := 0; i < v.Len(); i++ {
				clientValue := v.Index(i)
				name := clientValue.FieldByName("Name").String()
				if strings.TrimSpace(name) == "" {
					name = clientValue.FieldByName("UUID").String()
				}
				clientNames = append(clientNames, name)
			}
			return strings.Join(clientNames, ", ")
		}
	case reflect.Struct:
		if t, ok := v.Interface().(time.Time); ok {
			return t.In(beijingLocation).Format("2006-01-02 15:04:05")
		}
	}
	return ""
}
