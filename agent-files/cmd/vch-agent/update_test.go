package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/update"
)

func TestUpdateHealthFollowsAuthenticatedFilePollAndDrains(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	stateDir := filepath.Join(t.TempDir(), "state")
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		StateDir: stateDir, Files: []config.File{{Token: "vcf_test", Root: t.TempDir()}},
		Update: &update.Policy{Enabled: true, ServiceManager: "windows-task", ServiceName: "test", Channel: "stable",
			PublicKeys: map[string]ed25519.PublicKey{"root": make([]byte, ed25519.PublicKeySize)}, CheckIntervalSeconds: 3600},
	}
	service := managedAgent(cfg, binary)
	if err := state.EnsurePrivate(stateDir); err != nil {
		t.Fatal(err)
	}
	if err := state.EnsurePrivate(service.dir); err != nil {
		t.Fatal(err)
	}
	// The handover owns the update lock throughout activation.
	lock, err := state.Lock(service.dir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer vcf_test" {
			t.Error("missing channel credential")
		}
		if _, err := os.Stat(service.ready()); !os.IsNotExist(err) {
			t.Error("health acknowledged before server response")
		}
		io.WriteString(w, `{"job":null}`)
	}))
	defer server.Close()
	cfg.Hub = server.URL
	done := make(chan error, 1)
	go func() { done <- runChannels(ctx, cfg) }()
	if err := waitFor(ctx, func() (bool, error) {
		raw, err := os.ReadFile(service.ready())
		if os.IsNotExist(err) {
			return false, nil
		}
		var path string
		return json.Unmarshal(raw, &path) == nil && path == binary, err
	}); err != nil {
		t.Fatal("agent did not acknowledge health", err)
	}
	if err := state.WriteJSON(service.drainRequest(), true); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil || ctx.Err() != nil {
		t.Fatal("failed graceful task drain", err, ctx.Err())
	}
	instance, err := state.Lock(stateDir)
	if err != nil {
		t.Fatal("executor still held", err)
	}
	instance.Close()
}

func TestAtomicSwapCanRestorePreviousExecutable(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "agent")
	for _, entry := range []struct{ name, content string }{{binary, "old"}, {binary + ".prev", "old"}, {binary + ".stage", "new"}} {
		if err := os.WriteFile(entry.name, []byte(entry.content), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, step := range []struct{ suffix, want string }{{".stage", "new"}, {".prev", "old"}} {
		if err := replaceBinary(binary+step.suffix, binary); err != nil {
			t.Fatal(err)
		}
		if contents, err := os.ReadFile(binary); err != nil || string(contents) != step.want {
			t.Fatal("unexpected installed bytes", err)
		}
	}
}
