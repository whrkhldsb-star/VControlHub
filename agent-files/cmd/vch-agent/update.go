package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/supervise"
	"vcontrolhub/agent-files/internal/transport"
	"vcontrolhub/agent-files/internal/update"
)

// The update service runs independently so it survives a stop of the Agent,
// including systemd cgroup cleanup and Windows task termination.
type managedService struct {
	policy   update.Policy
	stateDir string
	dir      string
	binary   string
}

func managedAgent(cfg config.Config, binary string) managedService {
	service := managedService{stateDir: cfg.StateDir, dir: filepath.Join(cfg.StateDir, "updates"), binary: binary}
	if cfg.Update != nil {
		service.policy = *cfg.Update
	}
	return service
}

func (s managedService) installer() update.Installer {
	return update.Installer{
		Dir: s.dir, Binary: s.binary, RunningVersion: version, Channel: s.policy.Channel, Pinned: s.policy.PublicKeys,
		Service: s, Replace: replaceBinary, RetryCooldown: time.Duration(s.policy.RetryCooldownSeconds) * time.Second,
	}
}

// helper prepares the independent update process for the service executable.
func helper(cfg config.Config, target string) (update.Installer, error) {
	if cfg.Update == nil || !cfg.Update.Enabled || !filepath.IsAbs(target) {
		return update.Installer{}, errors.New("enable updates and provide an absolute agent binary path")
	}
	if err := state.EnsurePrivate(cfg.StateDir); err != nil {
		return update.Installer{}, err
	}
	return managedAgent(cfg, filepath.Clean(target)).installer(), nil
}

func applyUpdate(ctx context.Context, cfg config.Config, target string) error {
	installer, err := helper(cfg, target)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Minute)
	defer cancel()
	return installer.Apply(ctx, cfg.Update.ManifestURL)
}

// The recovery unit runs this at boot and when the update unit fails. It
// only finishes an interrupted handover and never downloads a release.
func recoverUpdate(ctx context.Context, cfg config.Config, target string) error {
	installer, err := helper(cfg, target)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Minute)
	defer cancel()
	err = installer.RecoverInterrupted(ctx, 2*time.Minute)
	if errors.Is(err, state.ErrLocked) {
		log.Print("an active update helper owns the handover and recovers it itself")
		return nil
	}
	return err
}

func (s managedService) ready() string        { return filepath.Join(s.dir, "ready.json") }
func (s managedService) drainRequest() string { return filepath.Join(s.dir, "drain.json") }
func (s managedService) activation() string   { return filepath.Join(s.dir, "activation.json") }

// readiness binds an authenticated poll to the process that one activation
// started. The helper records a fresh generation before it starts the
// service, and accepts only a report that carries that generation back from
// the expected executable.
type readiness struct {
	Binary     string `json:"binary"`
	Generation string `json:"generation"`
}

func (s managedService) Activate(ctx context.Context) error {
	if err := state.Remove(s.ready()); err != nil {
		return err
	}
	if err := state.Remove(s.drainRequest()); err != nil {
		return err
	}
	want := readiness{Binary: s.binary, Generation: rand.Text()}
	if err := state.WriteJSON(s.activation(), want); err != nil {
		return err
	}
	defer state.Remove(s.activation())
	bounded, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	if err := s.start(bounded); err != nil {
		return err
	}
	return waitFor(bounded, func() (bool, error) { return s.confirmed(want) })
}

