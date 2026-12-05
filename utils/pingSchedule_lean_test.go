package utils

import (
	"testing"

	"github.com/lyhbdw/komari-lite/database/models"
)

func TestPingTaskReloadEmptyAllocationBudget(t *testing.T) {
	manager := &PingTaskManager{}
	if err := manager.Reload(nil); err != nil {
		t.Fatal(err)
	}
	allocations := testing.AllocsPerRun(100, func() {
		if err := manager.Reload(nil); err != nil {
			panic(err)
		}
	})
	// An empty reload needs only the replacement runners map.
	if allocations > 1 {
		t.Fatalf("empty reload allocated %.0f objects, want at most 1", allocations)
	}
}

func TestPingTaskReloadReplacesIntervalsAndPreservesGate(t *testing.T) {
	manager := &PingTaskManager{}
	t.Cleanup(func() {
		if err := manager.Reload(nil); err != nil {
			t.Error(err)
		}
	})
	if err := manager.Reload([]models.PingTask{
		{Id: 1, Interval: 3600},
		{Id: 2, Interval: 3600},
		{Id: 3, Interval: 7200},
		{Id: 4, Interval: 0},
		{Id: 5, Interval: -1},
	}); err != nil {
		t.Fatal(err)
	}
	if len(manager.runners) != 2 || manager.runners[3600] == nil || manager.runners[7200] == nil {
		t.Fatal("reload did not group the positive intervals")
	}
	gate := manager.gates[3600]
	if gate == nil {
		t.Fatal("reload did not create an overlap gate")
	}
	if err := manager.Reload([]models.PingTask{{Id: 6, Interval: 3600}}); err != nil {
		t.Fatal(err)
	}
	if len(manager.runners) != 1 || manager.runners[3600] == nil {
		t.Fatal("reload retained a removed interval or lost the replacement")
	}
	if manager.gates[3600] != gate {
		t.Fatal("reload replaced the overlap gate for a still-active interval")
	}
	if err := manager.Reload(nil); err != nil {
		t.Fatal(err)
	}
	if len(manager.runners) != 0 {
		t.Fatal("empty reload retained interval runners")
	}
}
