package update

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/mod/semver"

	"vcontrolhub/agent-files/internal/state"
)

// Service is supplied by the installation supervisor, outside the process
// being replaced. Drain waits for both channels and stops the old executable.
// Activate starts the service and verifies an authenticated poll.
type Service interface {
	Drain(context.Context) error
	Activate(context.Context) error
}

// Installer receives its pinned keys from the trusted installer, never a
// downloaded manifest. Windows installers can delegate Replace to a helper
// that waits for the service process to release the executable.
type Installer struct {
	Dir, Binary, Channel string
	RunningVersion       string
	Pinned               map[string]ed25519.PublicKey
	Service              Service
	Replace              func(staged, binary string) error
	// RetryCooldown defaults to 24 hours when zero.
	RetryCooldown time.Duration
	transport     http.RoundTripper
}

type pending struct {
	Binary     string `json:"binary"`
	Channel    string `json:"channel"`
	Sequence   uint64 `json:"sequence"`
	Healthy    image  `json:"healthy"`
	Activating string `json:"activating,omitempty"`
}

type failedRelease struct {
	Sequence uint64    `json:"sequence"`
	Version  string    `json:"version"`
	FailedAt time.Time `json:"failedAt"`
}

// A failure recorded further in the future than the cooldown means the clock
// was reset after the rollback. Treat it as expired rather than freezing the
// release until the clock catches up.
func (f failedRelease) coolingDown(now time.Time, cooldown time.Duration) bool {
	elapsed := now.Sub(f.FailedAt)
	return elapsed < cooldown && elapsed > -cooldown
}

func (i Installer) retryCooldown() time.Duration {
	if i.RetryCooldown > 0 {
		return i.RetryCooldown
	}
	return defaultRetryCooldown
}

func (i Installer) highWater() string { return filepath.Join(i.Dir, Product+"-"+i.Channel+".json") }
func (i Installer) failedPath() string {
	return filepath.Join(i.Dir, "failed-"+Product+"-"+i.Channel+".json")
}
func (i Installer) marker() string { return filepath.Join(i.Dir, "pending-upgrade.json") }
func (i Installer) backup() string { return i.Binary + ".prev" }

func (i Installer) lock() (*os.File, error) {
	if !identifier.MatchString(i.Channel) || !filepath.IsAbs(i.Binary) || i.Service == nil || len(i.Pinned) == 0 {
		return nil, errors.New("incomplete release policy")
	}
	if err := state.EnsurePrivate(i.Dir); err != nil {
		return nil, err
	}
	return state.Lock(i.Dir)
}

