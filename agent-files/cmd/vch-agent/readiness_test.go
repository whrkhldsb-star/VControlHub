package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/update"
)

func updatePolicy() *update.Policy {
	return &update.Policy{Enabled: true, ServiceManager: "windows-task", ServiceName: "test", Channel: "stable",
		PublicKeys: map[string]ed25519.PublicKey{"root": make([]byte, ed25519.PublicKeySize)}, CheckIntervalSeconds: 3600}
}

func TestControlChannelAloneConfirmsUpdateWhenConfigured(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{StateDir: filepath.Join(t.TempDir(), "state"), Control: &config.Control{Token: "vca_control"},
		Files: []config.File{{Token: "vcf_test", Root: t.TempDir()}}, Update: updatePolicy()}
	service := managedAgent(cfg, binary)
	for _, dir := range []string{cfg.StateDir, service.dir} {
		if err := state.EnsurePrivate(dir); err != nil {
			t.Fatal(err)
		}
	}
	// The handover owns the update lock throughout activation.
	lock, err := state.Lock(service.dir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	want := readiness{Binary: binary, Generation: "activation-2"}
	if err := state.WriteJSON(service.activation(), want); err != nil {
		t.Fatal(err)
	}
	filePolls := make(chan struct{}, 10)
	controlReleased := make(chan struct{})
	var release sync.Once
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/agent/v1/files" {
			io.WriteString(w, `{"job":null}`)
			select {
			case filePolls <- struct{}{}:
			default:
			}
			return
		}
		// The control channel stays unanswered: commands and heartbeats are broken.
		select {
		case <-controlReleased:
		case <-ctx.Done():
			return
		}
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"pollAfterMs":5000,"job":null}`)
	}))
	defer server.Close()
	defer release.Do(func() { close(controlReleased) })
	cfg.Hub = server.URL
	done := make(chan error, 1)
	go func() { done <- runChannels(ctx, cfg) }()
	// The second file poll starts only after the first reply was fully handled.
	for range 2 {
		select {
		case <-filePolls:
		case err := <-done:
			t.Fatal("agent stopped", err)
		case <-ctx.Done():
			t.Fatal("file channel did not poll")
		}
	}
	if _, err := os.Stat(service.ready()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a file reply confirmed an agent whose control channel is unanswered", err)
	}
	release.Do(func() { close(controlReleased) })
	if err := waitFor(ctx, func() (bool, error) { return service.confirmed(want) }); err != nil {
		t.Fatal("the control reply did not confirm the activation", err)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestActivationAcceptsOnlyItsOwnGeneration(t *testing.T) {
	base := t.TempDir()
	s := managedAgent(config.Config{StateDir: base, Update: updatePolicy()}, filepath.Join(base, "agent"))
	if err := state.EnsurePrivate(s.dir); err != nil {
		t.Fatal(err)
	}
	want := readiness{Binary: s.binary, Generation: "current"}
	if ok, err := s.confirmed(want); ok || err != nil {
		t.Fatal("confirmed without a report", err)
	}
	for _, tt := range []struct {
		name   string
		report any
		ok     bool
		fails  bool
	}{
		{"bare path from an older process", s.binary, false, false},
		{"stale generation", readiness{Binary: s.binary, Generation: "previous"}, false, false},
		{"other executable", readiness{Binary: filepath.Join(base, "other"), Generation: "current"}, false, true},
		{"this activation", want, true, false},
	} {
		if err := state.WriteJSON(s.ready(), tt.report); err != nil {
			t.Fatal(err)
		}
		ok, err := s.confirmed(want)
		if ok != tt.ok || (err != nil) != tt.fails {
			t.Errorf("%s: confirmed = %v, error = %v", tt.name, ok, err)
		}
	}
}

func TestReadinessReportFollowsTheActivationThatStartedTheProcess(t *testing.T) {
	base := t.TempDir()
	s := managedAgent(config.Config{StateDir: base, Update: updatePolicy()}, filepath.Join(base, "agent"))
	if err := state.EnsurePrivate(s.dir); err != nil {
		t.Fatal(err)
	}
	// An older helper waits for the bare path and writes no activation record.
	if report, ok := s.report().(string); !ok || report != s.binary {
		t.Fatal("older helpers cannot confirm this release", report)
	}
	if err := state.WriteJSON(s.activation(), readiness{Binary: s.binary, Generation: "g-7"}); err != nil {
		t.Fatal(err)
	}
	report, ok := s.report().(readiness)
	if !ok || report != (readiness{Binary: s.binary, Generation: "g-7"}) {
		t.Fatal("report is not bound to the activation", report)
	}
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(s.ready(), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if ok, err := s.confirmed(readiness{Binary: s.binary, Generation: "g-7"}); !ok || err != nil {
		t.Fatal("helper rejected its own activation", err)
	}
}

func TestRecoverUpdateOnlyFinishesAnInterruptedHandover(t *testing.T) {
	private := filepath.Join(t.TempDir(), "private")
	if err := state.EnsurePrivate(private); err != nil {
		t.Fatal(err)
	}
	manager := "systemd"
	if runtime.GOOS == "windows" {
		manager = "windows-task"
	}
	file := filepath.Join(private, "agent.json")
	if err := state.WriteJSON(file, config.Config{
		Version: 2, Hub: "https://hub.example", Control: &config.Control{Token: "vca_control"},
		Update: &update.Policy{Enabled: true, Channel: "stable", ManifestURL: "https://releases.example/manifest.json",
			ServiceName: "vch-agent", ServiceManager: manager, PublicKeys: map[string]ed25519.PublicKey{"root": make([]byte, ed25519.PublicKeySize)}},
	}); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(file, "", false)
	if err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(private, "agent")
	for _, target := range []string{"", "agent"} {
		if err := recoverUpdate(t.Context(), cfg, target); err == nil {
			t.Fatal("accepted a relative executable path", target)
		}
	}
	disabled := cfg
	disabled.Update = nil
	if err := recoverUpdate(t.Context(), disabled, binary); err == nil {
		t.Fatal("recovered without an update policy")
	}
	// Nothing pending: a boot-time run is a no-op that downloads nothing.
	if err := recoverUpdate(t.Context(), cfg, binary); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(cfg.StateDir, "updates")
	if _, err := os.Stat(filepath.Join(dir, "offer.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("recovery queued an update", err)
	}
	// A handover that committed its release only needs its marker cleared.
	if err := state.WriteJSON(filepath.Join(dir, "vch-agent-stable.json"), map[string]int{"sequence": 2}); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, "pending-upgrade.json")
	if err := state.WriteJSON(marker, map[string]any{"binary": binary, "channel": "stable", "sequence": 2, "healthy": map[string]int{"size": 1}}); err != nil {
		t.Fatal(err)
	}
	if err := recoverUpdate(t.Context(), cfg, binary); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("pending handover was not completed", err)
	}
}
