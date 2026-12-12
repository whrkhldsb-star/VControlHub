package exec

import (
	"context"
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
		if err != nil || os.WriteFile(marker, []byte("ready"), 0600) != nil {
			os.Exit(24)
		}
		time.Sleep(30 * time.Second)
		lock.Close()
		os.Exit(0)
	case "pipe":
		time.Sleep(10 * time.Second)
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
		name  string
		code  int
		cause error
	}{
		{"timeout", 124, nil}, {"cancel", 130, context.Canceled}, {"stop", 143, ErrStopping},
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
			if err != nil || result.ExitCode != test.code {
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

func TestInheritedPipeDeadline(t *testing.T) {
	cmd := helper(t, "pipe")
	if runtime.GOOS == "windows" {
		cmd = `start "" /b ` + cmd
	} else {
		cmd += " &"
	}
	start := time.Now()
	result, err := Run(context.Background(), cmd, 10*time.Second)
	if err != nil || result.ExitCode != 0 || time.Since(start) > 8*time.Second {
		t.Fatal(result, err)
	}
}

func TestStartFailure(t *testing.T) {
	result, err := Run(context.Background(), "bad\x00command", time.Second)
	if err != nil || result.ExitCode != 126 {
		t.Fatal(result, err)
	}
}
