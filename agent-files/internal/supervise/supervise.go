// Package supervise restarts independent Agent channels after transient failures.
package supervise

import (
	"context"
	"errors"
	"log"
	"time"

	"vcontrolhub/agent-files/internal/exec"
	"vcontrolhub/agent-files/internal/transport"
)

const HealthyWindow = time.Minute

// nextRefusal is how long a channel keeps quiet once the hub has refused its
// credential, after it last kept quiet for that long. The mistake may be the
// hub's: its database was restored to an older state, or it answered from
// another one. So the channel asks again, soon at first and once a day in the
// end, and works on when it is accepted. A revoked credential stays refused.
func nextRefusal(last time.Duration) time.Duration {
	switch {
	case last == 0:
		return time.Minute
	case last < time.Hour:
		return time.Hour
	default:
		return min(24*time.Hour, last*2)
	}
}

// Poll asks again and again, after as long as each answer says, until the
// context ends or an answer ends the channel.
func Poll(ctx context.Context, ask func() (time.Duration, error)) error {
	for ctx.Err() == nil {
		delay, err := ask()
		if err != nil {
			return err
		}
		if delay > 0 {
			select {
			case <-ctx.Done():
			case <-time.After(delay):
			}
		}
	}
	return nil
}

// Run lets an unresolved process termination stop just this executor. A
// short-lived failure after a healthy run gets a fresh delay.
func Run(ctx context.Context, channel string, run func() error) error {
	var retry transport.Backoff
	var warning transport.Warning
	var refusal time.Duration
	for ctx.Err() == nil {
		started := time.Now()
		err := run()
		if err == nil || ctx.Err() != nil || errors.Is(err, context.Canceled) {
			return err
		}
		reason := transport.Redact(err.Error())
		if errors.Is(err, exec.ErrTerminationUnresolved) {
			log.Printf("%s channel stopped: %s", channel, reason)
			return err
		}
		if time.Since(started) >= HealthyWindow {
			retry.Reset()
			refusal = 0
		}
		var delay time.Duration
		if errors.Is(err, transport.ErrRevoked) {
			refusal = nextRefusal(refusal)
			delay = refusal
		} else {
			delay = retry.Next(err)
		}
		if warning.Due(reason) {
			log.Printf("%s channel failed, retrying in %s: %s", channel, delay, reason)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(delay):
		}
	}
	return nil
}
