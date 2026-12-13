package update

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/state"
)

func readText(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func writeMarker(t *testing.T, i Installer, p pending) {
	t.Helper()
	if err := state.EnsurePrivate(i.Dir); err != nil {
		t.Fatal(err)
	}
	if err := state.WriteJSON(i.marker(), p); err != nil {
		t.Fatal(err)
	}
}

func TestRecoveryCopyFollowsOnlyConfirmedExecutables(t *testing.T) {
	i, _, _ := installation(t)
	recovery := RecoveryPath(i.Binary)
	if filepath.Dir(recovery) != filepath.Dir(i.Binary) || recovery == i.Binary {
		t.Fatal("recovery copy must sit beside, not on, the service executable", recovery)
	}
	if err := i.RefreshRecovery(); err != nil {
		t.Fatal(err)
	}
	if readText(t, recovery) != "healthy" {
		t.Fatal("recovery copy differs from the confirmed executable")
	}
	original, err := os.Stat(recovery)
	if err != nil {
		t.Fatal(err)
	}
	if err := i.RefreshRecovery(); err != nil {
		t.Fatal(err)
	}
	if current, err := os.Stat(recovery); err != nil || !os.SameFile(original, current) {
		t.Fatal("rewrote an identical recovery copy", err)
	}
	if names, err := filepath.Glob(filepath.Join(filepath.Dir(i.Binary), ".vch-stage-*")); err != nil || len(names) > 0 {
		t.Fatal("staging remnants", names, err)
	}

	// An unconfirmed swap leaves the candidate at the service path.
	if err := os.WriteFile(i.Binary, []byte("candidate"), 0700); err != nil {
		t.Fatal(err)
	}
	writeMarker(t, i, pending{Binary: i.Binary, Channel: i.Channel, Sequence: 2, Healthy: image{Size: 7}})
	if err := i.RefreshRecovery(); err != nil {
		t.Fatal(err)
	}
	if current, err := os.Stat(recovery); err != nil || !os.SameFile(original, current) || readText(t, recovery) != "healthy" {
		t.Fatal("an unconfirmed candidate replaced the recovery copy", err)
	}

	lock, err := i.lock()
	if err != nil {
		t.Fatal(err)
	}
	if err := i.RefreshRecovery(); !errors.Is(err, state.ErrLocked) {
		t.Fatal("refreshed while an updater owns the handover", err)
	}
	if err := lock.Close(); err != nil {
		t.Fatal(err)
	}

	if err := state.Remove(i.marker()); err != nil {
		t.Fatal(err)
	}
	if err := i.RefreshRecovery(); err != nil {
		t.Fatal(err)
	}
	if current, err := os.Stat(recovery); err != nil || os.SameFile(original, current) || readText(t, recovery) != "candidate" {
		t.Fatal("confirmed executable was not published by replacement", err)
	}
}

func TestRecoveryRestoresPreviousExecutableAfterUpdaterDiedPostStop(t *testing.T) {
	i, priv, base := installation(t)
	service := i.Service.(*supervisor)
	service.crash = "next"
	raw, sig := sign(t, release("next"), priv)
	func() {
		defer func() {
			if recovered := recover(); recovered != errUpdaterKilled {
				panic(recovered)
			}
		}()
		i.Install(context.Background(), raw, sig, base)
		t.Fatal("the updater survived its own termination")
	}()

	// The handover stopped the service and published the candidate.
	if readText(t, i.Binary) != "next" || readText(t, i.backup()) != "healthy" {
		t.Fatal("unexpected state after the interrupted swap")
	}
	var interrupted pending
	if err := json.Unmarshal([]byte(readText(t, i.marker())), &interrupted); err != nil || interrupted.Activating != "2.0" {
		t.Fatal("missing pending handover", interrupted, err)
	}

	service.crash = ""
	if err := i.RecoverInterrupted(t.Context(), time.Second); err != nil {
		t.Fatal(err)
	}
	if readText(t, i.Binary) != "healthy" || service.activations != 2 {
		t.Fatal("recovery did not restore and restart the previous executable", service.activations)
	}
	if _, err := os.Stat(i.marker()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("pending handover left behind", err)
	}
	var failure failedRelease
	if err := json.Unmarshal([]byte(readText(t, i.failedPath())), &failure); err != nil || failure.Sequence != 2 || failure.Version != "2.0" {
		t.Fatal("interrupted activation was not recorded as failed", failure, err)
	}
	if c, err := i.current(); err != nil || c.Sequence != 0 {
		t.Fatal("recovery committed the interrupted release", err)
	}
	if err := i.Install(t.Context(), raw, sig, base); !errors.Is(err, errCoolingDown) {
		t.Fatal("retried the interrupted release before its cooldown", err)
	}
	// Recovery is idempotent once nothing is pending.
	if err := i.RecoverInterrupted(t.Context(), time.Second); err != nil || service.activations != 2 {
		t.Fatal("recovery without a pending handover restarted the service", err)
	}
}

func TestRecoveryWaitsForALiveUpdaterBeforeRestoring(t *testing.T) {
	i, _, _ := installation(t)
	if err := state.EnsurePrivate(i.Dir); err != nil {
		t.Fatal(err)
	}
	backup, healthy, err := copyImage(i.Binary, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := state.Replace(backup, i.backup()); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(i.Binary, []byte("next"), 0700); err != nil {
		t.Fatal(err)
	}
	writeMarker(t, i, pending{Binary: i.Binary, Channel: i.Channel, Sequence: 2, Activating: "2.0", Healthy: healthy})
	service := i.Service.(*supervisor)

	lock, err := i.lock()
	if err != nil {
		t.Fatal(err)
	}
	if err := i.RecoverInterrupted(t.Context(), 300*time.Millisecond); !errors.Is(err, state.ErrLocked) {
		t.Fatal("recovery competed with a live updater", err)
	}
	if readText(t, i.Binary) != "next" || service.activations != 0 {
		t.Fatal("recovery touched the service while another updater owned it")
	}
	released := time.Now().Add(300 * time.Millisecond)
	time.AfterFunc(300*time.Millisecond, func() { lock.Close() })
	if err := i.RecoverInterrupted(t.Context(), 5*time.Second); err != nil {
		t.Fatal(err)
	}
	if time.Now().Before(released) || readText(t, i.Binary) != "healthy" || service.activations != 1 {
		t.Fatal("recovery did not wait for the updater and then restore the previous executable")
	}
}

func TestRecoveryOnlyClearsACommittedHandover(t *testing.T) {
	i, _, _ := installation(t)
	writeMarker(t, i, pending{Binary: i.Binary, Channel: i.Channel, Sequence: 2, Activating: "2.0", Healthy: image{Size: 7}})
	if err := state.WriteJSON(i.highWater(), trust{Version: "2.0", Sequence: 2, Keys: i.Pinned}); err != nil {
		t.Fatal(err)
	}
	if err := i.RecoverInterrupted(t.Context(), time.Second); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(i.marker()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("committed handover still pending", err)
	}
	if i.Service.(*supervisor).activations != 0 {
		t.Fatal("restarted a committed release")
	}
	if _, err := os.Stat(i.failedPath()); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("recorded a committed release as failed", err)
	}
}
