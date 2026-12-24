package control

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"vcontrolhub/agent-files/internal/exec"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/supervise"
	"vcontrolhub/agent-files/internal/transport"
)

const (
	offer = `{"pollAfterMs":0,"job":{"id":"job","command":"test","timeoutMs":60000}}`
	idle  = `{"pollAfterMs":5000,"job":null}`
)

func fixture(t *testing.T, respond func(request) (int, string)) (*Runner, context.Context, context.CancelFunc) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p request
		if r.Method != "POST" || r.URL.Path != "/api/agent/v1/poll" || r.Header.Get("Authorization") != "Bearer vca_fixture" || json.NewDecoder(r.Body).Decode(&p) != nil ||
			p.Version != "test" || !slices.Equal(p.Capabilities, append([]string{"metrics", "command"}, exec.Capabilities...)) {
			t.Error("unexpected poll")
		}
		status, body := respond(p)
		w.WriteHeader(status)
		io.WriteString(w, body)
	}))
	t.Cleanup(server.Close)
	s, err := state.Open(t.TempDir(), server.URL, "control", "vca_fixture")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	a := New(server.URL, "vca_fixture", "test", s)
	a.interval = 10 * time.Millisecond
	a.collect = func(context.Context) (string, error) { return "sample", nil }
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	t.Cleanup(cancel)
	return a, ctx, cancel
}

func TestLostAckInvalidAckAndDuplicateDelivery(t *testing.T) {
	var polls, runs atomic.Int32
	a, ctx, _ := fixture(t, func(p request) (int, string) {
		n := polls.Add(1)
		if n == 1 {
			if p.Metrics != "sample" {
				t.Error("missing metrics")
			}
			return 200, offer
		}
		if p.Result == nil || p.Result.JobID != "job" || p.Result.ExitCode != 17 {
			t.Error("missing result")
		} else if n < 5 && (p.Result.Stdout != "once" || p.Result.Stderr != "secret") {
			t.Error("discarded output before acknowledgement")
		} else if n == 5 && (p.Result.Stdout != "" || p.Result.Stderr != "") {
			t.Error("retained output after acknowledgement")
		}
		switch n {
		case 2:
			return 503, ""
		case 3:
			return 200, `{}`
		case 4:
			return 200, offer
		default:
			return 401, ""
		}
	})
	a.run = func(context.Context, string, time.Duration) (exec.Output, error) {
		runs.Add(1)
		return exec.Output{Stdout: "once", Stderr: "secret", ExitCode: 17}, nil
	}
	if err := a.Run(ctx); !errors.Is(err, transport.ErrRevoked) || runs.Load() != 1 || polls.Load() != 5 {
		t.Fatal(err, runs.Load(), polls.Load())
	}
	if result, err := a.store.Recover(); err != nil || result == nil || result.ExitCode != 17 {
		t.Fatal("dropped the receipt the hub refused with the credential", result, err)
	}
}

func TestRefusedResultIsHandedInOnceTheHubAcceptsTheCredentialAgain(t *testing.T) {
	var refused atomic.Bool
	var runs, received atomic.Int32
	var cancel context.CancelFunc
	a, ctx, stop := fixture(t, func(p request) (int, string) {
		switch {
		case p.Result == nil && received.Load() == 0:
			return 200, offer
		case p.Result == nil:
			cancel()
			return 200, idle
		case !refused.Swap(true):
			return 401, ""
		default:
			if p.Result.Stdout != "once" || !p.Stopping {
				t.Error("unexpected receipt", p.Result, p.Stopping)
			}
			received.Add(1)
			return 200, idle
		}
	})
	cancel = stop
	a.run = func(context.Context, string, time.Duration) (exec.Output, error) {
		runs.Add(1)
		return exec.Output{Stdout: "once"}, nil
	}
	if err := a.Run(ctx); !errors.Is(err, transport.ErrRevoked) {
		t.Fatal(err)
	}
	if err := a.Run(ctx); err != nil || received.Load() != 1 || runs.Load() != 1 {
		t.Fatal(err, received.Load(), runs.Load())
	}
}

func TestInterruptedIntentAndRestartReceipt(t *testing.T) {
	for _, terminal := range []bool{false, true} {
		var seen atomic.Bool
		a, ctx, _ := fixture(t, func(p request) (int, string) {
			if seen.Swap(true) {
				return 401, ""
			}
			if terminal {
				if !p.Stopping || p.Result == nil || p.Result.Stdout != "saved" {
					t.Error("recovery must submit the terminal receipt with stopping")
				}
				return 200, `{"pollAfterMs":0,"job":null}`
			}
			if p.Result != nil || !strings.Contains(p.Error, "unknown") {
				t.Error("must preserve unknown outcome")
			}
			return 200, offer
		})
		a.run = func(context.Context, string, time.Duration) (exec.Output, error) {
			t.Error("reran interrupted job")
			return exec.Output{}, nil
		}
		if _, err := a.store.Begin("job"); err != nil {
			t.Fatal(err)
		}
		if terminal {
			if err := a.store.Finish(state.Result{JobID: "job", Stdout: "saved"}); err != nil {
				t.Fatal(err)
			}
		}
		if err := a.Run(ctx); !errors.Is(err, transport.ErrRevoked) {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(a.store.Dir, "pending.json")); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("completed or unknown record still pending", err)
		}
	}
}

