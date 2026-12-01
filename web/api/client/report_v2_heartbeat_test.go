package client

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/lyhbdw/komari-lite/internal/config"
)

// Identify workers by their creator rather than unstable funcN names/line numbers.
func auditHeartbeatWorkers() map[string]string {
	buf := make([]byte, 1<<20)
	n := runtime.Stack(buf, true)
	workers := make(map[string]string)
	for _, block := range strings.Split(string(buf[:n]), "\n\n") {
		if strings.Contains(block, "created by github.com/lyhbdw/komari-lite/web/api/client.WebSocketV2RPC in goroutine") {
			workers[strings.Fields(block)[1]] = block
		}
	}
	return workers
}

func TestAuditWebSocketHeartbeatMustExitWithHandler(t *testing.T) {
	for _, mode := range []string{"peer_disconnect", "read_limit"} {
		t.Run(mode, func(t *testing.T) {
			id, _ := auditClientFixture(t)
			if err := config.Set(config.NotificationEnabledKey, false); err != nil {
				t.Fatal(err)
			}
			baseline := auditHeartbeatWorkers()
			done := make(chan struct{})
			router := gin.New()
			router.GET("/rpc", func(c *gin.Context) {
				defer close(done)
				c.Set("client_uuid", id)
				WebSocketV2RPC(c)
			})
			server := httptest.NewServer(router)
			defer server.Close()
			dialer := websocket.Dialer{HandshakeTimeout: 2 * time.Second}
			conn, _, err := dialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/rpc", http.Header{"Origin": []string{server.URL}})
			if err != nil {
				t.Fatal(err)
			}
			defer func() {
				conn.Close()
				select {
				case <-done:
				case <-time.After(2 * time.Second):
					t.Error("handler cleanup timed out")
				}
			}()
			// A response is a real handler barrier: the ticker worker was launched first.
			conn.SetReadDeadline(time.Now().Add(2 * time.Second))
			if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"jsonrpc":"2.0","method":"barrier","id":"barrier"}`)); err != nil {
				t.Fatal(err)
			}
			if _, _, err := conn.ReadMessage(); err != nil {
				t.Fatal(err)
			}
			active := 0
			for worker := range auditHeartbeatWorkers() {
				if _, old := baseline[worker]; !old {
					active++
				}
			}
			if active == 0 {
				t.Fatal("fixture did not observe a heartbeat worker")
			}
			if mode == "peer_disconnect" {
				conn.Close()
			} else {
				conn.SetWriteDeadline(time.Now().Add(2 * time.Second))
				// Deliberately hit the existing server-side message bound, without changing it.
				_ = conn.WriteMessage(websocket.TextMessage, bytes.Repeat([]byte{'x'}, int(maxAgentBodyBytes)+1))
			}
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("handler did not exit")
			}
			deadline := time.Now().Add(500 * time.Millisecond)
			for {
				var remaining []string
				for worker, block := range auditHeartbeatWorkers() {
					if _, old := baseline[worker]; !old {
						remaining = append(remaining, block)
					}
				}
				if len(remaining) == 0 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("handler returned, stopped ticker still retains heartbeat goroutine:\n%s", strings.Join(remaining, "\n"))
				}
				runtime.Gosched()
			}
		})
	}
}
