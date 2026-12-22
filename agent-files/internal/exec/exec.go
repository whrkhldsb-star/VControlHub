// Package exec supervises one command tree, including output inherited by children.
package exec

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	StdoutLimit = 8 << 20
	StderrLimit = 1 << 20
	pipeGrace   = time.Second
	reapGrace   = 2 * time.Second
	heldNotice  = "[agent] output written after the command ended was not collected: a process it left in the background kept the output open"
)

var ErrStopping = errors.New("service stopping")
var ErrTerminationUnresolved = errors.New("could not confirm command termination")

type Output struct {
	Stdout, Stderr string
	ExitCode       int
}

// Keep consuming both pipes after reaching the capture limit. A command
// writing continuously must never block on a full pipe or grow our buffers.
type capture struct {
	data  []byte
	limit int
}

func (w *capture) Write(p []byte) (int, error) {
	n := len(p)
	if room := w.limit - len(w.data); room > 0 {
		for len(p) > 0 && room > 0 {
			chunk := p[:min(len(p), room)]
			p = p[len(chunk):]
			if bytes.IndexByte(chunk, 0) >= 0 {
				chunk = bytes.ReplaceAll(chunk, []byte{0}, nil)
			}
			w.data = append(w.data, chunk...)
			room -= len(chunk)
		}
	}
	return n, nil
}

func Prefix(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	for limit > 0 && !utf8.RuneStart(s[limit]) {
		limit--
	}
	return s[:limit]
}

func (w *capture) text() string {
	return Prefix(strings.ToValidUTF8(string(w.data), "\uFFFD"), w.limit)
}

func environment() []string {
	var env []string
	for _, v := range os.Environ() {
		if strings.HasPrefix(strings.ToUpper(v), "VCH_") || strings.Contains(v, "vca_") || strings.Contains(v, "vcf_") {
			continue
		}
		env = append(env, v)
	}
	return env
}

type exit struct {
	code int
	err  error
}

// annotated ends what the command wrote with the Agent's own line, within the limit.
func annotated(diagnostics, notice string) string {
	if diagnostics == "" {
		return notice
	}
	return strings.TrimSuffix(Prefix(diagnostics, StderrLimit-len(notice)-1), "\n") + "\n" + notice
}

func interrupted(cause error, diagnostics string) Output {
	var result Output
	switch {
	case errors.Is(cause, context.DeadlineExceeded):
		result = Output{ExitCode: 124, Stderr: "Agent command timed out"}
	case errors.Is(cause, ErrStopping):
		result = Output{ExitCode: 143, Stderr: "Agent stopped (service stop or restart) while the command ran"}
	default:
		result = Output{ExitCode: 130, Stderr: "Agent command cancelled"}
	}
	result.Stderr = annotated(diagnostics, result.Stderr)
	return result
}

func stopAndReap(terminate func() error, done <-chan exit, grace time.Duration) exit {
	stopErr := terminate()
	select {
	case status := <-done:
		if err := errors.Join(stopErr, status.err); err != nil {
			return exit{err: errors.Join(ErrTerminationUnresolved, err)}
		}
		return status
	case <-time.After(grace):
		return exit{err: errors.Join(ErrTerminationUnresolved, stopErr)}
	}
}

// Run only returns a terminal output after Wait confirms process exit. A
// supervision error leaves the intent unresolved, so no stop is acknowledged.
func Run(parent context.Context, command string, timeout time.Duration) (Output, error) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	if ctx.Err() != nil {
		return interrupted(context.Cause(ctx), ""), nil
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		return Output{}, err
	}
	errR, errW, err := os.Pipe()
	if err != nil {
		outR.Close()
		outW.Close()
		return Output{}, err
	}
	defer outR.Close()
	defer errR.Close()
	child, err := start(command, outW, errW)
	outW.Close()
	errW.Close()
	if err != nil {
		if errors.Is(err, ErrTerminationUnresolved) {
			return Output{}, err
		}
		return Output{ExitCode: 126, Stderr: "Agent could not start the command"}, nil
	}
	defer child.close()
	out, diagnostics := capture{limit: StdoutLimit}, capture{limit: StderrLimit}
	var pumps sync.WaitGroup
	pumps.Go(func() { io.Copy(&out, outR) })
	pumps.Go(func() { io.Copy(&diagnostics, errR) })
	drained := make(chan struct{})
	go func() { pumps.Wait(); close(drained) }()
	done := make(chan exit, 1)
	stopWait := make(chan struct{})
	defer close(stopWait)
	go func() { done <- child.wait(stopWait) }()
	var status exit
	var cause error
	select {
	case status = <-done:
	case <-ctx.Done():
		cause = context.Cause(ctx)
		status = stopAndReap(child.terminate, done, reapGrace)
	}
	if status.err != nil {
		return Output{}, status.err
	}
	// A descendant may own a pipe after the shell exits. Cancellation
	// during that grace period must still reach the rest of the group.
	cancelled := ctx.Done()
	if cause != nil {
		cancelled = nil
	}
	held := false
	select {
	case <-drained:
	case <-cancelled:
		cause = context.Cause(ctx)
		if err := child.terminate(); err != nil {
			return Output{}, errors.Join(ErrTerminationUnresolved, err)
		}
	case <-time.After(pipeGrace):
		held = true
	}
	outR.Close()
	errR.Close()
	<-drained
	result := Output{Stderr: diagnostics.text(), ExitCode: max(-1, min(255, status.code))}
	if cause != nil {
		result = interrupted(cause, result.Stderr)
	} else {
		child.release()
		if held {
			result.Stderr = annotated(result.Stderr, heldNotice)
		}
	}
	result.Stdout = out.text()
	return result, nil
}
