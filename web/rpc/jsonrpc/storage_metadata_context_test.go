package jsonrpc

import (
	"context"
	"testing"
	"time"

	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/tasks"
	"github.com/lyhbdw/komari-lite/pkg/rpc"
	"gorm.io/gorm"
)

func TestStoragePingTaskLookupKeepsRequestContext(t *testing.T) {
	for _, method := range []string{"common", "public"} {
		t.Run(method, func(t *testing.T) {
			mainDB, _ := queryBudgetFixture(t)
			tasks.InvalidatePingTasksCache()
			t.Cleanup(tasks.InvalidatePingTasksCache)
			parent, cancel := context.WithCancel(context.Background())
			defer cancel()
			ctx := rpc.NewContextWithMeta(parent, &rpc.ContextMeta{Principal: rpc.NewUserPrincipal("synthetic-audit-user")})
			var lookupContext context.Context
			if err := mainDB.Callback().Query().Before("gorm:query").Register(t.Name(), func(db *gorm.DB) {
				if db.Statement.Table == "ping_tasks" {
					lookupContext = db.Statement.Context
					cancel()
				}
			}); err != nil {
				t.Fatal(err)
			}
			var rpcErr *rpc.JsonRpcError
			if method == "common" {
				_, rpcErr = getRecords(ctx, &rpc.JsonRpcRequest{Params: map[string]any{"type": "ping", "uuid": "audit-node"}})
			} else {
				_, rpcErr = publicGetPingMetricStats(ctx, &rpc.JsonRpcRequest{Params: map[string]any{"entity_id": "audit-node"}})
			}
			if lookupContext == nil {
				t.Fatal("task metadata lookup was not reached")
			}
			if lookupContext.Err() != context.Canceled {
				t.Errorf("task SQL lost request context: %v", lookupContext.Err())
			}
			if rpcErr == nil || rpcErr.Code != rpc.Cancelled {
				t.Errorf("task cancellation not mapped: %v", rpcErr)
			}
			if len(historyQuerySlots) != 0 {
				t.Fatal("task lookup leaked query admission")
			}
		})
	}
}

func TestStorageGuestLookupDeadlineReleasesAdmission(t *testing.T) {
	mainDB, _ := queryBudgetFixture(t)
	clients.InvalidateClientsCache()
	sqlDB, err := mainDB.DB()
	if err != nil {
		t.Fatal(err)
	}
	conn, err := sqlDB.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	done := make(chan *rpc.JsonRpcError, 1)
	go func() {
		_, rpcErr := getRecords(ctx, &rpc.JsonRpcRequest{Params: map[string]any{"type": "load", "uuid": "audit-node"}})
		done <- rpcErr
	}()
	select {
	case rpcErr := <-done:
		if rpcErr == nil || rpcErr.Code != rpc.DeadlineExceeded {
			t.Fatalf("guest lookup deadline not mapped: %v", rpcErr)
		}
	case <-time.After(300 * time.Millisecond):
		conn.Close()
		<-done
		t.Fatal("guest hidden-node lookup ignored request deadline")
	}
	if len(historyQuerySlots) != 0 {
		t.Fatal("guest lookup leaked query admission")
	}
}
