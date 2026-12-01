package jsonrpc

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/lyhbdw/komari-lite/database/clients"
	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/internal/metricstore"
	"github.com/lyhbdw/komari-lite/pkg/metric"
	"github.com/lyhbdw/komari-lite/pkg/rpc"
	"gorm.io/gorm"
)

// Cancel only after admission and successful entity lookup, not in Dispatch.
// All history reads go to a temporary, real SQLite metric store.
func TestStorageLegacyContextAfterAdmission(t *testing.T) {
	for _, kind := range []string{"load-single", "load-all", "ping"} {
		for _, stop := range []string{"cancel", "deadline"} {
			t.Run(kind+"/"+stop, func(t *testing.T) {
				mainDB, store := queryBudgetFixture(t)
				base := time.Now().UTC().Truncate(time.Minute).Add(-2 * time.Minute)
				if err := store.Write(context.Background(), metric.Point{MetricName: metricstore.MetricCPU, EntityID: "audit-node", Timestamp: base.Add(time.Second), Value: 42}); err != nil {
					t.Fatal(err)
				}
				if err := metricstore.WritePingRecord(context.Background(), models.PingRecord{Client: "audit-node", TaskId: 1, Time: base.Add(time.Second), Value: 42}); err != nil {
					t.Fatal(err)
				}
				parent, cancel := context.WithCancel(context.Background())
				wantCode, wantErr := rpc.Cancelled, context.Canceled
				if stop == "deadline" {
					cancel()
					parent, cancel = context.WithTimeout(context.Background(), 30*time.Millisecond)
					wantCode, wantErr = rpc.DeadlineExceeded, context.DeadlineExceeded
				}
				defer cancel()
				ctx := rpc.NewContextWithMeta(parent, &rpc.ContextMeta{Principal: rpc.NewUserPrincipal("synthetic-audit-user")})
				stoppedAfterLookup := false
				if err := mainDB.Callback().Query().After("gorm:query").Register(t.Name(), func(db *gorm.DB) {
					if db.Statement.Table == "clients" && db.Error == nil {
						if stop == "deadline" {
							<-parent.Done()
						} else {
							cancel()
						}
						stoppedAfterLookup = true
					}
				}); err != nil {
					t.Fatal(err)
				}
				defer mainDB.Callback().Query().Remove(t.Name())
				clients.InvalidateClientsCache()
				params := map[string]any{"type": "load", "uuid": "audit-node", "start": base, "end": base.Add(time.Minute)}
				if kind == "load-all" {
					params["uuid"] = ""
				}
				if kind == "ping" {
					params["type"] = "ping"
				}
				result, rpcErr := getRecords(ctx, &rpc.JsonRpcRequest{Params: params})
				if !stoppedAfterLookup || !errors.Is(ctx.Err(), wantErr) {
					t.Fatal("context was not stopped after admitted lookup")
				}
				payload, err := json.Marshal(result)
				if err != nil {
					t.Fatal(err)
				}
				var response struct {
					Count int `json:"count"`
				}
				if err := json.Unmarshal(payload, &response); err != nil {
					t.Fatal(err)
				}
				_, controlErr := metricstore.GetRecordsByClientAndTime(ctx, "audit-node", base, base.Add(time.Minute))
				if !errors.Is(controlErr, wantErr) {
					t.Fatalf("context-aware control=%v want=%v", controlErr, wantErr)
				}
				t.Logf("stopped_after_lookup=%v count=%d rpc_error=%v", stoppedAfterLookup, response.Count, rpcErr)
				if response.Count != 0 || rpcErr == nil || rpcErr.Code != wantCode {
					t.Errorf("history ignored %s: count=%d error=%v", stop, response.Count, rpcErr)
				}
				if len(historyQuerySlots) != 0 {
					t.Fatalf("query admission leaked: %d slots held", len(historyQuerySlots))
				}
				// Both slots must be immediately reusable after cancellation.
				_, releaseA, errA := beginHistoryQuery(context.Background())
				defer releaseA()
				_, releaseB, errB := beginHistoryQuery(context.Background())
				defer releaseB()
				if errA != nil || errB != nil {
					t.Fatalf("query admission not reusable: %v %v", errA, errB)
				}
			})
		}
	}
}
