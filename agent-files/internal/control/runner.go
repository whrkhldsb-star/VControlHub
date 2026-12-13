// Package control supervises the authenticated management channel.
package control

import (
	"context"
	"errors"
	"log"
	"net/http"
	"time"

	"vcontrolhub/agent-files/internal/exec"
	"vcontrolhub/agent-files/internal/metrics"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/supervise"
	"vcontrolhub/agent-files/internal/transport"
)

type Runner struct {
	OnPoll   func()
	Activity *supervise.Activity
	// Admission, while held, keeps every poll a stopping poll: the hub hands
	// out no job, and the first authenticated reply still confirms readiness.
	Admission                  *supervise.Admission
	hub, token, version        string
	store                      *state.Store
	client                     *http.Client
	heartbeat, lease, interval time.Duration
	metricsDue                 time.Time
	collecting                 chan sample
	collect                    func(context.Context) (string, error)
	run                        func(context.Context, string, time.Duration) (exec.Output, error)
}

func New(hub, token, version string, store *state.Store) *Runner {
	return &Runner{hub: hub, token: token, version: version, store: store,
		client: transport.Client(25 * time.Second), heartbeat: 20 * time.Second, lease: 30 * time.Second, interval: time.Minute,
		collect: metrics.Collect, run: exec.Run}
}

type sample struct {
	raw string
	err error
}

// A stalled filesystem must not consume the heartbeat's lease margin. Keep
// at most one collector in flight, even if an OS call outlives its context.
func (a *Runner) includeMetrics(ctx context.Context, p *request) {
	if time.Now().Before(a.metricsDue) {
		return
	}
	a.metricsDue = time.Now().Add(a.interval)
	bounded, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if a.collecting == nil {
		ch := make(chan sample, 1)
		a.collecting = ch
		go func() {
			raw, err := a.collect(bounded)
			ch <- sample{raw, err}
		}()
	}
	select {
	case m := <-a.collecting:
		a.collecting = nil
		if m.err == nil {
			p.Metrics = m.raw
			return
		}
	case <-bounded.Done():
	}
	p.Error = "metrics collection failed"
}

func (a *Runner) Run(ctx context.Context) error {
	err := a.loop(ctx)
	if errors.Is(err, transport.ErrRevoked) {
		return errors.Join(err, a.store.Quarantine())
	}
	return err
}

func (a *Runner) loop(ctx context.Context) error {
	pending, err := a.store.Recover()
	var problem string
	if errors.Is(err, state.ErrUnknown) {
		problem = state.ErrUnknown.Error()
	} else if err != nil {
		return err
	}
	recovering := pending != nil
	var retry transport.Backoff
	var warning transport.Warning
	// While the admission is held, the hub is polled at the interval it asks
	// for, and the admission in between, so work starts as soon as it opens.
	var heldPollDue time.Time
	err = a.Activity.Poll(ctx, func() (time.Duration, error) {
		held := a.Admission.Held()
		if held && time.Now().Before(heldPollDue) {
			return supervise.AdmissionRecheck, nil
		}
		// A locked tombstone stays queued for retry on the next poll.
		a.store.PruneHistory(time.Now())
		response, err := a.poll(ctx, request{Result: pending, Stopping: recovering || held, Error: problem})
		if errors.Is(err, transport.ErrRevoked) {
			return 0, err
		}
		if err != nil {
			if ctx.Err() != nil {
				return 0, nil
			}
			reason := transport.PollFailure(a.hub, err)
			if warning.Due(reason) {
				log.Print("control poll failed: ", reason)
			}
			return retry.Next(err), nil
		}
		retry.Reset()
		if a.OnPoll != nil {
			a.OnPoll()
		}
		problem = ""
		if pending != nil {
			if err := a.store.Ack(pending.JobID); err != nil {
				return 0, err
			}
			pending = nil
			recovering = false
		}
		wait := time.Duration(max(1000, min(response.PollAfterMs, 30000))) * time.Millisecond
		if held {
			heldPollDue = time.Now().Add(wait)
			return supervise.AdmissionRecheck, nil
		}
		if response.Job == nil {
			return wait, nil
		}
		pending, err = a.execute(ctx, *response.Job, response.sent)
		if errors.Is(err, state.ErrUnknown) {
			problem = state.ErrUnknown.Error()
			return time.Second, nil
		}
		return 0, err
	})
	if err != nil || pending == nil {
		return err
	}
	// Use a fresh, finite context after service cancellation. A failed flush
	// leaves pending.json ready for the next process to replay.
	flush, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := a.poll(flush, request{Result: pending, Stopping: true}); err != nil {
		return err
	}
	return a.store.Ack(pending.JobID)
}

type completion struct {
	result *state.Result
	err    error
}

func (a *Runner) execute(ctx context.Context, j job, claimed time.Time) (*state.Result, error) {
	prior, err := a.store.Begin(j.ID)
	if err != nil || prior != nil {
		return prior, err
	}
	child, cancel := context.WithCancelCause(context.WithoutCancel(ctx))
	defer cancel(nil)
	onStop := context.AfterFunc(ctx, func() { cancel(exec.ErrStopping) })
	defer onStop()
	if ctx.Err() != nil {
		cancel(exec.ErrStopping)
	}
	expires := claimed.Add(a.lease)
	if !time.Now().Before(expires) {
		cancel(context.Canceled)
	}
	done := make(chan completion, 1)
	go func() {
		output, err := a.run(child, j.Command, time.Duration(min(j.TimeoutMs, 3600000))*time.Millisecond)
		if err != nil {
			// An unconfirmed termination must leave only the durable intent.
			done <- completion{err: err}
			return
		}
		terminal := &state.Result{JobID: j.ID, Stdout: output.Stdout, Stderr: output.Stderr, ExitCode: output.ExitCode}
		// Persist immediately after reap, even while a heartbeat is in flight.
		done <- completion{terminal, a.store.Finish(*terminal)}
	}()
	result, monitorErr := a.supervise(ctx, j.ID, claimed, cancel, done)
	return result.result, errors.Join(monitorErr, result.err)
}

func (a *Runner) supervise(ctx context.Context, id string, last time.Time, cancel context.CancelCauseFunc, done <-chan completion) (completion, error) {
	next := last.Add(a.heartbeat)
	var retry transport.Backoff
	for {
		expiry := last.Add(a.lease)
		select {
		case result := <-done:
			return result, nil
		case <-ctx.Done():
			cancel(exec.ErrStopping)
			return <-done, nil
		case <-time.After(min(time.Until(next), time.Until(expiry))):
		}
		if !time.Now().Before(expiry) {
			cancel(context.Canceled)
			return <-done, nil
		}
		beat, stop := context.WithDeadline(ctx, expiry)
		response, err := a.poll(beat, request{Heartbeat: id})
		stop()
		if errors.Is(err, transport.ErrRevoked) {
			cancel(err)
			return <-done, err
		}
		if err != nil {
			next = time.Now().Add(retry.Next(err))
			continue
		}
		if response.Cancelled {
			cancel(context.Canceled)
			return <-done, nil
		}
		retry.Reset()
		last = response.sent
		next = last.Add(a.heartbeat)
	}
}
