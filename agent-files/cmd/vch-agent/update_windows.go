package main

import (
	"context"
	"errors"
	"os/exec"
	"time"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/mgr"

	"vcontrolhub/agent-files/internal/state"
)

// Windows refuses to open or replace a file while another handle is still
// publishing or deleting it. The same call succeeds once that handle closes.
func busyFile(err error) bool {
	return errors.Is(err, windows.ERROR_SHARING_VIOLATION) || errors.Is(err, windows.ERROR_ACCESS_DENIED)
}

// The SCM can report a stopped service just before Windows drops the final
// executable mapping. Retry the same atomic rename for both swap and rollback.
func replaceBinary(staged, binary string) error {
	deadline := time.Now().Add(5 * time.Second)
	for {
		err := state.Replace(staged, binary)
		if !busyFile(err) || time.Now().After(deadline) {
			return err
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// A running Windows executable cannot replace itself; the task runs the
// recovery copy that the confirmed agent published.
func (s managedService) launchHelper(ctx context.Context) error {
	if err := s.installer().RefreshRecovery(); err != nil {
		return err
	}
	return exec.CommandContext(ctx, "schtasks.exe", "/Run", "/TN", s.policy.ServiceName+"-update").Run()
}

func (s managedService) launchRecovery(ctx context.Context) error {
	return exec.CommandContext(ctx, "schtasks.exe", "/Run", "/TN", s.policy.ServiceName+"-recover").Run()
}

func (s managedService) Drain(ctx context.Context) error {
	bounded, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if s.policy.ServiceManager == "windows-service" {
		return s.withService(func(service *mgr.Service) error {
			status, err := service.Query()
			if err != nil || status.State == svc.Stopped {
				return err
			}
			if status.State != svc.StopPending {
				if _, err := service.Control(svc.Stop); err != nil && !errors.Is(err, windows.ERROR_SERVICE_NOT_ACTIVE) {
					return err
				}
			}
			return waitFor(bounded, func() (bool, error) {
				status, err := service.Query()
				return status.State == svc.Stopped, err
			})
		})
	}
	// Ask the scheduled Agent to cancel its channels and release the executor
	// lock. Killing the task would bypass the command receipt flush.
	if err := state.WriteJSON(s.drainRequest(), true); err != nil {
		return err
	}
	return waitFor(bounded, func() (bool, error) {
		lock, err := state.Lock(s.stateDir)
		if errors.Is(err, state.ErrLocked) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		return true, lock.Close()
	})
}

func (s managedService) withService(fn func(*mgr.Service) error) error {
	manager, err := mgr.Connect()
	if err != nil {
		return err
	}
	defer manager.Disconnect()
	service, err := manager.OpenService(s.policy.ServiceName)
	if err != nil {
		return err
	}
	defer service.Close()
	return fn(service)
}

func (s managedService) start(ctx context.Context) error {
	if s.policy.ServiceManager == "windows-task" {
		return exec.CommandContext(ctx, "schtasks.exe", "/Run", "/TN", s.policy.ServiceName).Run()
	}
	return s.withService(func(service *mgr.Service) error { return service.Start() })
}
