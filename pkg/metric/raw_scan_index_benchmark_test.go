package metric

import (
	"context"
	"fmt"
	"testing"
	"time"
)

func BenchmarkRawQueryManyIrrelevantSeries(b *testing.B) {
	const irrelevantSeries = 4096
	now := time.Now().UTC().Truncate(time.Millisecond)
	prepared := make([]preparedMetricPoint, irrelevantSeries+1)
	for i := 0; i < irrelevantSeries; i++ {
		prepared[i] = preparedMetricPoint{
			metricName: "unrelated",
			entityID:   fmt.Sprintf("node-%04d", i),
			tagsHash:   fmt.Sprintf("tags-%04d", i),
			tagsJSON:   "{}",
			labelsHash: emptyLabelsHash,
			labelsJSON: "{}",
			timestamp:  now.Add(-30 * time.Second).UnixMilli(),
			value:      float64(i),
		}
	}
	prepared[irrelevantSeries] = preparedMetricPoint{
		metricName: "wanted",
		entityID:   "target",
		tagsHash:   "target-tags",
		tagsJSON:   "{}",
		labelsHash: emptyLabelsHash,
		labelsJSON: "{}",
		timestamp:  now.Add(-30 * time.Second).UnixMilli(),
		value:      1,
	}
	store := &Store{raw: make(map[rawSeriesKey]*rawSeries)}
	store.writeRawPointsAt(prepared, now)
	query := BatchQuery{
		MetricNames: []string{"wanted"},
		EntityIDs:   []string{"target"},
		Start:       now.Add(-time.Minute),
		End:         now,
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		result, err := store.queryRawPointsBatch(context.Background(), query)
		if err != nil {
			b.Fatal(err)
		}
		if got := len(result["wanted"]); got != 1 {
			b.Fatalf("got %d points, want 1", got)
		}
	}
}
