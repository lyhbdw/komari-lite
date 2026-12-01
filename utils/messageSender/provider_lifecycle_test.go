package messageSender

import (
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lyhbdw/komari-lite/database/dbcore"
	"github.com/lyhbdw/komari-lite/database/models"
	"github.com/lyhbdw/komari-lite/internal/config"
	"github.com/lyhbdw/komari-lite/utils/messageSender/factory"
)

type lifecycleTestProvider struct {
	name     string
	initErr  error
	init     func() error
	send     func() error
	destroy  func() error
	destroys atomic.Int32
	calls    atomic.Int32
}

func (p *lifecycleTestProvider) GetName() string                         { return p.name }
func (p *lifecycleTestProvider) GetConfiguration() factory.Configuration { return &struct{}{} }
func (p *lifecycleTestProvider) Init() error {
	if p.init != nil {
		return p.init()
	}
	return p.initErr
}
func (p *lifecycleTestProvider) Destroy() error {
	p.destroys.Add(1)
	if p.destroy != nil {
		return p.destroy()
	}
	return nil
}
func (p *lifecycleTestProvider) SendTextMessage(string, string) error {
	p.calls.Add(1)
	if p.send != nil {
		return p.send()
	}
	return nil
}

type lifecycleEventProvider struct{ *lifecycleTestProvider }

func (p *lifecycleEventProvider) SendEvent(models.EventMessage) error {
	return p.SendTextMessage("", "")
}

func lifecycleConfig(t *testing.T) {
	t.Helper()
	_ = Shutdown()
	db := dbcore.OpenTestDB(t)
	dbcore.SwapInstance(t, db)
	if err := db.AutoMigrate(&models.Log{}); err != nil {
		t.Fatal(err)
	}
	if err := config.SetDb(db); err != nil {
		t.Fatal(err)
	}
	if err := config.SetMany(map[string]any{config.NotificationEnabledKey: true, config.NotificationTemplateKey: "{{message}}"}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = Shutdown() })
}
func lifecycleWait[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(3 * time.Second):
		t.Fatal("lifecycle operation blocked behind provider I/O")
		var zero T
		return zero
	}
}
func lifecycleInstall(t *testing.T, p factory.IMessageSender) {
	t.Helper()
	factory.RegisterMessageSender(func() factory.IMessageSender { return p })
	if err := LoadProvider(p.GetName(), "{}"); err != nil {
		t.Fatal(err)
	}
}

func TestLoadProviderKeepsActiveProviderWhenInitFails(t *testing.T) {
	_ = Shutdown()
	t.Cleanup(func() { _ = Shutdown() })
	old := &lifecycleTestProvider{name: "lifecycle-old-provider"}
	initErr := errors.New("deterministic init failure")
	candidate := &lifecycleTestProvider{name: "lifecycle-bad-provider", initErr: initErr}
	factory.RegisterMessageSender(func() factory.IMessageSender { return old })
	factory.RegisterMessageSender(func() factory.IMessageSender { return candidate })
	if err := LoadProvider(old.name, "{}"); err != nil {
		t.Fatal(err)
	}
	err := LoadProvider(candidate.name, "{}")
	if !errors.Is(err, initErr) || CurrentProvider() != old || old.destroys.Load() != 0 || candidate.destroys.Load() != 1 {
		t.Fatalf("Init failure must retain old and destroy failed candidate once: err=%v activeOld=%v oldDestroyed=%d candidateDestroyed=%d", err, CurrentProvider() == old, old.destroys.Load(), candidate.destroys.Load())
	}
}

