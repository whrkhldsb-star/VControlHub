package state

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

type Result struct {
	JobID    string `json:"jobId"`
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	ExitCode int    `json:"exitCode"`
}

// One outstanding job per executor. A nil result is an intent, never proof
// that the process exited. Preserve it for reconciliation across restarts.
type record struct {
	ID     string  `json:"id"`
	Result *Result `json:"result,omitempty"`
}

var ErrUnknown = errors.New("interrupted command has unknown outcome")

func (s *Store) pending() string          { return filepath.Join(s.Dir, "pending.json") }
func (s *Store) history(id string) string { return filepath.Join(s.Dir, "job-"+digest(id)+".json") }

func readRecord(name string) (*record, error) {
	data, err := os.ReadFile(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var r record
	if json.Unmarshal(data, &r) != nil || r.ID == "" || (r.Result != nil && r.ID != r.Result.JobID) {
		return nil, errors.New("invalid command journal")
	}
	return &r, nil
}

func (s *Store) Recover() (*Result, error) {
	r, err := readRecord(s.pending())
	if err != nil || r == nil {
		return nil, err
	}
	if r.Result != nil {
		return r.Result, nil
	}
	if err := Replace(s.pending(), s.history(r.ID)); err != nil {
		return nil, err
	}
	return nil, ErrUnknown
}

// Begin either requeues the exact recorded result or durably claims a new ID.
// An interrupted job never generates a synthetic terminal acknowledgement.
func (s *Store) Begin(id string) (*Result, error) {
	if _, err := os.Lstat(s.pending()); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return nil, err
		}
		return nil, errors.New("another job is pending")
	}
	prior, err := readRecord(s.history(id))
	if err != nil {
		return nil, err
	}
	if prior != nil {
		if prior.ID != id || prior.Result == nil {
			return nil, ErrUnknown
		}
		return prior.Result, WriteJSON(s.pending(), prior)
	}
	return nil, WriteJSON(s.pending(), record{ID: id})
}

func (s *Store) Finish(result Result) error {
	intent, err := readRecord(s.pending())
	if err != nil {
		return err
	}
	if intent == nil || intent.ID != result.JobID || intent.Result != nil {
		return errors.New("missing matching job intent")
	}
	return WriteJSON(s.pending(), record{ID: result.JobID, Result: &result})
}

func (s *Store) Ack(id string) error {
	r, err := readRecord(s.pending())
	if err != nil {
		return err
	}
	if r == nil || r.Result == nil || id != r.ID {
		return errors.New("missing matching terminal receipt")
	}
	return Replace(s.pending(), s.history(id))
}
