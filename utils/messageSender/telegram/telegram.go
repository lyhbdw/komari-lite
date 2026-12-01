package telegram

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
)

// Bound each attempt, including response body reads, without changing the global client.
var telegramHTTPClient = &http.Client{Timeout: 15 * time.Second}

type TelegramSender struct {
	Addition
}

func (t *TelegramSender) GetName() string {
	return "telegram"
}

func (t *TelegramSender) GetConfiguration() factory.Configuration {
	return &t.Addition
}

func (t *TelegramSender) Init() error {
	// 初始化逻辑，如果需要的话
	return nil
}

func (t *TelegramSender) Destroy() error {
	// 清理逻辑，如果需要的话
	return nil
}

func (t *TelegramSender) SendTextMessage(message, title string) (sendErr error) {
	// Request errors include the URL; API descriptions may echo it as well.
	// Keep the existing diagnostic text, but never return the configured token.
	defer func() {
		if sendErr != nil && t.Addition.BotToken != "" {
			token := t.Addition.BotToken
			redactor := strings.NewReplacer(token, "[REDACTED]", url.PathEscape(token), "[REDACTED]", url.QueryEscape(token), "[REDACTED]")
			safe := errors.New(redactor.Replace(sendErr.Error()))
			var decision factory.Retryable
			if errors.As(sendErr, &decision) {
				var delay time.Duration
				var after factory.RetryAfter
				if errors.As(sendErr, &after) {
					delay = after.RetryAfter()
				}
				sendErr = &factory.DeliveryError{Err: safe, Temporary: decision.Retryable(), After: delay}
			} else {
				sendErr = safe
			}
		}
	}()
	fullMessage := message
	if title != "" && !strings.Contains(message, title) {
		fullMessage = fmt.Sprintf("<b>%s</b>\n%s", title, message)
	}

	if fullMessage == "" {
		return &factory.DeliveryError{Err: errors.New("message is empty")}
	}

	if strings.TrimSpace(t.Addition.BotToken) == "" || strings.TrimSpace(t.Addition.ChatID) == "" {
		return &factory.DeliveryError{Err: errors.New("telegram bot token and chat ID are required")}
	}
	endpoint := t.Addition.Endpoint + t.Addition.BotToken + "/sendMessage"
	parsed, parseErr := url.Parse(endpoint)
	if parseErr != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return &factory.DeliveryError{Err: fmt.Errorf("invalid Telegram endpoint: %s", endpoint)}
	}

	data := url.Values{}
	data.Set("chat_id", t.Addition.ChatID)
	data.Set("text", fullMessage)
	data.Set("parse_mode", "HTML")

	// Add message_thread_id if provided
	if t.Addition.MessageThreadID != "" {
		data.Set("message_thread_id", t.Addition.MessageThreadID)
	}

	resp, err := telegramHTTPClient.PostForm(endpoint, data)
	if err != nil {
		return &factory.DeliveryError{Err: fmt.Errorf("failed to send message: %v", err), Temporary: true}
	}
	defer resp.Body.Close()

	var result struct {
		Ok          bool   `json:"ok"`
		ErrorCode   int    `json:"error_code"`
		Description string `json:"description"`
		Parameters  struct {
			RetryAfter json.Number `json:"retry_after"`
		} `json:"parameters"`
	}
	decodeErr := json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&result)
	delay := telegramRetryDelay(result.Parameters.RetryAfter)
	// Gateways may expose the same minimum as delta-seconds or an HTTP date.
	headerDelay := strings.TrimSpace(resp.Header.Get("Retry-After"))
	if headerDelay != "" && strings.Trim(headerDelay, "0123456789") == "" {
		if minimum := telegramRetryDelay(json.Number(headerDelay)); minimum > delay {
			delay = minimum
		}
	} else if date, err := http.ParseTime(headerDelay); err == nil {
		if minimum := time.Until(date); minimum > delay {
			delay = minimum
		}
	}
	retryableStatus := func(code int) bool { return code == http.StatusTooManyRequests || (code >= 500 && code < 600) }
	// The HTTP status is authoritative even when a proxy returns malformed JSON
	// or an inconsistent API error_code. Inspect the API code only for HTTP 200.
	if resp.StatusCode != http.StatusOK {
		detail := fmt.Errorf("telegram API returned non-OK status: %d", resp.StatusCode)
		if result.Description != "" {
			detail = fmt.Errorf("telegram API error: %s", result.Description)
		}
		return &factory.DeliveryError{Err: detail, Temporary: retryableStatus(resp.StatusCode), After: delay}
	}
	if decodeErr != nil {
		return &factory.DeliveryError{Err: fmt.Errorf("failed to decode response: %v", decodeErr), Temporary: true, After: delay}
	}
	if !result.Ok {
		return &factory.DeliveryError{Err: fmt.Errorf("telegram API error: %s", result.Description), Temporary: result.ErrorCode == 0 || retryableStatus(result.ErrorCode), After: delay}
	}

	return nil
}

// Saturate rather than overflow a server's large positive delay into a short or
// negative interval. The sender's wait budget will defer these long requests.
func telegramRetryDelay(number json.Number) time.Duration {
	if number == "" || strings.HasPrefix(number.String(), "-") {
		return 0
	}
	const maximum = time.Duration(1<<63 - 1)
	seconds, err := number.Int64()
	if err != nil || seconds > int64(maximum/time.Second) {
		return maximum
	}
	return time.Duration(seconds) * time.Second
}

func init() {
	factory.RegisterMessageSender(func() factory.IMessageSender {
		return &TelegramSender{}
	})
}

// 确保实现了 IMessageSender 接口
var _ factory.IMessageSender = (*TelegramSender)(nil)
