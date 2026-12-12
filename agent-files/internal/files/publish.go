package files

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"time"
)

type publishIntent struct {
	Path, Digest, Job, StageID string
}

// Persist the complete intent before moving any public name.
func (s share) saveIntent(marker string, value any) error {
	f, err := s.openRegular(marker, os.O_CREATE|os.O_EXCL|os.O_WRONLY)
	if err != nil {
		return err
	}
	err = json.NewEncoder(f).Encode(value)
	return errors.Join(err, f.Sync(), f.Close(), s.syncParent(marker))
}

func (s share) trackUpload(key, target string) error {
	name := path.Join(s.stageDir(), "upload-"+key)
	err := s.saveIntent(name, target)
	if errors.Is(err, fs.ErrExist) {
		d, err := s.openStageDirectory()
		if err != nil {
			return err
		}
		defer d.Close()
		return d.Chtimes(path.Base(name), time.Now(), time.Now())
	}
	return err
}

// Keep the previous version's resumable bytes until their copy on the target
// filesystem is complete. Repeating this after an interrupted migration is safe.
func (s share) relocateLegacyUpload(op operation, key, stage string) (err error) {
	legacy := path.Join(s.stageDir(), key)
	source, err := s.openRegular(legacy, os.O_RDONLY)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer func() {
		err = errors.Join(err, source.Close())
		if err == nil {
			err = s.removeMarker(legacy)
		}
	}()
	info, err := source.Stat()
	if err != nil {
		return err
	}
	if info.Size() > op.Size {
		return changed
	}
	if err := s.trackUpload(key, op.Path); err != nil {
		return err
	}
	dest, err := s.openRegular(stage, os.O_CREATE|os.O_RDWR)
	if err != nil {
		return err
	}
	// openRegular checked the link count before the private stage is truncated.
	if err = dest.Truncate(0); err == nil {
		_, err = io.CopyN(dest, operationReader{op, source}, info.Size())
	}
	return errors.Join(err, dest.Sync(), dest.Close(), s.syncParent(stage))
}

func (s share) readIntent(marker string, value any) bool {
	f, err := s.openRegular(marker, os.O_RDONLY)
	if err != nil {
		return false
	}
	defer f.Close()
	return json.NewDecoder(io.LimitReader(f, 16384)).Decode(value) == nil
}

func (s share) expireUpload(marker, key string) {
	var target string
	if !s.readIntent(marker, &target) || !validPath(target) || s.check(path.Dir(target), false) != nil {
		return
	}
	tmp := path.Join(path.Dir(target), ".vch-upload-"+key)
	info, err := s.root.Lstat(tmp)
	if err == nil && info.Mode().IsRegular() && time.Since(info.ModTime()) < 48*time.Hour {
		return
	}
	if err := s.root.Remove(tmp); err == nil || errors.Is(err, fs.ErrNotExist) {
		s.removeMarker(marker)
	}
}

// Reconstruct the phase from the recorded inode and names. A competing
// writer keeps its name; retain the displaced original when rollback conflicts.
func (s share) recoverUpload(marker, key string) error {
	var rec publishIntent
	if !s.readIntent(marker, &rec) || !validPath(rec.Path) || rec.Path == "." || !validDigest(rec.Digest) ||
		digest([]byte(s.namespace+"\x00"+rec.Job)) != key || s.check(path.Dir(rec.Path), false) != nil {
		return changed
	}
	parent, err := s.openParent(rec.Path)
	if err != nil {
		return err
	}
	defer parent.Close()
	pinned := share{root: parent, syncDir: s.syncDir}
	name := path.Base(rec.Path)
	upload := digest([]byte(s.namespace + "\x00" + rec.Path + "\x00" + rec.Digest))
	tmp := ".vch-upload-" + upload
	backup := ".vch-publish-" + key
	public, err := parent.Lstat(name)
	missing := errors.Is(err, fs.ErrNotExist)
	if err != nil && !missing {
		return err
	}
	if !missing && public.Mode().IsRegular() {
		f, err := parent.OpenFile(name, os.O_RDONLY|safeOpenFlags, 0)
		if err != nil {
			return err
		}
		id, err := directoryID(f)
		f.Close()
		if err != nil {
			return err
		}
		if id == rec.StageID {
			stage, err := parent.Lstat(tmp)
			if err == nil && os.SameFile(stage, public) {
				err = parent.Remove(tmp)
			}
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			if err := parent.Remove(backup); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			if err := s.syncRoot(parent); err != nil {
				return err
			}
			if err := s.removeMarker("upload-" + upload); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
			return s.removeMarker(marker)
		}
	}
	if _, err := parent.Lstat(backup); err == nil {
		if !missing {
			return changed
		}
		if err := pinned.renamePinned(backup, name, false); err != nil {
			return err
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return s.removeMarker(marker)
}

// NTFS settles ChangeTime when the last writer closes. Take the receipt from
// the public name, but only if it still names the inode that was published.
func (s share) publishedEntry(name string, published fs.FileInfo) (*entry, error) {
	f, err := s.openRegular(name, os.O_RDONLY)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !os.SameFile(published, info) {
		return nil, changed
	}
	e, err := s.metadata(name, info, f)
	return &e, err
}