func TestSendEventUsesOneProviderSnapshotDuringSwap(t *testing.T) {
	for _, eventAPI := range []bool{false, true} {
		name := "text"
		if eventAPI {
			name = "event"
		}
		t.Run(name, func(t *testing.T) {
			lifecycleConfig(t)
			entered, release := make(chan struct{}), make(chan struct{})
			var releaseOnce sync.Once
			unblock := func() { releaseOnce.Do(func() { close(release) }) }
			defer unblock()
			first := &lifecycleTestProvider{name: "snapshot-first-" + name}
			first.send = func() error {
				if first.calls.Load() == 1 {
					close(entered)
					<-release
					return errors.New("fixture retry after replacement")
				}
				return nil
			}
			second := &lifecycleTestProvider{name: "snapshot-second-" + name}
			var active factory.IMessageSender = first
			if eventAPI {
				active = &lifecycleEventProvider{first}
			}
			lifecycleInstall(t, active)
			factory.RegisterMessageSender(func() factory.IMessageSender { return second })
			done := make(chan error, 1)
			go func() { done <- SendEvent(models.EventMessage{Event: "first", Message: "fixture"}) }()
			lifecycleWait(t, entered)
			swapped := make(chan error, 1)
			go func() { swapped <- LoadProvider(second.name, "{}") }()
			if err := lifecycleWait(t, swapped); err != nil {
				t.Fatal(err)
			}
			earlyDestroy := first.destroys.Load()
			unrelated := make(chan error, 1)
			go func() { unrelated <- SendEvent(models.EventMessage{Event: "second"}) }()
			if err := lifecycleWait(t, unrelated); err != nil {
				t.Fatal(err)
			}
			unblock()
			if err := lifecycleWait(t, done); err != nil {
				t.Fatal(err)
			}
			if earlyDestroy != 0 || first.destroys.Load() != 1 || first.calls.Load() != 2 || second.calls.Load() != 1 {
				t.Fatalf("swap must pin retries, preserve unrelated progress and defer one Destroy: early=%d destroyed=%d firstCalls=%d secondCalls=%d", earlyDestroy, first.destroys.Load(), first.calls.Load(), second.calls.Load())
			}
		})
	}
}
func TestShutdownDefersDestroyUntilAllInflightSendsFinish(t *testing.T) {
	lifecycleConfig(t)
	entered := make(chan struct{}, 2)
	release := []chan struct{}{make(chan struct{}), make(chan struct{})}
	var once [2]sync.Once
	unblock := func(i int) { once[i].Do(func() { close(release[i]) }) }
	defer unblock(0)
	defer unblock(1)
	p := &lifecycleTestProvider{name: "shutdown-inflight"}
	var next atomic.Int32
	p.send = func() error {
		i := int(next.Add(1)) - 1
		entered <- struct{}{}
		<-release[i]
		return nil
	}
	lifecycleInstall(t, &lifecycleEventProvider{p})
	done := []chan error{make(chan error, 1), make(chan error, 1)}
	for i := range done {
		go func(i int) { done[i] <- SendEvent(models.EventMessage{Event: i}) }(i)
		lifecycleWait(t, entered)
	}
	if err := Shutdown(); err != nil {
		t.Fatal(err)
	}
	if CurrentProvider() != nil {
		t.Fatal("Shutdown must unpublish provider")
	}
	if err := SendEvent(models.EventMessage{}); err == nil {
		t.Fatal("send after Shutdown must fail without panic")
	}
	early := p.destroys.Load()
	unblock(0)
	if err := lifecycleWait(t, done[0]); err != nil {
		t.Fatal(err)
	}
	between := p.destroys.Load()
	unblock(1)
	if err := lifecycleWait(t, done[1]); err != nil {
		t.Fatal(err)
	}
	_ = Shutdown()
	if early != 0 || between != 0 || p.destroys.Load() != 1 {
		t.Fatalf("Shutdown must defer exactly one Destroy until last lease: early=%d between=%d final=%d", early, between, p.destroys.Load())
	}
}
func TestLoadProviderCleansMalformedCandidate(t *testing.T) {
	_ = Shutdown()
	t.Cleanup(func() { _ = Shutdown() })
	old := &lifecycleTestProvider{name: "config-old"}
	bad := &lifecycleTestProvider{name: "config-bad"}
	lifecycleInstall(t, old)
	factory.RegisterMessageSender(func() factory.IMessageSender { return bad })
	if err := LoadProvider(bad.name, "{"); err == nil || CurrentProvider() != old || bad.destroys.Load() != 1 || old.destroys.Load() != 0 {
		t.Fatalf("malformed candidate must be cleaned without replacing active: err=%v activeOld=%v badDestroyed=%d oldDestroyed=%d", err, CurrentProvider() == old, bad.destroys.Load(), old.destroys.Load())
	}
}

