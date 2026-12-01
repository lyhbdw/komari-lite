package jsonrpc

import (
	"bytes"
	"context"
	"database/sql"
	"runtime"
	"testing"
	"time"

	"github.com/lyhbdw/komari-lite/internal/config"
	"github.com/lyhbdw/komari-lite/pkg/rpc"
)

// Make only this temporary fixture's metadata SELECT do bounded SQLite work.
// This exercises cancellation while metric SQL holds a reader, not merely a
// context already cancelled before SQL or a blocked main-DB client lookup.
func TestStorageLegacyCancellationInterruptsMetricSQL(t *testing.T) {
	for _, kind := range []string{"load-single", "load-all", "ping", "public-ping"} {
		t.Run(kind, func(t *testing.T) {
			_, store := queryBudgetFixture(t)
			path, err := config.GetAs[string]("metric_db_dsn")
			if err != nil {
				t.Fatal(err)
			}
			db, err := sql.Open("sqlite3", path)
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			if _, err := db.Exec("ALTER TABLE metric_definitions RENAME TO metric_definitions_fixture"); err != nil {
				t.Fatal(err)
			}
			defer func() {
				if _, err := db.Exec("DROP VIEW IF EXISTS metric_definitions; ALTER TABLE metric_definitions_fixture RENAME TO metric_definitions"); err != nil {
					t.Error(err)
				}
			}()
			if _, err := db.Exec(`CREATE VIEW metric_definitions AS
SELECT d.* FROM metric_definitions_fixture d CROSS JOIN
(WITH RECURSIVE spin(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM spin WHERE n < 2000000) SELECT sum(n) FROM spin)`); err != nil {
				t.Fatal(err)
			}
			parent, cancel := context.WithCancel(context.Background())
			defer cancel()
			ctx := rpc.NewContextWithMeta(parent, &rpc.ContextMeta{Principal: rpc.NewUserPrincipal("synthetic-audit-user")})
			params := map[string]any{"type": "load", "uuid": "audit-node"}
			if kind == "load-all" {
				params["uuid"] = ""
			}
			if kind == "ping" {
				params["type"] = "ping"
			}
			done := make(chan *rpc.JsonRpcError, 1)
			go func() {
				var rpcErr *rpc.JsonRpcError
				if kind == "public-ping" {
					_, rpcErr = publicGetPingMetricStats(ctx, &rpc.JsonRpcRequest{Params: map[string]any{"entity_id": "audit-node"}})
				} else {
					_, rpcErr = getRecords(ctx, &rpc.JsonRpcRequest{Params: params})
				}
				done <- rpcErr
			}()
			deadline := time.NewTimer(time.Second)
			defer deadline.Stop()
			tick := time.NewTicker(time.Millisecond)
			defer tick.Stop()
			stacks := make([]byte, 128<<10)
			for {
				// InUse alone can mean preparation, before SQLite starts a VM.
				// Wait for the real cgo step: sqlite3_interrupt is otherwise
				// allowed to be a no-op between driver calls.
				n := runtime.Stack(stacks, true)
				if bytes.Contains(stacks[:n], []byte("_Cfunc__sqlite3_step_internal")) {
					break
				}
				select {
				case rpcErr := <-done:
					t.Fatalf("SQL finished before cancellation probe: %v", rpcErr)
				case <-deadline.C:
					cancel()
					<-done
					t.Fatal("metric reader was not acquired")
				case <-tick.C:
				}
			}
			cancel()
			select {
			case rpcErr := <-done:
				if rpcErr == nil || rpcErr.Code != rpc.Cancelled {
					t.Fatalf("in-flight metric SQL ignored cancellation: %v", rpcErr)
				}
			case <-time.After(300 * time.Millisecond):
				<-done // bounded CTE also makes the pre-fix path terminate.
				t.Fatal("metric SQL continued after request cancellation")
			}
			stats := store.DBPoolStats()
			if stats.InUse+stats.ReadPoolInUse != 0 || len(historyQuerySlots) != 0 {
				t.Fatalf("SQL/admission leaked after cancel: pools=%+v slots=%d", stats, len(historyQuerySlots))
			}
		})
	}
}
