// Package supervise restarts independent Agent channels after transient failures.
package supervise

import (
	"context"
	"errors"
	"log"
	"time"

	"vcontrolhub/agent-files/internal/exec"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/transport"
)

const HealthyWindow = time.Minute

// Run lets a revoked credential or an unresolved process termination stop just
// this executor. A short-lived failure after a healthy run gets a fresh delay.
func Run(ctx context.Context, channel string, run func() error) error {
	var retry transport.Backoff
	var warning transport.Warning
	for ctx.Err() == nil {
		started := time.Now()
		err := run()
		if err == nil || ctx.Err() != nil || errors.Is(err, context.Canceled) {
			return err
		}
		reason := transport.Redact(err.Error())
		if errors.Is(err, transport.ErrRevoked) || errors.Is(err, state.ErrQuarantined) || errors.Is(err, exec.ErrTerminationUnresolved) {
			log.Printf("%s channel stopped: %s", channel, reason)
			return err
		}
		if time.Since(started) >= HealthyWindow {
			retry.Reset()
		}
		delay := retry.Next(err)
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