// These guards also catch a tempting fix that holds mu over Init/Destroy.
func TestProviderLifecycleIODoesNotBlockUnrelatedSends(t *testing.T) {
	for _, stage := range []string{"init", "destroy"} {
		t.Run(stage, func(t *testing.T) {
			lifecycleConfig(t)
			entered, release := make(chan struct{}), make(chan struct{})
			var once sync.Once
			unblock := func() { once.Do(func() { close(release) }) }
			defer unblock()
			old := &lifecycleTestProvider{name: "io-old-" + stage}
			next := &lifecycleTestProvider{name: "io-next-" + stage}
			block := func() error { close(entered); <-release; return nil }
			if stage == "init" {
				next.init = block
			} else {
				old.destroy = block
			}
			lifecycleInstall(t, old)
			factory.RegisterMessageSender(func() factory.IMessageSender { return next })
			loaded := make(chan error, 1)
			go func() { loaded <- LoadProvider(next.name, "{}") }()
			lifecycleWait(t, entered)
			sent := make(chan error, 1)
			go func() { sent <- SendEvent(models.EventMessage{}) }()
			if err := lifecycleWait(t, sent); err != nil {
				t.Fatal(err)
			}
			if stage == "init" && (old.calls.Load() != 1 || CurrentProvider() != old) {
				t.Fatal("old provider unavailable during candidate Init")
			}
			if stage == "destroy" && (next.calls.Load() != 1 || CurrentProvider() != next) {
				t.Fatal("new provider unavailable during old Destroy")
			}
			unblock()
			if err := lifecycleWait(t, loaded); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestProviderLeaseReleasedOnEarlyReturnAndPanic(t *testing.T) {
	for _, path := range []string{"disabled", "config-error", "panic"} {
		t.Run(path, func(t *testing.T) {
			lifecycleConfig(t)
			p := &lifecycleTestProvider{name: "lease-release-" + path}
			lifecycleInstall(t, p)
			switch path {
			case "disabled":
				if err := config.Set(config.NotificationEnabledKey, false); err != nil {
					t.Fatal(err)
				}
				if err := SendEvent(models.EventMessage{}); err != nil {
					t.Fatal(err)
				}
			case "config-error":
				db := dbcore.GetDBInstance()
				if err := db.Migrator().DropTable(&config.ConfigItem{}); err != nil {
					t.Fatal(err)
				}
				if err := SendEvent(models.EventMessage{}); err == nil {
					t.Fatal("expected config read error")
				}
			case "panic":
				p.send = func() error { _ = Shutdown(); panic("fixture provider panic") }
				func() {
					defer func() {
						if recover() == nil {
							t.Error("provider panic was not exercised")
						}
					}()
					_ = SendEvent(models.EventMessage{})
				}()
			}
			_ = Shutdown()
			if p.destroys.Load() != 1 {
				t.Fatalf("lease leaked on %s: destroyed=%d", path, p.destroys.Load())
			}
		})
	}
}

func TestShutdownReturnsIdleDestroyErrorOnce(t *testing.T) {
	_ = Shutdown()
	expected := errors.New("fixture destroy error")
	p := &lifecycleTestProvider{name: "shutdown-idle", destroy: func() error { return expected }}
	lifecycleInstall(t, p)
	if err := Shutdown(); !errors.Is(err, expected) {
		t.Fatalf("lost idle cleanup error: %v", err)
	}
	if err := Shutdown(); err != nil || CurrentProvider() != nil || p.destroys.Load() != 1 {
		t.Fatalf("Shutdown not idempotent: err=%v destroyed=%d", err, p.destroys.Load())
	}
}