func TestHeartbeatCancellationRevocationAndLeaseLoss(t *testing.T) {
	for _, mode := range []string{"cancel", "revoke", "lease"} {
		t.Run(mode, func(t *testing.T) {
			var polls atomic.Int32
			var reaped atomic.Bool
			a, ctx, _ := fixture(t, func(p request) (int, string) {
				if polls.Add(1) == 1 {
					return 200, offer
				}
				if p.Heartbeat == "job" {
					if p.Metrics != "sample" {
						t.Error("missing heartbeat metrics")
					}
					switch mode {
					case "revoke":
						return 401, ""
					case "lease":
						return 429, ""
					default:
						return 200, `{"pollAfterMs":5000,"cancelled":true,"job":null}`
					}
				}
				if mode == "revoke" || !reaped.Load() || p.Result == nil || p.Result.ExitCode != 130 {
					t.Error("invalid cancellation acknowledgement")
				}
				return 401, ""
			})
			a.heartbeat = 30 * time.Millisecond
			a.lease = 400 * time.Millisecond
			a.run = func(ctx context.Context, _ string, _ time.Duration) (exec.Output, error) {
				<-ctx.Done()
				time.Sleep(10 * time.Millisecond)
				reaped.Store(true)
				return exec.Output{ExitCode: 130}, nil
			}
			if err := a.Run(ctx); !errors.Is(err, transport.ErrRevoked) || !reaped.Load() {
				t.Fatal(err)
			}
			if mode == "revoke" && polls.Load() != 2 {
				t.Fatal("transmitted after 401")
			}
		})
	}
}

func TestGracefulShutdownFlush(t *testing.T) {
	var flushed atomic.Bool
	a, ctx, cancel := fixture(t, func(p request) (int, string) {
		if p.Result == nil {
			return 200, offer
		}
		if !p.Stopping || p.Result.ExitCode != 143 {
			t.Error("invalid shutdown receipt")
		}
		flushed.Store(true)
		return 200, idle
	})
	a.run = func(ctx context.Context, _ string, _ time.Duration) (exec.Output, error) {
		cancel()
		<-ctx.Done()
		if !errors.Is(context.Cause(ctx), exec.ErrStopping) {
			t.Error("wrong stop reason")
		}
		return exec.Output{ExitCode: 143}, nil
	}
	if err := a.Run(ctx); err != nil || !flushed.Load() {
		t.Fatal("shutdown failed", err)
	}
	if result, err := a.store.Recover(); err != nil || result != nil {
		t.Fatal("pending after ack", err)
	}
}

func TestUpdateDrainWaitsForDurableCommandReceipt(t *testing.T) {
	var polls atomic.Int32
	a, ctx, cancel := fixture(t, func(p request) (int, string) {
		if polls.Add(1) == 1 {
			return 200, offer
		}
		if p.Result == nil || p.Result.Stdout != "finished" || !p.Stopping {
			t.Error("unexpected claim during drain")
		}
		return 200, idle
	})
	a.Activity = &supervise.Activity{}
	started, finish := make(chan struct{}), make(chan struct{})
	a.run = func(ctx context.Context, _ string, _ time.Duration) (exec.Output, error) {
		close(started)
		select {
		case <-ctx.Done():
			return exec.Output{}, ctx.Err()
		case <-finish:
			return exec.Output{Stdout: "finished"}, nil
		}
	}
	done := make(chan error, 1)
	go func() { done <- a.Run(ctx) }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("command did not start")
	}
	deadline, stop := context.WithTimeout(ctx, 25*time.Millisecond)
	defer stop()
	if err := a.Activity.Drain(deadline); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("drained an active command", err)
	}
	a.Activity.Resume()
	time.AfterFunc(50*time.Millisecond, func() { close(finish) })
	if err := a.Activity.Drain(ctx); err != nil {
		t.Fatal(err)
	}
	defer a.Activity.Resume()
	result, err := a.store.Recover()
	if err != nil || result == nil || result.Stdout != "finished" || polls.Load() != 1 {
		t.Fatal("drain lost the receipt or allowed a new claim", result, err)
	}
	cancel()
	if err := <-done; err != nil || polls.Load() != 2 {
		t.Fatal("did not flush after cancellation", err)
	}
}