// A report from another process, carrying an older generation or the bare
// path that earlier releases write, does not answer this activation. A report
// the agent is still publishing cannot be opened yet: the next poll reads it.
func (s managedService) confirmed(want readiness) (bool, error) {
	raw, err := os.ReadFile(s.ready())
	if errors.Is(err, os.ErrNotExist) || busyFile(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var got readiness
	if json.Unmarshal(raw, &got) != nil || got.Generation != want.Generation {
		return false, nil
	}
	if got.Binary != want.Binary {
		return false, errors.New("unexpected agent executable reported healthy")
	}
	return true, nil
}

// report is what this process publishes after its first authenticated poll.
// Read the activation once at startup: a process that was already running
// when the helper recorded a new generation can never confirm it.
func (s managedService) report() any {
	raw, err := os.ReadFile(s.activation())
	var started readiness
	if err == nil && json.Unmarshal(raw, &started) == nil && started.Generation != "" {
		return readiness{Binary: s.binary, Generation: started.Generation}
	}
	// compat(remove by 2027-06-30): helpers released before generation-bound
	// readiness start the service without an activation record and wait for
	// the bare executable path.
	return s.binary
}

const activationHoldLimit = 10 * time.Minute

// A crash can leave the journal before the helper writes a generation. Only
// confirmed removal of the journal allows this process to start taking work.
func (s managedService) admission(ctx context.Context, observers *sync.WaitGroup, recoverUpdate func(context.Context) error) *supervise.Admission {
	installer := s.installer()
	modified, pending, err := installer.HandoverModified()
	if err == nil && !pending {
		return nil
	}
	admission := supervise.NewHeldAdmission()
	deadline := time.Now().Add(activationHoldLimit)
	if pending && modified.Add(activationHoldLimit).Before(deadline) {
		deadline = modified.Add(activationHoldLimit)
	}
	observers.Go(func() {
		if waitForJournalClear(ctx, installer, deadline, recoverUpdate) == nil {
			admission.Open()
		}
	})
	return admission
}

func waitForJournalClear(ctx context.Context, installer update.Installer, deadline time.Time, recoverUpdate func(context.Context) error) error {
	return waitFor(ctx, func() (bool, error) {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		pending, err := installer.HandoverPending()
		if err == nil && !pending {
			return true, nil
		}
		if !time.Now().Before(deadline) {
			log.Print("update handover still unconfirmed, requesting recovery while work remains held")
			bounded, cancel := context.WithTimeout(ctx, 15*time.Second)
			if err := recoverUpdate(bounded); err != nil {
				log.Print("cannot request update recovery: ", transport.Redact(err.Error()))
			}
			cancel()
			deadline = time.Now().Add(activationHoldLimit)
		}
		return false, nil
	})
}

func waitFor(ctx context.Context, ready func() (bool, error)) error {
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()
	for {
		if ok, err := ready(); ok || err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func (s managedService) observe(ctx context.Context, cancel context.CancelFunc, observers *sync.WaitGroup, activity *supervise.Activity) (func(), *supervise.Admission, error) {
	if err := state.EnsurePrivate(s.dir); err != nil {
		return nil, nil, err
	}
	report := s.report()
	admission := s.admission(ctx, observers, s.launchRecovery)
	observers.Go(func() {
		// A new update check can drain every channel. Keep readiness and receipt
		// delivery available to the helper that owns the current handover.
		if waitFor(ctx, func() (bool, error) { return !admission.Held(), nil }) == nil {
			s.poll(ctx, activity)
		}
	})
	if s.policy.ServiceManager == "windows-task" {
		observers.Go(func() {
			waitFor(ctx, func() (bool, error) {
				if _, err := os.Stat(s.drainRequest()); err == nil {
					cancel()
					return true, nil
				}
				return false, nil
			})
		})
	}
	// Concurrent shares can all confirm readiness. A failed publication
	// must leave the startup generation available for the next valid poll.
	var reportMu sync.Mutex
	var reportWarning transport.Warning
	return func() {
		reportMu.Lock()
		defer reportMu.Unlock()
		if report == nil {
			return
		}
		if err := state.WriteJSON(s.ready(), report); err != nil {
			// Atomic writes use a fresh temporary name on every attempt.
			if reportWarning.Due("readiness") {
				log.Print("cannot confirm update health: ", transport.Redact(err.Error()))
			}
			return
		}
		report = nil
	}, admission, nil
}

func (s managedService) launchAfterDrain(ctx context.Context, activity *supervise.Activity, launch, recoverUpdate func(context.Context) error) error {
	drain, cancelDrain := context.WithTimeout(ctx, time.Duration(s.policy.DrainTimeoutSeconds)*time.Second)
	err := activity.Drain(drain)
	cancelDrain()
	if err == nil {
		bounded, cancel := context.WithTimeout(ctx, 15*time.Second)
		err = launch(bounded)
		cancel()
	} else {
		err = errors.Join(errors.New("update deferred while agent work is active"), err)
	}
	installer := s.installer()
	deadline := time.Now().Add(15 * time.Second)
	var warning transport.Warning
	waitErr := waitFor(ctx, func() (bool, error) {
		withdraw := err != nil || time.Now().After(deadline)
		finished, checkErr := installer.HandoffFinished(withdraw)
		// An empty journal cannot rule out a delayed helper taking the offer.
		// Hold intake until the lock and withdrawal have been confirmed.
		if checkErr != nil {
			reason := transport.Redact(checkErr.Error())
			if warning.Due(reason) {
				log.Print("cannot confirm update handoff: ", reason)
			}
			return false, nil
		}
		if finished && withdraw && err == nil {
			return true, errors.New("update helper did not take the queued offer in time")
		}
		return finished, nil
	})
	// The helper may have released its lock by crashing just before stopping
	// this process. A surviving journal now needs independent recovery.
	if holdErr := waitForJournalClear(ctx, installer, time.Now(), recoverUpdate); holdErr != nil {
		return errors.Join(err, waitErr, holdErr)
	}
	activity.Resume()
	return errors.Join(err, waitErr)
}

func (s managedService) poll(ctx context.Context, activity *supervise.Activity) {
	i := s.installer()
	var warning transport.Warning
	interval := time.Duration(s.policy.CheckIntervalSeconds) * time.Second
	for ctx.Err() == nil {
		available, err := i.Check(ctx, s.policy.ManifestURL)
		if err == nil && available {
			err = s.launchAfterDrain(ctx, activity, s.launchHelper, s.launchRecovery)
		}
		if err != nil && ctx.Err() == nil && !errors.Is(err, state.ErrLocked) {
			reason := transport.Redact(err.Error())
			if warning.Due(reason) {
				log.Print("agent update check failed: ", reason)
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(interval):
		}
	}
}
