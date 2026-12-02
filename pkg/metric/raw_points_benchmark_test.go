package metric

import (
	"context"
	"testing"
	"time"
)

func BenchmarkCompressedRawNarrowWindow(b *testing.B) {
	const sampleCount = 54000
	const step = 10 * time.Millisecond
	base := time.Now().UTC().Add(-9 * time.Minute).Truncate(time.Millisecond)
	samples := make([]rawSample, sampleCount)
	for i := range samples {
		samples[i] = rawSample{timestamp: base.Add(time.Duration(i) * step).UnixMilli(), value: float64(i)}
	}
	compressed := newCompressedRawSamples(sampleCount * 10)
	compressed.append(samples)
	series := &rawSeries{tagsJSON: "{}", labelsJSON: []string{"{}"}, compressed: compressed}
	key := rawSeriesKey{metricName: "bench", entityID: "node", tagsHash: emptyLabelsHash}
	store := &Store{raw: map[rawSeriesKey]*rawSeries{key: series}}
	query := BatchQuery{
		MetricNames: []string{"bench"},
		EntityIDs:   []string{"node"},
		Start:       base.Add(time.Duration(sampleCount-500) * step),
		End:         base.Add(time.Duration(sampleCount-1) * step),
		Order:       OrderAsc,
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		result, err := store.queryRawPointsBatch(context.Background(), query)
		if err != nil {
			b.Fatal(err)
		}
		if got := len(result["bench"]); got != 500 {
			b.Fatalf("got %d points, want 500", got)
		}
	}
}
