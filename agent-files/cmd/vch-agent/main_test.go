package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/control"
	"vcontrolhub/agent-files/internal/state"
)

func TestFilePollCannotBlockControl(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	fileStarted := make(chan struct{})
	var once, stopOnce sync.Once
	var versionSeen atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get("Authorization")
		if r.URL.Path == "/api/agent/v1/files" {
			if token != "Bearer vcf_file" {
				t.Error("incorrect file credential")
			}
			once.Do(func() { close(fileStarted) })
			<-ctx.Done()
			return
		}
		if token != "Bearer vca_control" {
			t.Error("incorrect control credential")
		}
		var p struct {
			Version string        `json:"version"`
			Metrics string        `json:"metricsRaw"`
			Result  *state.Result `json:"result"`
		}
		if json.NewDecoder(r.Body).Decode(&p) != nil {
			t.Error("invalid control payload")
		}
		if p.Version != "" {
			versionSeen.Store(p.Version)
		}
		select {
		case <-fileStarted:
		case <-ctx.Done():
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"pollAfterMs":5000,"job":null}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if p.Result == nil {
			if !strings.Contains(p.Metrics, "===SYS===") {
				t.Error("missing sample")
			}
			_, _ = io.WriteString(w, `{"pollAfterMs":0,"job":{"id":"test","command":"echo managed","timeoutMs":5000}}`)
			return
		}
		if p.Result.ExitCode != 0 || strings.TrimSpace(p.Result.Stdout) != "managed" {
			t.Error("incorrect command receipt")
		}
		_, _ = io.WriteString(w, `{"pollAfterMs":5000,"job":null}`)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		// Cancel after the response has been flushed so the runner acknowledges
		// the receipt cleanly without racing a shutdown retry against an empty reply.
		stopOnce.Do(func() { time.AfterFunc(25*time.Millisecond, cancel) })
	}))
	defer server.Close()
	cfg := config.Config{Hub: server.URL, StateDir: filepath.Join(t.TempDir(), "state"), Control: &config.Control{Token: "vca_control"}, Files: []config.File{{Token: "vcf_file", Root: t.TempDir()}}}
	if err := runChannels(ctx, cfg); err != nil || ctx.Err() != context.Canceled {
		t.Fatal("supervision", err, ctx.Err())
	}
	gotVersion, _ := versionSeen.Load().(string)
	if !strings.HasPrefix(gotVersion, "vch-agent/") {
		t.Fatalf("expected vch-agent/ version prefix, got %q", gotVersion)
	}
}

func TestMissingShareRetriesWhileControlAndHealthySharePoll(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	seen := make(chan string, 10)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case seen <- r.Header.Get("Authorization"):
		case <-ctx.Done():
		}
		io.WriteString(w, `{"pollAfterMs":1000,"job":null}`)
	}))
	defer server.Close()
	private := filepath.Join(t.TempDir(), "private")
	if err := state.EnsurePrivate(private); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(t.TempDir(), "offline")
	file := filepath.Join(private, "agent.json")
	if err := state.WriteJSON(file, config.Config{
		Version: 2, Hub: server.URL, Control: &config.Control{Token: "vca_control"},
		Files: []config.File{{Token: "vcf_missing", Root: missing, Writable: true}, {Token: "vcf_ready", Root: t.TempDir()}},
	}); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(file, "", true)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- runChannels(ctx, cfg) }()
	polled := make(map[string]bool)
	waitForPoll := func() {
		t.Helper()
		select {
		case token := <-seen:
			polled[token] = true
		case err := <-done:
			t.Fatal("agent stopped", err)
		case <-ctx.Done():
			t.Fatal("missing channel polls", polled)
		}
	}
	for !polled["Bearer vca_control"] || !polled["Bearer vcf_ready"] {
		waitForPoll()
	}
	if _, err := os.Stat(missing); !os.IsNotExist(err) || polled["Bearer vcf_missing"] {
		t.Fatal("agent created or used an offline mount", err)
	}
	if err := os.Mkdir(missing, 0700); err != nil {
		t.Fatal(err)
	}
	for !polled["Bearer vcf_missing"] {
		waitForPoll()
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestControlChannelSurvivesTransientPruneLock(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	stateDir := filepath.Join(t.TempDir(), "state")
	var polls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"pollAfterMs":1000,"job":null}`)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		if polls.Add(1) >= 2 {
			time.AfterFunc(25*time.Millisecond, cancel)
		}
	}))
	defer server.Close()

	// Seed an expired tombstone, then reopen the store to reload its timestamp.
	if err := state.EnsurePrivate(stateDir); err != nil {
		t.Fatal(err)
	}
	store, err := state.Open(stateDir, server.URL, "control", "vca_control")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Begin("old-job"); err != nil {
		t.Fatal(err)
	}
	if err := store.Finish(state.Result{JobID: "old-job", ExitCode: 0}); err != nil {
		t.Fatal(err)
	}
	if err := store.Ack("old-job"); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(store.Dir)
	if err != nil {
		t.Fatal(err)
	}
	var locked *os.File
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "job-") {
			p := filepath.Join(store.Dir, entry.Name())
			expired := `{"jobId":"old-job","exitCode":0,"acknowledgedAt":"2020-01-01T00:00:00Z"}`
			if err := os.WriteFile(p, []byte(expired), 0600); err != nil {
				t.Fatal(err)
			}
			locked, err = os.OpenFile(p, os.O_RDONLY, 0)
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	store.Close()
	if locked == nil {
		t.Fatal("missing expired receipt")
	}
	defer locked.Close()
	store, err = state.Open(stateDir, server.URL, "control", "vca_control")
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	attempts := 0
	store.RemoveHistory = func(path string) error {
		attempts++
		if attempts <= 2 {
			return os.ErrPermission
		}
		if err := locked.Close(); err != nil {
			return err
		}
		return state.Remove(path)
	}
	runner := control.New(server.URL, "vca_control", reportedVersion(), store)
	if err := runner.Run(ctx); err != nil || ctx.Err() != context.Canceled {
		t.Fatal(err, ctx.Err())
	}
	if _, err := os.Stat(locked.Name()); attempts != 3 || !os.IsNotExist(err) {
		t.Fatalf("prune attempts=%d, receipt stat=%v", attempts, err)
	}
	if polls.Load() < 2 {
		t.Fatalf("expected control channel to keep polling despite prune lock, got %d", polls.Load())
	}
}
