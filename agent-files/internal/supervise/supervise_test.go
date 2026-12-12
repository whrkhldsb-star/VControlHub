package supervise

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"vcontrolhub/agent-files/internal/exec"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/transport"
)

func TestRetryResetsAfterHealthyRun(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var failed time.Time
		var delays []time.Duration
		err := Run(t.Context(), "files", func() error {
			if !failed.IsZero() {
				delays = append(delays, time.Since(failed))
			}
			if len(delays) == 3 {
				return nil
			}
			if len(delays) == 2 {
				time.Sleep(HealthyWindow)
			}
			failed = time.Now()
			return errors.New("temporary lock")
		})
		if err != nil || len(delays) != 3 || delays[0] < time.Second || delays[0] >= 2*time.Second ||
			delays[1] < 2*time.Second || delays[1] >= 4*time.Second || delays[2] >= 2*time.Second {
			t.Fatal(err, delays)
		}
	})
}

func TestPermanentFailuresStopImmediately(t *testing.T) {
	for _, failure := range []error{context.Canceled, transport.ErrRevoked, state.ErrQuarantined, exec.ErrTerminationUnresolved} {
		calls := 0
		err := Run(t.Context(), "control", func() error {
			calls++
			if calls > 1 {
				t.Fatal("restarted after", failure)
			}
			return errors.Join(failure, errors.New("secondary failure"))
		})
		if !errors.Is(err, failure) {
			t.Fatal(err)
		}
	}
}

func TestCancellationInterruptsDelay(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		time.AfterFunc(time.Millisecond, cancel)
		start := time.Now()
		err := Run(ctx, "files", func() error { return errors.New("locked") })
		if err != nil || time.Since(start) != time.Millisecond {
			t.Fatal(err)
		}
	})
}

func TestRepeatedWarningsAreThrottled(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var warning transport.Warning
		if !warning.Due("locked") || warning.Due("locked") || !warning.Due("offline") {
			t.Fatal("expected one warning per change")
		}
		time.Sleep(time.Minute)
		if !warning.Due("offline") {
			t.Fatal("persistent error did not get a reminder")
		}
	})
}
