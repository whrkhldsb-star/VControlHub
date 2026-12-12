package state

import (
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	historyLifetime = 48 * time.Hour
	historyLimit    = 512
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

type tombstone struct {
	JobID          string    `json:"jobId"`
	ExitCode       int       `json:"exitCode"`
	AcknowledgedAt time.Time `json:"acknowledgedAt"`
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
	if s.acknowledged == nil {
		if err := s.loadHistory(); err != nil {
			return nil, err
		}
	}
	if err := s.PruneHistory(time.Now()); err != nil {
		log.Printf("state history prune deferred: %v", err)
	}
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

// Begin requeues only the exit code for an already acknowledged command.
// An interrupted job never generates a synthetic terminal acknowledgement.
func (s *Store) Begin(id string) (*Result, error) {
	if _, err := os.Lstat(s.pending()); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return nil, err
		}
		return nil, errors.New("another job is pending")
	}
	if s.acknowledged == nil {
		if err := s.loadHistory(); err != nil {
			return nil, err
		}
	}
	if err := s.PruneHistory(time.Now()); err != nil {
		log.Printf("state history prune deferred: %v", err)
	}
	for _, prior := range s.acknowledged {
		if prior.JobID == id {
			result := &Result{JobID: id, ExitCode: prior.ExitCode}
			return result, WriteJSON(s.pending(), record{ID: id, Result: result})
		}
	}
	if _, err := os.Lstat(s.history(id)); err == nil {
		return nil, ErrUnknown
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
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
	// Commit duplicate suppression before removing the only replayable copy.
	ack := tombstone{JobID: id, ExitCode: r.Result.ExitCode, AcknowledgedAt: time.Now().UTC()}
	if err := WriteJSON(s.history(id), ack); err != nil {
		return err
	}
	if err := Remove(s.pending()); err != nil {
		return err
	}
	if s.acknowledged != nil {
		s.acknowledged = slices.DeleteFunc(s.acknowledged, func(t tombstone) bool { return t.JobID == id })
		s.acknowledged = append(s.acknowledged, ack)
		slices.SortStableFunc(s.acknowledged, byAcknowledgement)
	}
	if err := s.PruneHistory(ack.AcknowledgedAt); err != nil {
		log.Printf("state history prune deferred: %v", err)
	}
	return nil
}

func byAcknowledgement(a, b tombstone) int {
	return a.AcknowledgedAt.Compare(b.AcknowledgedAt)
}

// The executor lock gives this store exclusive ownership of the journal.
// Index only positively identified acknowledgements, once per process.
func (s *Store) loadHistory() error {
	files, err := os.ReadDir(s.Dir)
	if err != nil {
		return err
	}
	acks := make([]tombstone, 0)
	for _, file := range files {
		if !file.Type().IsRegular() || !strings.HasPrefix(file.Name(), "job-") || !strings.HasSuffix(file.Name(), ".json") {
			continue
		}
		name := filepath.Join(s.Dir, file.Name())
		data, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		var saved struct {
			tombstone
			record
		}
		if json.Unmarshal(data, &saved) != nil {
			continue
		}
		if saved.ID != "" {
			// Older agents moved acknowledged receipts here verbatim. An
			// intent has no result and must remain available for reconciliation.
			if saved.Result == nil || saved.Result.JobID != saved.ID || s.history(saved.ID) != name {
				continue
			}
			info, err := file.Info()
			if err != nil {
				return err
			}
			saved.tombstone = tombstone{saved.ID, saved.Result.ExitCode, info.ModTime().UTC()}
			if err := WriteJSON(name, saved.tombstone); err != nil {
				return err
			}
		}
		if saved.JobID != "" && !saved.AcknowledgedAt.IsZero() && s.history(saved.JobID) == name {
			acks = append(acks, saved.tombstone)
		}
	}
	slices.SortStableFunc(acks, byAcknowledgement)
	s.acknowledged = acks
	return nil
}

func (s *Store) PruneHistory(now time.Time) error {
	if s.acknowledged == nil {
		if err := s.loadHistory(); err != nil {
			return err
		}
	}
	var firstErr error
	kept := s.acknowledged[:0]
	for i, entry := range s.acknowledged {
		remaining := len(kept) + (len(s.acknowledged) - i)
		if remaining <= historyLimit && now.Sub(entry.AcknowledgedAt) < historyLifetime {
			kept = append(kept, s.acknowledged[i:]...)
			break
		}
		if err := Remove(s.history(entry.JobID)); err != nil {
			if firstErr == nil {
				firstErr = err
			}
			kept = append(kept, entry)
			continue
		}
	}
	s.acknowledged = kept
	return firstErr
}
