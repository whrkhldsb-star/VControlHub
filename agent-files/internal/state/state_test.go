package state

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestExecutorNamespacesAndQuarantine(t *testing.T) {
	base := t.TempDir()
	open := func(hub, channel, token string) *Store {
		s, err := Open(base, hub, channel, token)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { s.Close() })
		return s
	}
	s := open("hub", "control", "token")
	if other, err := Open(base, "hub", "control", "token"); err == nil {
		other.Close()
		t.Fatal("second executor acquired lock")
	}
	open("other", "control", "token")
	open("hub", "files", "token")
	open("hub", "control", "rotated")
	if _, err := s.Begin("job"); err != nil {
		t.Fatal(err)
	}
	if err := s.Quarantine(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(s.Dir, "quarantine", "pending.json")); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if _, err := Open(base, "hub", "control", "token"); !errors.Is(err, ErrQuarantined) {
		t.Fatal(err)
	}
}

func TestCrashRecoveryAndReplay(t *testing.T) {
	base := t.TempDir()
	open := func() *Store {
		s, err := Open(base, "hub", "control", "token")
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	if _, err := s.Begin("interrupted"); err != nil {
		t.Fatal(err)
	}
	s.Close()
	s = open()
	if _, err := s.Recover(); !errors.Is(err, ErrUnknown) {
		t.Fatal(err)
	}
	if _, err := s.Begin("interrupted"); !errors.Is(err, ErrUnknown) {
		t.Fatal(err)
	}
	if _, err := s.Begin("finished"); err != nil {
		t.Fatal(err)
	}
	want := Result{JobID: "finished", Stdout: "private output", Stderr: "private diagnostic", ExitCode: 17}
	if err := s.Finish(want); err != nil {
		t.Fatal(err)
	}
	s.Close()
	s = open()
	if r, err := s.Recover(); err != nil || r == nil || *r != want {
		t.Fatal("lost receipt", err)
	}
	if err := s.Ack("other"); err == nil {
		t.Fatal("acknowledged wrong receipt")
	}
	if err := s.Ack("finished"); err != nil {
		t.Fatal(err)
	}
	checkTombstone(t, s, want)
	s.Close()
	s = open()
	defer s.Close()
	if r, err := s.Begin("finished"); err != nil || r == nil || *r != (Result{JobID: want.JobID, ExitCode: want.ExitCode}) {
		t.Fatal("duplicate", err)
	}
}

func checkTombstone(t *testing.T, s *Store, original Result) {
	t.Helper()
	data, err := os.ReadFile(s.history(original.JobID))
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	var ack tombstone
	if json.Unmarshal(data, &fields) != nil || len(fields) != 3 || fields["jobId"] == nil || fields["exitCode"] == nil || fields["acknowledgedAt"] == nil ||
		json.Unmarshal(data, &ack) != nil || ack.JobID != original.JobID || ack.ExitCode != original.ExitCode || ack.AcknowledgedAt.IsZero() {
		t.Fatal("unexpected acknowledgement contents")
	}
	entries, err := os.ReadDir(s.Dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() == "executor.lock" {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(s.Dir, entry.Name()))
		if err != nil || bytes.Contains(raw, []byte(original.Stdout)) || bytes.Contains(raw, []byte(original.Stderr)) {
			t.Fatal("raw output left in journal", entry.Name(), err)
		}
	}
}

func TestRecoverCompactsAcknowledgedHistory(t *testing.T) {
	s, err := Open(t.TempDir(), "hub", "control", "token")
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	old := Result{JobID: "prior", Stdout: "raw stdout", Stderr: "raw stderr", ExitCode: 3}
	if err := WriteJSON(s.history(old.JobID), record{ID: old.JobID, Result: &old}); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Recover(); err != nil || r != nil {
		t.Fatal("unexpected pending receipt", r, err)
	}
	checkTombstone(t, s, old)
}

func TestHistoryPruningPreservesUnknownAndPendingJobs(t *testing.T) {
	s, err := Open(t.TempDir(), "hub", "control", "token")
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	now := time.Now().UTC()
	jobID := func(n int) string { return fmt.Sprintf("ack-%d", n) }
	for n := range historyLimit + 2 {
		ack := tombstone{JobID: jobID(n), AcknowledgedAt: now.Add(time.Duration(n-historyLimit-2) * time.Minute)}
		data, err := json.Marshal(ack)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(s.history(ack.JobID), data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	unknown := s.history("unknown")
	if err := WriteJSON(unknown, record{ID: "unknown"}); err != nil {
		t.Fatal(err)
	}
	pending := Result{JobID: "pending", Stdout: "must replay", Stderr: "unacknowledged"}
	if err := WriteJSON(s.pending(), record{ID: pending.JobID, Result: &pending}); err != nil {
		t.Fatal(err)
	}
	old := now.Add(-2 * historyLifetime)
	for _, name := range []string{unknown, s.pending()} {
		if err := os.Chtimes(name, old, old); err != nil {
			t.Fatal(err)
		}
	}
	if r, err := s.Recover(); err != nil || r == nil || *r != pending {
		t.Fatal("lost pending receipt", r, err)
	}
	for n := range historyLimit + 2 {
		_, err := os.Stat(s.history(jobID(n)))
		if n < 2 && !errors.Is(err, os.ErrNotExist) || n >= 2 && err != nil {
			t.Fatal("incorrect count retention", n, err)
		}
	}
	if err := s.PruneHistory(now.Add(historyLifetime)); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(s.history(jobID(historyLimit + 1))); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("expired acknowledgement survived", err)
	}
	if r, err := s.Recover(); err != nil || r == nil || *r != pending {
		t.Fatal("pruned an unacknowledged receipt", r, err)
	}
	if err := s.Ack(pending.JobID); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Begin("unknown"); r != nil || !errors.Is(err, ErrUnknown) {
		t.Fatal("pruned an unresolved intent", r, err)
	}
}
