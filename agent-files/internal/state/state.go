// Package state owns the Agent's private durable data and executor locks.
package state

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"vcontrolhub/agent-files/internal/transport"
)

func digest(s string) string {
	d := sha256.Sum256([]byte(s))
	return hex.EncodeToString(d[:])
}

var ErrLocked = errors.New("another agent owns this executor")

func Lock(dir string) (*os.File, error) {
	f, err := os.OpenFile(filepath.Join(dir, "executor.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err = LockFile(f); err != nil {
		f.Close()
		return nil, ErrLocked
	}
	return f, nil
}

// A successful write includes the directory entry, not just the file data.
func WriteJSON(name string, value any) error {
	f, err := os.CreateTemp(filepath.Dir(name), ".state-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(value)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	return Replace(f.Name(), name)
}

func Remove(name string) error {
	if err := os.Remove(name); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	return SyncDir(filepath.Dir(name))
}

type Store struct {
	Dir           string
	lock          *os.File
	acknowledged  []tombstone
	RemoveHistory func(string) error
	pruneWarning  transport.Warning
}

var ErrQuarantined = errors.New("credential quarantined")

func Open(base, hub, channel, token string) (*Store, error) {
	dir := filepath.Join(base, digest(hub+"\x00"+channel+"\x00"+digest(token)))
	if err := EnsurePrivate(dir); err != nil {
		return nil, err
	}
	lock, err := Lock(dir)
	if err != nil {
		return nil, err
	}
	s := &Store{Dir: dir, lock: lock, RemoveHistory: Remove}
	if _, err := os.Lstat(filepath.Join(dir, "quarantine")); !errors.Is(err, os.ErrNotExist) {
		lock.Close()
		if err != nil {
			return nil, err
		}
		return nil, ErrQuarantined
	}
	return s, nil
}

func (s *Store) Close() error { return s.lock.Close() }

func (s *Store) Quarantine() error {
	dir := filepath.Join(s.Dir, "quarantine")
	if err := EnsurePrivate(dir); err != nil {
		return err
	}
	if err := Replace(s.pending(), filepath.Join(dir, "pending.json")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return SyncDir(s.Dir)
}
