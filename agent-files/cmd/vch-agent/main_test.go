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
	if err := supervise(ctx, cfg); err != nil || ctx.Err() != context.Canceled {
		t.Fatal("supervision", err, ctx.Err())
	}
	gotVersion, _ := versionSeen.Load().(string)
	if !strings.HasPrefix(gotVersion, "vch-agent/") {
		t.Fatalf("expected vch-agent/ version prefix, got %q", gotVersion)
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

	// Seed an expired tombstone and hold an open handle on it so PruneHistory
	// cannot delete it on Windows (and verify the control channel still polls).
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
	if locked != nil {
		defer locked.Close()
	}

	cfg := config.Config{Hub: server.URL, StateDir: stateDir, Control: &config.Control{Token: "vca_control"}}
	if err := supervise(ctx, cfg); err != nil || ctx.Err() != context.Canceled {
		t.Fatal("supervision", err, ctx.Err())
	}
	if polls.Load() < 2 {
		t.Fatalf("expected control channel to keep polling despite prune lock, got %d", polls.Load())
	}
}
