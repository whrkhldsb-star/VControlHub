package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/state"
)

func TestFilePollCannotBlockControl(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	fileStarted := make(chan struct{})
	var once sync.Once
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
			Metrics string        `json:"metricsRaw"`
			Result  *state.Result `json:"result"`
		}
		if json.NewDecoder(r.Body).Decode(&p) != nil {
			t.Error("invalid control payload")
		}
		select {
		case <-fileStarted:
		case <-ctx.Done():
			return
		}
		if p.Result == nil {
			if !strings.Contains(p.Metrics, "===SYS===") {
				t.Error("missing sample")
			}
			io.WriteString(w, `{"pollAfterMs":0,"job":{"id":"test","command":"echo managed","timeoutMs":5000}}`)
			return
		}
		if p.Result.ExitCode != 0 || strings.TrimSpace(p.Result.Stdout) != "managed" {
			t.Error("incorrect command receipt")
		}
		io.WriteString(w, `{"pollAfterMs":5000,"job":null}`)
		cancel()
	}))
	defer server.Close()
	cfg := config.Config{Hub: server.URL, StateDir: filepath.Join(t.TempDir(), "state"), Control: &config.Control{Token: "vca_control"}, Files: []config.File{{Token: "vcf_file", Root: t.TempDir()}}}
	if err := supervise(ctx, cfg); err != nil || ctx.Err() != context.Canceled {
		t.Fatal("supervision", err, ctx.Err())
	}
}
