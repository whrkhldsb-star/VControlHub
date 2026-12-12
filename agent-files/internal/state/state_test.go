package state

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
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
	want := Result{JobID: "finished", Stdout: "output"}
	if err := s.Finish(want); err != nil {
		t.Fatal(err)
	}
	s.Close()
	s = open()
	defer s.Close()
	if r, err := s.Recover(); err != nil || r == nil || *r != want {
		t.Fatal("lost receipt", err)
	}
	if err := s.Ack("other"); err == nil {
		t.Fatal("acknowledged wrong receipt")
	}
	if err := s.Ack("finished"); err != nil {
		t.Fatal(err)
	}
	if r, err := s.Begin("finished"); err != nil || r == nil || *r != want {
		t.Fatal("duplicate", err)
	}
}
