package supervise

import (
	"context"
	"errors"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	"vcontrolhub/agent-files/internal/exec"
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

func TestARefusedCredentialIsOfferedAgainEverMoreRarely(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var refused time.Time
		var waits []time.Duration
		err := Run(t.Context(), "control", func() error {
			if !refused.IsZero() {
				waits = append(waits, time.Since(refused))
			}
			switch len(waits) {
			case 9:
				time.Sleep(HealthyWindow) // accepted for a while
			case 10:
				return nil
			}
			refused = time.Now()
			return transport.ErrRevoked
		})
		want := []time.Duration{
			time.Minute, time.Hour, 2 * time.Hour, 4 * time.Hour, 8 * time.Hour, 16 * time.Hour,
			24 * time.Hour, 24 * time.Hour, 24 * time.Hour, time.Minute,
		}
		if err != nil || !slices.Equal(waits, want) {
			t.Fatal(err, waits)
		}
	})
}

func TestPermanentFailuresStopImmediately(t *testing.T) {
	for _, failure := range []error{context.Canceled, exec.ErrTerminationUnresolved} {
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
