package supervise

import (
	"context"
	"sync"
	"time"
)

// Activity admits a complete claim, execution and receipt write as one unit.
// All channels share the same gate, including after a supervised restart.
type Activity struct {
	mu      sync.Mutex
	active  int
	idle    chan struct{}
	resumed chan struct{}
}

func (a *Activity) begin(ctx context.Context) bool {
	for ctx.Err() == nil {
		a.mu.Lock()
		resumed := a.resumed
		if resumed == nil {
			a.active++
			a.mu.Unlock()
			return true
		}
		a.mu.Unlock()
		select {
		case <-ctx.Done():
			return false
		case <-resumed:
		}
	}
	return false
}

func (a *Activity) end() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.active--
	if a.active == 0 && a.idle != nil {
		close(a.idle)
		a.idle = nil
	}
}

// Poll leaves the gate before sleeping. Heartbeats and durable writes run
// inside the admitted poll, even after a drain has closed intake.
func (a *Activity) Poll(ctx context.Context, poll func() (time.Duration, error)) error {
	if a == nil {
		a = &Activity{}
	}
	for a.begin(ctx) {
		delay, err := poll()
		a.end()
		if err != nil {
			return err
		}
		if delay > 0 {
			select {
			case <-ctx.Done():
				return nil
			case <-time.After(delay):
			}
		}
	}
	return nil
}

// Drain has a single owner, the update checker. Intake remains paused
// until that caller resumes it, including while withdrawing a timed-out offer.
func (a *Activity) Drain(ctx context.Context) error {
	a.mu.Lock()
	a.resumed = make(chan struct{})
	if a.active == 0 {
		a.mu.Unlock()
		return ctx.Err()
	}
	idle := make(chan struct{})
	a.idle = idle
	a.mu.Unlock()
	select {
	case <-idle:
	case <-ctx.Done():
	}
	return ctx.Err()
}

func (a *Activity) Resume() {
	a.mu.Lock()
	defer a.mu.Unlock()
	close(a.resumed)
	a.resumed = nil
	a.idle = nil
}
