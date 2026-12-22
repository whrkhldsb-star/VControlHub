package exec

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"
	"unicode/utf8"

	"vcontrolhub/agent-files/internal/state"
)

func TestChildProcess(t *testing.T) {
	switch os.Getenv("AGENT_TEST_CHILD") {
	case "output":
		if os.Getenv("SECRET_FIXTURE") != "" {
			os.Exit(23)
		}
		fmt.Fprint(os.Stdout, "å\x00界"+strings.Repeat("x", StdoutLimit))
		fmt.Fprint(os.Stderr, "error\x00"+strings.Repeat("y", StderrLimit))
		os.Exit(17)
	case "tree":
		signal.Ignore(syscall.SIGTERM)
		marker := os.Getenv("AGENT_TEST_MARKER")
		lock, err := state.Lock(filepath.Dir(marker))
		fmt.Fprintln(os.Stderr, "child diagnostic")
		if err != nil || os.WriteFile(marker, []byte("ready"), 0600) != nil {
			os.Exit(24)
		}
		time.Sleep(30 * time.Second)
		lock.Close()
		os.Exit(0)
	case "leftover":
		marker := os.Getenv("AGENT_TEST_MARKER")
		for range 500 {
			if _, err := os.Stat(marker + ".go"); err == nil {
				os.WriteFile(marker, []byte("still running"), 0600)
				os.Exit(0)
			}
			time.Sleep(20 * time.Millisecond)
		}
		os.Exit(0)
	}
}

func helper(t *testing.T, mode string) string {
	t.Helper()
	t.Setenv("AGENT_TEST_CHILD", mode)
	file, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	return `"` + file + `" -test.run=TestChildProcess`
}

func TestBoundedPipesAndUTF8(t *testing.T) {
	t.Setenv("SECRET_FIXTURE", "vca_secret")
	out, err := Run(context.Background(), helper(t, "output"), 20*time.Second)
	if err != nil || out.ExitCode != 17 || len(out.Stdout) != StdoutLimit || len(out.Stderr) != StderrLimit || !strings.HasPrefix(out.Stdout, "å界") || !strings.HasPrefix(out.Stderr, "errory") {
		t.Fatal(err, out.ExitCode, len(out.Stdout), len(out.Stderr))
	}
	c := capture{limit: 4}
	c.Write([]byte("字字"))
	if !utf8.ValidString(c.text()) || !strings.HasPrefix(c.text(), "字") {
		t.Fatal("split UTF-8")
	}
}

func TestTreeTermination(t *testing.T) {
	for _, test := range []struct {
		name   string
		code   int
		cause  error
		notice string
	}{
		{"timeout", 124, nil, "Agent command timed out"},
		{"cancel", 130, context.Canceled, "Agent command cancelled"},
		{"stop", 143, ErrStopping, "Agent stopped (service stop or restart) while the command ran"},
	} {
		t.Run(test.name, func(t *testing.T) {
			marker := filepath.Join(t.TempDir(), "marker")
			t.Setenv("AGENT_TEST_MARKER", marker)
			ctx, cancel := context.WithCancelCause(context.Background())
			defer cancel(context.Canceled)
			timeout := 5 * time.Second
			if test.cause != nil {
				timeout = 10 * time.Second
				go func() {
					for ctx.Err() == nil {
						if _, err := os.Stat(marker); err == nil {
							cancel(test.cause)
							return
						}
						time.Sleep(10 * time.Millisecond)
					}
				}()
			}
			cmd := helper(t, "tree")
			if runtime.GOOS == "linux" {
				cmd += "; exit $?"
			}
			result, err := Run(ctx, cmd, timeout)
			if err != nil || result.ExitCode != test.code || result.Stderr != "child diagnostic\n"+test.notice {
				t.Fatal(result, err)
			}
			data, err := os.ReadFile(marker)
			if err != nil || string(data) != "ready" {
				t.Fatal("child never started", err)
			}
			// The child holds this lock for its entire lifetime, including
			// after its shell has exited. Check before accepting the result.
			lock, err := state.Lock(filepath.Dir(marker))
			if err != nil {
				t.Fatal("child survived", err)
			}
			lock.Close()
		})
	}
}

func TestInterruptionReservesSpaceForNotice(t *testing.T) {
	result := interrupted(context.Canceled, strings.Repeat("界", StderrLimit/3))
	if len(result.Stderr) > StderrLimit || !utf8.ValidString(result.Stderr) ||
		!strings.HasPrefix(result.Stderr, "界") || !strings.HasSuffix(result.Stderr, "\nAgent command cancelled") {
		t.Fatalf("invalid cancellation diagnostics (%d bytes)", len(result.Stderr))
	}
}

func TestTerminationRequiresBoundedReap(t *testing.T) {
	failure := errors.New("termination failed")
	done := make(chan exit, 1)
	for _, err := range []error{nil, failure} {
		start := time.Now()
		status := stopAndReap(func() error { return err }, done, 20*time.Millisecond)
		if !errors.Is(status.err, ErrTerminationUnresolved) || time.Since(start) > time.Second {
			t.Fatal("unconfirmed exit", status.err)
		}
	}
	done <- exit{code: 1}
	status := stopAndReap(func() error { return failure }, done, time.Second)
	if !errors.Is(status.err, ErrTerminationUnresolved) || !errors.Is(status.err, failure) {
		t.Fatal("shell exited but tree termination failed", status.err)
	}
}

// A program that a command starts for good goes on when the command ends, whether
// or not it kept the command's output, which holds up the result only briefly.
func TestLeftoverProcessGoesOn(t *testing.T) {
	redirect, quiet := " >/dev/null 2>&1", ""
	if runtime.GOOS == "windows" {
		// What cmd.exe starts holds the command's own output as well, redirected or not.
		redirect, quiet = " >nul 2>&1", heldNotice
	}
	for _, test := range []struct{ name, redirect, stderr string }{
		{"with its own output", redirect, quiet},
		{"keeping the command's output", "", heldNotice},
	} {
		t.Run(test.name, func(t *testing.T) {
			marker := filepath.Join(t.TempDir(), "marker")
			t.Setenv("AGENT_TEST_MARKER", marker)
			cmd := helper(t, "leftover") + test.redirect
			if runtime.GOOS == "windows" {
				cmd = `start "" /b ` + cmd
			} else {
				cmd += " &"
			}
			start := time.Now()
			result, err := Run(context.Background(), cmd, 10*time.Second)
			if err != nil || result.ExitCode != 0 || result.Stderr != test.stderr || time.Since(start) > 8*time.Second {
				t.Fatal(result, err)
			}
			// Only now is it told to write: a process that ended with the command cannot.
			if err := os.WriteFile(marker+".go", nil, 0600); err != nil {
				t.Fatal(err)
			}
			for deadline := time.Now().Add(8 * time.Second); ; time.Sleep(20 * time.Millisecond) {
				if data, err := os.ReadFile(marker); err == nil && string(data) == "still running" {
					return
				}
				if time.Now().After(deadline) {
					t.Fatal("the process ended with the command that started it")
				}
			}
		})
	}
}

func TestStartFailure(t *testing.T) {
	result, err := Run(context.Background(), "bad\x00command", time.Second)
	if err != nil || result.ExitCode != 126 {
		t.Fatal(result, err)
	}
}
