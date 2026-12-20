package main

import (
	"context"
	"os/exec"
	"strings"

	"vcontrolhub/agent-files/internal/state"
)

// A rename never blocks a concurrent open on Linux.
func busyFile(error) bool { return false }

func replaceBinary(staged, binary string) error {
	return state.Replace(staged, binary)
}

// The update unit runs the recovery copy, so a candidate that cannot start
// never has to undo its own installation.
func (s managedService) launchHelper(ctx context.Context) error {
	if err := s.installer().RefreshRecovery(); err != nil {
		return err
	}
	name := strings.TrimSuffix(s.policy.ServiceName, ".service") + "-update.service"
	return exec.CommandContext(ctx, "systemctl", "start", "--no-block", name).Run()
}

func (s managedService) launchRecovery(ctx context.Context) error {
	name := strings.TrimSuffix(s.policy.ServiceName, ".service") + "-recover.service"
	return exec.CommandContext(ctx, "systemctl", "start", "--no-block", name).Run()
}

func (s managedService) Drain(ctx context.Context) error {
	return exec.CommandContext(ctx, "systemctl", "stop", s.policy.ServiceName).Run()
}

func (s managedService) start(ctx context.Context) error {
	return exec.CommandContext(ctx, "systemctl", "start", s.policy.ServiceName).Run()
}
