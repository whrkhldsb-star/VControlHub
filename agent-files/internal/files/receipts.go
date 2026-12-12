package files

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path"
	"time"
)

var uncertain = errors.New("filesystem mutation has unknown outcome")

// Keep the hub's write fence even when the underlying error is cancellation,
// an identity change, or another error that normally has a definitive result.
func afterMutation(err error) error {
	if err == nil || errors.Is(err, uncertain) {
		return err
	}
	return errors.Join(uncertain, err)
}

func (s share) syncDirectory(dir *os.File) error {
	if s.syncDir != nil {
		return s.syncDir(dir)
	}
	return syncDirectory(dir)
}

func readOperation(op string) bool {
	return op == "stat" || op == "list" || op == "read" || op == "checksum"
}

func (s share) jobMarker(id string) string {
	return path.Join(s.stageDir(), "job-"+digest([]byte(id)))
}

// The exclusive intent survives a restart. A delivered job without a final
// receipt has an unknown outcome and must never repeat its filesystem write.
func (s share) dispatch(ctx context.Context, job work) (result, error) {
	op := job.Operation
	if job.RemainingMs > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, op.deadline)
		defer cancel()
	}
	op.ctx = ctx
	if readOperation(op.Op) || !s.writable {
		return s.handle(op)
	}
	if job.ID == "" || len(job.ID) > 64 {
		return result{}, invalid
	}
	if err := s.ensureStageDir(); err != nil {
		return result{}, err
	}
	marker := s.jobMarker(job.ID)
	if err := s.saveIntent(marker, job.ID); err != nil {
		if !errors.Is(err, fs.ErrExist) {
			return result{}, err
		}
		var stored receipt
		if s.readIntent(marker, &stored) && stored.ID == job.ID {
			return stored.Result, nil
		}
		return result{Error: "unknown"}, nil
	}
	if err := s.replaceRecord(path.Join(s.stageDir(), "pending-receipt"), job.ID); err != nil {
		return result{}, err
	}
	answer, err := s.handle(op)
	if err != nil {
		answer = result{Error: errorCode(err)}
	}
	if err := s.replaceRecord(marker, receipt{ID: job.ID, Result: answer}); err != nil {
		// The write may already be visible. Only a durable terminal record
		// authorizes clearing the hub's write fence.
		answer = result{Error: errorCode(uncertain)}
		if errors.Is(err, uncertain) {
			// The rename succeeded but its sync failed. Best effort also
			// fence a redelivery that can already see the replacement.
			s.replaceRecord(marker, receipt{ID: job.ID, Result: answer})
		}
	}
	return answer, nil
}

func (s share) replaceRecord(name string, value any) error {
	// A process killed before rename must not block the next receipt.
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	temp := path.Join(s.stageDir(), "receipt-tmp-"+hex.EncodeToString(nonce[:]))
	f, err := s.openRegular(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY)
	if err != nil {
		return err
	}
	err = json.NewEncoder(f).Encode(value)
	err = errors.Join(err, f.Sync(), f.Close())
	if err == nil {
		err = s.renamePinned(temp, name, true)
	}
	if err != nil {
		s.removeMarker(temp)
	}
	return err
}

func (s share) pendingReceipt() *receipt {
	var id string
	if !s.readIntent(path.Join(s.stageDir(), "pending-receipt"), &id) || id == "" || len(id) > 64 {
		return nil
	}
	var pending receipt
	if s.readIntent(s.jobMarker(id), &pending) && pending.ID == id {
		return &pending
	}
	return &receipt{ID: id, Result: result{Error: "unknown"}}
}

func (s share) expireJob(name string, modified, now time.Time) {
	if now.Sub(modified) > 48*time.Hour {
		var record receipt
		if s.readIntent(path.Join(s.stageDir(), name), &record) && record.ID != "" && record.Result.Error != "unknown" {
			s.removeMarker(name)
		}
	}
}

func (s share) quarantine() error {
	if err := s.stage.Mkdir("quarantine", 0700); err != nil && !errors.Is(err, fs.ErrExist) {
		return err
	}
	if err := s.syncRoot(s.stage); err != nil {
		return err
	}
	// The directory itself is the durable revocation marker. Keep the
	// original per-pairing lock and use only the pinned stage handle.
	pending := s.pendingReceipt()
	if err := s.stage.Rename("pending-receipt", "quarantine/pending-receipt"); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if pending != nil {
		marker := path.Base(s.jobMarker(pending.ID))
		if err := s.stage.Rename(marker, path.Join("quarantine", marker)); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
	}
	q, err := s.stage.OpenRoot("quarantine")
	if err != nil {
		return err
	}
	defer q.Close()
	return errors.Join(s.syncRoot(q), s.syncRoot(s.stage))
}
