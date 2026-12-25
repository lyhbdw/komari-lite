package utils

import "testing"

// Measure the real empty-schedule reload path without timers or network work.
func BenchmarkPingTaskReloadEmpty(b *testing.B) {
	manager := &PingTaskManager{}
	if err := manager.Reload(nil); err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	for b.Loop() {
		if err := manager.Reload(nil); err != nil {
			b.Fatal(err)
		}
	}
	if len(manager.runners) != 0 {
		b.Fatal("empty reload retained runners")
	}
}