func TestHeldAdmissionConfirmsWithoutClaimingAndTakesWorkOnceOpened(t *testing.T) {
	admission := supervise.NewHeldAdmission()
	var stopping, admitted, ran atomic.Int32
	firstAdmitted := make(chan time.Time, 1)
	a, ctx, _ := fixture(t, func(p request) (int, string) {
		if p.Stopping {
			stopping.Add(1)
			// The hub hands a stopping poll no job and asks for the next poll much later.
			return 200, `{"pollAfterMs":30000,"job":null}`
		}
		if admission.Held() {
			t.Error("polled for work while the activation was unconfirmed")
		}
		switch admitted.Add(1) {
		case 1:
			firstAdmitted <- time.Now()
			return 200, offer
		default:
			if p.Result == nil || p.Result.Stdout != "ran" {
				t.Error("missing receipt")
			}
			return 401, ""
		}
	})
	a.Admission = admission
	confirmed := make(chan struct{}, 1)
	a.OnPoll = func() {
		select {
		case confirmed <- struct{}{}:
		default:
		}
	}
	a.run = func(context.Context, string, time.Duration) (exec.Output, error) {
		ran.Add(1)
		return exec.Output{Stdout: "ran"}, nil
	}
	done := make(chan error, 1)
	go func() { done <- a.Run(ctx) }()
	select {
	case <-confirmed:
	case <-ctx.Done():
		t.Fatal("the held runner did not confirm readiness")
	}
	// Between the hub's polls a held runner only looks at its admission.
	time.Sleep(5 * supervise.AdmissionRecheck)
	if stopping.Load() != 1 || admitted.Load() != 0 || ran.Load() != 0 {
		t.Fatal("polled again or took work while held", stopping.Load(), admitted.Load(), ran.Load())
	}
	opened := time.Now()
	admission.Open()
	select {
	case at := <-firstAdmitted:
		// Well inside the 30 seconds the hub asked for, also under the race detector.
		if at.Sub(opened) > 5*time.Second {
			t.Fatal("work admission waited for the hub's poll interval", at.Sub(opened))
		}
	case <-ctx.Done():
		t.Fatal("no poll for work after the admission opened")
	}
	if err := <-done; !errors.Is(err, transport.ErrRevoked) || ran.Load() != 1 || stopping.Load() != 1 {
		t.Fatal(err, ran.Load(), stopping.Load())
	}
}

func TestUnconfirmedTerminationKeepsIntent(t *testing.T) {
	var polls atomic.Int32
	a, ctx, _ := fixture(t, func(p request) (int, string) {
		if polls.Add(1) == 1 {
			return 200, offer
		}
		if p.Heartbeat != "job" || p.Result != nil {
			t.Error("sent a terminal acknowledgement without a confirmed exit")
			return 401, ""
		}
		return 200, `{"pollAfterMs":0,"cancelled":true,"job":null}`
	})
	a.heartbeat = 10 * time.Millisecond
	a.run = func(ctx context.Context, _ string, _ time.Duration) (exec.Output, error) {
		<-ctx.Done()
		return exec.Output{ExitCode: 130}, exec.ErrTerminationUnresolved
	}
	if err := a.Run(ctx); !errors.Is(err, exec.ErrTerminationUnresolved) || polls.Load() != 2 {
		t.Fatal("unresolved termination", err, polls.Load())
	}
	if r, err := a.store.Recover(); !errors.Is(err, state.ErrUnknown) || r != nil {
		t.Fatal("lost intent", r, err)
	}
	if r, err := a.store.Begin("job"); !errors.Is(err, state.ErrUnknown) || r != nil {
		t.Fatal("allowed duplicate execution", r, err)
	}
}

func TestEncodedRequestCeiling(t *testing.T) {
	p := request{Version: strings.Repeat("x", 100), Metrics: strings.Repeat("m", 65000), Error: strings.Repeat("e", 2000), Result: &state.Result{
		JobID: "job", Stdout: strings.Repeat("😀\n<", 1300000), Stderr: strings.Repeat("\n", exec.StderrLimit)}}
	body, err := encode(p)
	if err != nil || len(body) > transport.ControlLimit || !utf8.Valid(body) {
		t.Fatal("size", len(body), err)
	}
	var out request
	if err := json.Unmarshal(body, &out); err != nil || out.Result == nil || out.Result.Stdout == "" || out.Result.Stderr != p.Result.Stderr || len(out.Version) > 64 || len(out.Error) > 1000 || len(out.Metrics) > 64000 {
		t.Fatal("invalid encoded receipt", err)
	}
}