func (i Installer) current() (trust, error) {
	var t trust
	raw, err := os.ReadFile(i.highWater())
	if err == nil {
		if json.Unmarshal(raw, &t) != nil || t.Sequence == 0 {
			return trust{}, errors.New("invalid release high-water mark")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return t, err
	}
	if t.Version == "" || semver.Compare(semanticVersion(t.Version), semanticVersion(i.RunningVersion)) < 0 {
		t.Version = i.RunningVersion
	}
	if t.Keys == nil {
		t.Keys = make(map[string]ed25519.PublicKey)
	}
	for id, key := range t.RevokedKeys {
		if !identifier.MatchString(id) || len(key) != ed25519.PublicKeySize {
			return trust{}, errSignature
		}
	}
	for id, key := range t.Keys {
		if t.revoked(id, key) {
			delete(t.Keys, id)
		}
	}
	for id, key := range i.Pinned {
		if t.revoked(id, key) {
			continue
		}
		if !identifier.MatchString(id) || len(key) != ed25519.PublicKeySize {
			return t, errSignature
		}
		if k, ok := t.Keys[id]; ok && !bytes.Equal(k, key) {
			return t, errSignature
		}
		t.Keys[id] = key
	}
	return t, nil
}

func (i Installer) replace(staged string) error {
	if i.Replace != nil {
		return i.Replace(staged, i.Binary)
	}
	return state.Replace(staged, i.Binary)
}

// A failed activation changes neither the trusted keys nor the high-water
// mark. Keep the failure separate even on the very first upgrade. The same
// release is retried once its cooldown has passed; a newer sequence is not
// held back by an older failure.
func (i Installer) verifyCandidate(raw, signature []byte, current trust) (Artifact, trust, error) {
	now := time.Now()
	artifact, next, err := verify(raw, signature, i.Channel, current, now)
	if err != nil {
		return Artifact{}, current, err
	}
	data, err := os.ReadFile(i.failedPath())
	if errors.Is(err, os.ErrNotExist) {
		return artifact, next, nil
	}
	if err != nil {
		return Artifact{}, current, err
	}
	var failed failedRelease
	if json.Unmarshal(data, &failed) != nil || failed.Sequence == 0 || failed.FailedAt.IsZero() || !semver.IsValid(semanticVersion(failed.Version)) {
		return Artifact{}, current, errors.New("invalid failed release record")
	}
	if next.Sequence <= failed.Sequence && failed.coolingDown(now, i.retryCooldown()) {
		return Artifact{}, current, errCoolingDown
	}
	return artifact, next, nil
}

// HandoverPending reports whether a swap is unconfirmed: the marker stays
// until the updater has committed the release or restored the previous
// executable, including after an updater that exited mid-handover.
func (i Installer) HandoverPending() (bool, error) {
	_, pending, err := i.HandoverModified()
	return pending, err
}

// HandoverModified reports the journal timestamp and presence across service restarts.
func (i Installer) HandoverModified() (time.Time, bool, error) {
	info, err := os.Lstat(i.marker())
	if errors.Is(err, os.ErrNotExist) {
		return time.Time{}, false, nil
	}
	if err != nil {
		return time.Time{}, false, err
	}
	return info.ModTime(), true, nil
}

// Recover is safe to retry, including after a crash between committing the
// high-water mark and clearing the pending marker.
func (i Installer) Recover(ctx context.Context) error {
	lock, err := i.lock()
	if err != nil {
		return err
	}
	defer lock.Close()
	return i.recover(ctx)
}

func (i Installer) recover(ctx context.Context) error {
	data, err := os.ReadFile(i.marker())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var p pending
	if json.Unmarshal(data, &p) != nil || p.Sequence == 0 || p.Channel != i.Channel || p.Binary != i.Binary || p.Healthy.Size <= 0 || p.Healthy.Size > 1<<30 {
		return errors.New("invalid pending upgrade")
	}
	current, err := i.current()
	if err != nil {
		return err
	}
	if current.Sequence >= p.Sequence {
		return state.Remove(i.marker())
	}
	restored, _, err := copyImage(i.backup(), &p.Healthy)
	if err != nil {
		return err
	}
	defer os.Remove(restored)
	if err = i.Service.Drain(ctx); err != nil {
		return err
	}
	if err = i.replace(restored); err != nil {
		return err
	}
	if err = i.Service.Activate(ctx); err != nil {
		return err
	}
	if p.Activating != "" {
		failed := failedRelease{Sequence: p.Sequence, Version: p.Activating, FailedAt: time.Now().UTC()}
		if err := state.WriteJSON(i.failedPath(), failed); err != nil {
			return err
		}
	}
	return state.Remove(i.marker())
}

func (i Installer) Install(ctx context.Context, raw, signature []byte, baseURL string) error {
	lock, err := i.lock()
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := i.recover(ctx); err != nil {
		return err
	}
	return i.install(ctx, raw, signature, baseURL)
}

func (i Installer) install(ctx context.Context, raw, signature []byte, baseURL string) error {
	current, err := i.current()
	if err != nil {
		return err
	}
	artifact, next, err := i.verifyCandidate(raw, signature, current)
	if err != nil {
		return err
	}
	staged, err := i.fetch(ctx, baseURL, artifact)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	backup, healthy, err := copyImage(i.Binary, nil)
	if err != nil {
		return err
	}
	defer os.Remove(backup)
	if err = state.Replace(backup, i.backup()); err != nil {
		return err
	}
	p := pending{Binary: i.Binary, Channel: i.Channel, Sequence: next.Sequence, Healthy: healthy}
	// Persist before asking the service to stop, including the window
	// between a successful drain and publication of the new executable.
	if err = state.WriteJSON(i.marker(), p); err != nil {
		return err
	}
	if err = i.Service.Drain(ctx); err == nil {
		err = i.replace(staged)
	}
	// Mark only a published candidate. A transient drain or rename error
	// should leave the release eligible for the next check.
	if err == nil {
		p.Activating = next.Version
		err = state.WriteJSON(i.marker(), p)
	}
	if err == nil {
		err = i.Service.Activate(ctx)
	}
	if err == nil {
		err = state.WriteJSON(i.highWater(), next)
	}
	if err != nil {
		restore, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
		defer cancel()
		return errors.Join(err, i.recover(restore))
	}
	return state.Remove(i.marker())
}
