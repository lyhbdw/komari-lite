package metric

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"
)

type cancelOnThirdErrContext struct {
	context.Context
	cancel context.CancelFunc
	checks int
}

func (c *cancelOnThirdErrContext) Err() error {
	c.checks++
	if c.checks == 3 {
		c.cancel()
	}
	return c.Context.Err()
}

func TestRawEntityIDsChecksContextAfterDirectSampleSearch(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Millisecond)
	prepared := []preparedMetricPoint{{
		metricName: "raw-entity-cancel",
		entityID:   "node-1",
		tagsHash:   "tags-1",
		tagsJSON:   `{"device":"1"}`,
		labelsHash: emptyLabelsHash,
		labelsJSON: "{}",
		timestamp:  now.UnixMilli(),
		value:      1,
	}}
	store := &Store{raw: make(map[rawSeriesKey]*rawSeries)}
	store.writeRawPointsAt(prepared, now)

	base, cancel := context.WithCancel(context.Background())
	defer cancel()
	ctx := &cancelOnThirdErrContext{Context: base, cancel: cancel}
	_, err := store.rawEntityIDs(ctx, Query{
		MetricName: "raw-entity-cancel",
		Start:      now.Add(-time.Second),
		End:        now.Add(time.Second),
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("entity query error = %v, want context.Canceled after direct-sample search", err)
	}
}

func TestRawSeriesIndexTracksDeletionAndPruning(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Millisecond)
	prepared := []preparedMetricPoint{
		{
			metricName: "raw-index-lifecycle",
			entityID:   "node-1",
			tagsHash:   "tags-1",
			tagsJSON:   `{"device":"1"}`,
			labelsHash: emptyLabelsHash,
			labelsJSON: "{}",
			timestamp:  now.Add(-5 * time.Minute).UnixMilli(),
			value:      1,
		},
		{
			metricName: "raw-index-lifecycle",
			entityID:   "node-2",
			tagsHash:   "tags-2",
			tagsJSON:   `{"device":"2"}`,
			labelsHash: emptyLabelsHash,
			labelsJSON: "{}",
			timestamp:  now.Add(-5 * time.Minute).UnixMilli(),
			value:      2,
		},
	}
	store := &Store{raw: make(map[rawSeriesKey]*rawSeries)}
	store.writeRawPointsAt(prepared, now)
	if got := len(store.rawSeriesByMetricEntity); got != 2 {
		t.Fatalf("index groups after writes = %d, want 2", got)
	}

	if _, err := store.deleteRawPoints("raw-index-lifecycle", "node-1", nil); err != nil {
		t.Fatal(err)
	}
	if got := len(store.rawSeriesByMetricEntity); got != 1 {
		t.Fatalf("index groups after targeted deletion = %d, want 1", got)
	}

	if deleted := store.trimRawWindow(now.Add(6 * time.Minute)); deleted != 1 {
		t.Fatalf("pruned samples = %d, want 1", deleted)
	}
	if len(store.raw) != 0 || len(store.rawSeriesByMetricEntity) != 0 {
		t.Fatalf("pruning left raw/index entries: raw=%d index=%d", len(store.raw), len(store.rawSeriesByMetricEntity))
	}
}

func TestQueryRawPointsBatchChecksContextDuringSeriesScan(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Millisecond)
	prepared := make([]preparedMetricPoint, 128)
	for i := range prepared {
		prepared[i] = preparedMetricPoint{
			metricName: "raw-scan-cancel",
			entityID:   fmt.Sprintf("node-%03d", i),
			tagsHash:   fmt.Sprintf("tags-%03d", i),
			tagsJSON:   "{}",
			labelsHash: emptyLabelsHash,
			labelsJSON: "{}",
			timestamp:  now.UnixMilli(),
			value:      float64(i),
		}
	}
	store := &Store{raw: make(map[rawSeriesKey]*rawSeries)}
	store.writeRawPointsAt(prepared, now)

	base, cancel := context.WithCancel(context.Background())
	defer cancel()
	ctx := &cancelOnThirdErrContext{Context: base, cancel: cancel}
	_, err := store.queryRawPointsBatch(ctx, BatchQuery{
		MetricNames: []string{"raw-scan-cancel"},
		Start:       now.Add(-time.Second),
		End:         now.Add(time.Second),
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("query error = %v, want context.Canceled after scan begins", err)
	}
}
