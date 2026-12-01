package metric

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sqlite3 "github.com/mattn/go-sqlite3"
)

type storageAuditConnector struct {
	drv              *sqlite3.SQLiteDriver
	armed            atomic.Bool
	dictionaryClosed chan struct{}
}

func (c *storageAuditConnector) Connect(context.Context) (driver.Conn, error) {
	raw, err := c.drv.Open(":memory:")
	if err != nil {
		return nil, err
	}
	return &storageAuditConn{Conn: raw, probe: c}, nil
}
func (c *storageAuditConnector) Driver() driver.Driver { return c.drv }

type storageAuditConn struct {
	driver.Conn
	probe *storageAuditConnector
}

func (c *storageAuditConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	return c.Conn.(driver.ExecerContext).ExecContext(ctx, q, args)
}
func (c *storageAuditConn) QueryContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	rows, err := c.Conn.(driver.QueryerContext).QueryContext(ctx, q, args)
	if err != nil {
		return nil, err
	}
	if strings.Contains(q, "SELECT s.id, s.metric_name, s.entity_id") && c.probe.armed.CompareAndSwap(true, false) {
		return &storageAuditRows{Rows: rows, closed: c.probe.dictionaryClosed}, nil
	}
	return rows, nil
}

type storageAuditRows struct {
	driver.Rows
	closed chan struct{}
}

func (r *storageAuditRows) Close() error { err := r.Rows.Close(); close(r.closed); return err }

// Both real SQLite I/O and actual Store methods execute; only scheduling is controlled.
func TestStorageAuditFirstSeriesFlushView(t *testing.T) {
	ctx := context.Background()
	connector := &storageAuditConnector{drv: &sqlite3.SQLiteDriver{}, dictionaryClosed: make(chan struct{})}
	db := sql.OpenDB(connector)
	defer db.Close()
	policy := RollupPolicy{Tiers: []RollupTier{{Interval: time.Minute, Retention: time.Hour}}, Compression: 30}
	s, err := Open(ctx, SQLite("", WithDB(db), WithMaxOpenConns(1), WithRollupPolicy(policy)))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err = s.CreateMetric(ctx, Definition{Name: "audit.cpu", RetentionDays: 1}); err != nil {
		t.Fatal(err)
	}
	base := time.Now().UTC().Truncate(time.Minute)
	if err = s.Write(ctx, Point{MetricName: "audit.cpu", EntityID: "new-node", Timestamp: base, Value: 42}); err != nil {
		t.Fatal(err)
	}
	q := AggregateQuery{Query: Query{MetricName: "audit.cpu", EntityID: "new-node", Start: base, End: base.Add(59 * time.Second)}, Aggregation: AggAvg, Interval: time.Minute, PreserveSeries: true}
	// Pause the query at its existing view lock, after dictionary enumeration.
	s.rollupViewMu.Lock()
	locked := true
	defer func() {
		if locked {
			s.rollupViewMu.Unlock()
		}
	}()
	connector.armed.Store(true)
	type result struct {
		points []AggregatePoint
		err    error
	}
	done := make(chan result, 1)
	go func() { points, e := s.Series(ctx, q, base.Add(30*time.Second)); done <- result{points, e} }()
	select {
	case <-connector.dictionaryClosed:
	case <-time.After(100 * time.Millisecond): /* Correct locking blocks dictionary reads until this writer releases its view lock. */
	}
	written, err := s.flushClosedHotRollupsUnderView(ctx, base.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	s.rollupViewMu.Unlock()
	locked = false
	var first result
	select {
	case first = <-done:
	case <-time.After(time.Second):
		t.Fatal("query did not return")
	}
	after, err := s.Series(ctx, q, base.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("persisted=%d interleaved_points=%d repeat_points=%d repeat_value=%v", written, len(first.points), len(after), func() any {
		if len(after) > 0 {
			return after[0].Value
		}
		return nil
	}())
	if first.err != nil {
		t.Fatal(first.err)
	}
	if len(after) != 1 || after[0].Value != 42 {
		t.Fatalf("control query invalid: %+v", after)
	}
	if len(first.points) != 1 || first.points[0].Value != 42 {
		t.Fatalf("first-series flush split the view: got %+v, want one point with value 42", first.points)
	}
}
