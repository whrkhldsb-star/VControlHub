package files

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"time"
)

func (s share) cleanup(now time.Time) {
	s.recoverDeletions()
	stageDir := s.stageDir()
	var active string
	if pending := s.pendingReceipt(); pending != nil {
		active = path.Base(s.jobMarker(pending.ID))
	}
	private, err := s.openStageDirectory()
	if err != nil {
		return
	}
	defer private.Close()
	d, err := private.Open(".")
	if err != nil {
		return
	}
	defer d.Close()
	for {
		entries, err := d.ReadDir(128)
		for _, e := range entries {
			st, err := private.Lstat(e.Name())
			if err != nil || !st.Mode().IsRegular() {
				continue
			}
			if key, ok := strings.CutPrefix(e.Name(), "job-"); ok && validDigest(key) {
				if e.Name() != active {
					s.expireJob(e.Name(), st.ModTime(), now)
				}
			} else if key, ok := strings.CutPrefix(e.Name(), "publish-"); ok && validDigest(key) {
				s.recoverUpload(path.Join(stageDir, e.Name()), key)
			} else if key, ok := strings.CutPrefix(e.Name(), "upload-"); ok && validDigest(key) && now.Sub(st.ModTime()) > 48*time.Hour {
				s.expireUpload(path.Join(stageDir, e.Name()), key)
			} else if key, ok := strings.CutPrefix(e.Name(), "plain-"); ok && validDigest(key) {
				s.recoverPlainCopy(path.Join(stageDir, e.Name()), key, now.Sub(st.ModTime()) > 48*time.Hour)
			} else if now.Sub(st.ModTime()) > 48*time.Hour {
				name := path.Join(stageDir, e.Name())
				if validDigest(e.Name()) || strings.HasPrefix(e.Name(), "receipt-tmp-") {
					s.removeMarker(name)
				} else if key, ok := strings.CutPrefix(e.Name(), "copy-"); ok && validDigest(key) {
					s.cleanupCopy(name, key)
				}
			}
		}
		if err != nil {
			return
		}
	}
}

// Return the staged handle's identity only after publishing and closing it.
func (s share) publishVerifiedUpload(op operation, parent *os.Root, tmp string) (_ fs.FileInfo, err error) {
	f, err := (share{root: parent}).openRegular(tmp, os.O_RDWR)
	if err != nil {
		return nil, err
	}
	published := false
	defer func() {
		err = errors.Join(err, f.Close())
		if published {
			err = afterMutation(err)
		}
	}()
	hash := sha256.New()
	n, err := io.Copy(hash, operationReader{op, f})
	if err != nil {
		return nil, err
	}
	if n != op.Size || hex.EncodeToString(hash.Sum(nil)) != op.Digest {
		return nil, changed
	}
	if err := s.publishChecked(op, parent, f, tmp); err != nil {
		return nil, err
	}
	published = true
	return f.Stat()
}

// Capture the checked regular file under a private name and recheck it. A writer
// arriving during verification wins the no-replace link. Keep any displaced
// inode whose restoration conflicts so it can be recovered by operation ID.
func (s share) publishChecked(op operation, parent *os.Root, stage *os.File, tmp string) (err error) {
	if err := op.beforeWrite(); err != nil {
		return err
	}
	if op.Version == "" || op.jobID == "" || op.deadline.IsZero() {
		return changed
	}
	key := digest([]byte(s.namespace + "\x00" + op.jobID))
	if err := stage.Sync(); err != nil {
		return err
	}
	marker := path.Join(s.stageDir(), "publish-"+key)
	backup := ".vch-publish-" + key
	pinned := share{root: parent, syncDir: s.syncDir}
	name := path.Base(op.Path)
	stageID, err := directoryID(stage)
	if err != nil {
		return err
	}
	record := publishIntent{Path: op.Path, Digest: op.Digest, Job: op.jobID, StageID: stageID}
	if err := s.saveIntent(marker, record); err != nil {
		return err
	}
	displaced := false
	defer func() {
		if cleanup := s.recoverUpload(marker, key); cleanup != nil && (displaced || err == nil) {
			err = afterMutation(errors.Join(err, cleanup))
		}
	}()
	if op.Version != "absent" {
		before, err := pinned.openRegular(name, os.O_RDONLY)
		if err != nil {
			return changed
		}
		defer before.Close()
		st, err := before.Stat()
		if err != nil || !s.matchesVersion(op.Path, st, before, op.Version) {
			return changed
		}
		prior := sha256.New()
		if _, err := io.Copy(prior, operationReader{op, before}); err != nil {
			return err
		}
		st, err = before.Stat()
		if err != nil || !s.matchesVersion(op.Path, st, before, op.Version) {
			return changed
		}
		if err := op.beforeWrite(); err != nil {
			return err
		}
		if err := pinned.renamePinned(name, backup, false); err != nil {
			return err
		}
		displaced = true
		after, err := pinned.openRegular(backup, os.O_RDONLY)
		if err != nil {
			return changed
		}
		defer after.Close()
		captured, err := after.Stat()
		if err != nil || !os.SameFile(captured, st) {
			return changed
		}
		hash := sha256.New()
		if _, err := io.Copy(hash, operationReader{op, after}); err != nil {
			return err
		}
		if !bytes.Equal(hash.Sum(nil), prior.Sum(nil)) {
			return changed
		}
	}
	if err := op.beforeWrite(); err != nil {
		return err
	}
	return publishOpenFile(parent, stage, tmp, name)
}
