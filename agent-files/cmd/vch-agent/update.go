package main

import (
	"context"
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
	return managedService{policy: *cfg.Update, stateDir: cfg.StateDir, dir: filepath.Join(cfg.StateDir, "updates"), binary: binary}
}

func (s managedService) installer() update.Installer {
	return update.Installer{
		Dir: s.dir, Binary: s.binary, RunningVersion: version, Channel: s.policy.Channel, Pinned: s.policy.PublicKeys,
		Service: s, Replace: replaceBinary,
	}
}

func applyUpdate(ctx context.Context, cfg config.Config, target string) error {
	if cfg.Update == nil || !cfg.Update.Enabled || !filepath.IsAbs(target) {
		return errors.New("enable updates and provide an absolute agent binary path")
	}
	if err := state.EnsurePrivate(cfg.StateDir); err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Minute)
	defer cancel()
	return managedAgent(cfg, filepath.Clean(target)).installer().Apply(ctx, cfg.Update.ManifestURL)
}

func (s managedService) ready() string        { return filepath.Join(s.dir, "ready.json") }
func (s managedService) drainRequest() string { return filepath.Join(s.dir, "drain.json") }

func (s managedService) Activate(ctx context.Context) error {
	if err := state.Remove(s.ready()); err != nil {
		return err
	}
	if err := state.Remove(s.drainRequest()); err != nil {
		return err
	}
	bounded, cancel := context.WithTimeout(ctx, 35*time.Second)
	defer cancel()
	if err := s.start(bounded); err != nil {
		return err
	}
	// Only a well-formed authenticated channel reply publishes this marker.
	return waitFor(bounded, func() (bool, error) {
		raw, err := os.ReadFile(s.ready())
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		var binary string
		if json.Unmarshal(raw, &binary) != nil || binary != s.binary {
			return false, errors.New("unexpected agent executable reported healthy")
		}
		return true, nil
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

func (s managedService) observe(ctx context.Context, cancel context.CancelFunc, observers *sync.WaitGroup, activity *supervise.Activity) (func(), error) {
	if err := state.EnsurePrivate(s.dir); err != nil {
		return nil, err
	}
	observers.Go(func() { s.poll(ctx, activity) })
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
	return sync.OnceFunc(func() {
		if err := state.WriteJSON(s.ready(), s.binary); err != nil {
			log.Print("cannot confirm update health: ", transport.Redact(err.Error()))
		}
	}), nil
}

func (s managedService) launchAfterDrain(ctx context.Context, activity *supervise.Activity, launch func(context.Context) error) error {
	drain, cancelDrain := context.WithTimeout(ctx, time.Duration(s.policy.DrainTimeoutSeconds)*time.Second)
	err := activity.Drain(drain)
	cancelDrain()
	defer activity.Resume()
	if err == nil {
		bounded, cancel := context.WithTimeout(ctx, 15*time.Second)
		err = launch(bounded)
		cancel()
	} else {
		err = errors.Join(errors.New("update deferred while agent work is active"), err)
	}
	installer := s.installer()
	deadline := time.Now().Add(15 * time.Second)
	waitErr := waitFor(ctx, func() (bool, error) {
		withdraw := err != nil || time.Now().After(deadline)
		finished, checkErr := installer.HandoffFinished(withdraw)
		if finished && withdraw && err == nil && checkErr == nil {
			return true, errors.New("update helper did not take the queued offer in time")
		}
		return finished, checkErr
	})
	return errors.Join(err, waitErr)
}

func (s managedService) poll(ctx context.Context, activity *supervise.Activity) {
	i := s.installer()
	var warning transport.Warning
	interval := time.Duration(s.policy.CheckIntervalSeconds) * time.Second
	for ctx.Err() == nil {
		available, err := i.Check(ctx, s.policy.ManifestURL)
		if err == nil && available {
			err = s.launchAfterDrain(ctx, activity, s.launchHelper)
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
