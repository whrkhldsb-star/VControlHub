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
)

var ErrStopping = errors.New("service stopping")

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

func interrupted(cause error) Output {
	switch {
	case errors.Is(cause, context.DeadlineExceeded):
		return Output{ExitCode: 124, Stderr: "Agent command timed out"}
	case errors.Is(cause, ErrStopping):
		return Output{ExitCode: 143, Stderr: "Agent stopped (service stop or restart) while the command ran"}
	default:
		return Output{ExitCode: 130, Stderr: "Agent command cancelled"}
	}
}

// Run only returns a terminal output after Wait confirms process exit. A
// supervision error leaves the intent unresolved, so no stop is acknowledged.
func Run(parent context.Context, command string, timeout time.Duration) (Output, error) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	if ctx.Err() != nil {
		return interrupted(context.Cause(ctx)), nil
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
	child, err := start(command, outW, errW)
	outW.Close()
	errW.Close()
	if err != nil {
		outR.Close()
		errR.Close()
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
	go func() { done <- child.wait() }()
	var status exit
	var cause, stopErr error
	select {
	case status = <-done:
	case <-ctx.Done():
		cause = context.Cause(ctx)
		stopErr = child.terminate()
		status = <-done
	}
	// A descendant may own a pipe after the shell exits. Cancellation
	// during that grace period must still reach the rest of the group.
	cancelled := ctx.Done()
	if cause != nil {
		cancelled = nil
	}
	select {
	case <-drained:
	case <-cancelled:
		cause = context.Cause(ctx)
		stopErr = child.terminate()
	case <-time.After(pipeGrace):
	}
	outR.Close()
	errR.Close()
	<-drained
	if err := errors.Join(status.err, stopErr); err != nil {
		return Output{}, err
	}
	result := Output{Stderr: diagnostics.text(), ExitCode: max(-1, min(255, status.code))}
	if cause != nil {
		result = interrupted(cause)
	}
	result.Stdout = out.text()
	return result, nil
}
