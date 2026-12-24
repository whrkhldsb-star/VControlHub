package exec

import (
	"errors"
	"os"
	"os/user"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Capabilities are what the hub may count on besides running a command.
var Capabilities []string

type process struct{ child *os.Process }

func start(command string, stdout, stderr *os.File) (*process, error) {
	shell := "/bin/bash"
	if unix.Access(shell, unix.X_OK) != nil {
		shell = "/bin/sh"
	}
	env := environment()
	home := os.Getenv("HOME")
	if u, err := user.Current(); err == nil {
		if home == "" {
			home = u.HomeDir
			env = append(env, "HOME="+home)
		}
		for _, key := range []string{"USER", "LOGNAME"} {
			if os.Getenv(key) == "" {
				env = append(env, key+"="+u.Username)
			}
		}
	}
	if os.Getenv("SHELL") == "" {
		env = append(env, "SHELL="+shell)
	}
	if info, err := os.Stat(home); err != nil || !info.IsDir() {
		home = "/"
	}
	stdin, err := os.Open(os.DevNull)
	if err != nil {
		return nil, err
	}
	defer stdin.Close()
	child, err := os.StartProcess(shell, []string{shell, "-c", command}, &os.ProcAttr{
		Dir: home, Env: env, Files: []*os.File{stdin, stdout, stderr},
		Sys: &syscall.SysProcAttr{Setpgid: true},
	})
	if err != nil {
		return nil, err
	}
	return &process{child}, nil
}

// Keep the reaper alive after the supervisor's deadline so a late exit
// cannot leave a zombie. Its result channel is buffered.
func (p *process) wait(_ <-chan struct{}) exit {
	state, err := p.child.Wait()
	if err != nil {
		return exit{err: errors.Join(ErrTerminationUnresolved, err)}
	}
	if status := state.Sys().(syscall.WaitStatus); status.Signaled() {
		return exit{code: 128 + int(status.Signal())}
	}
	return exit{code: state.ExitCode()}
}

func (p *process) terminate() error {
	group := -p.child.Pid
	if err := unix.Kill(group, unix.SIGTERM); errors.Is(err, unix.ESRCH) {
		return nil
	}
	deadline := time.Now().Add(750 * time.Millisecond)
	for time.Now().Before(deadline) {
		if errors.Is(unix.Kill(group, 0), unix.ESRCH) {
			return nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Children can ignore TERM even if their shell has already exited.
	if err := unix.Kill(group, unix.SIGKILL); err != nil && !errors.Is(err, unix.ESRCH) {
		return err
	}
	return nil
}

// A finished command's group is never signalled, so there is nothing to release.
func (*process) release() {}

func (*process) close() {}
