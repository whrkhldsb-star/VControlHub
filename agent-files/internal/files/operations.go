package files

import (
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
)

func (s share) handle(op operation) (out result, _ error) {
	if op.Path == "" {
		op.Path = "."
	}
	if !validPath(op.Path) {
		return out, denied
	}
	read := readOperation(op.Op)
	if !read && (!s.writable || op.Path == ".") {
		return out, denied
	}
	if err := op.beforeWrite(); err != nil {
		return out, err
	}
	if err := s.check(op.Path, true); err != nil && !(op.Op == "begin" && errors.Is(err, fs.ErrNotExist)) {
		return out, err
	}
	switch op.Op {
	case "stat":
		return s.stat(op)
	case "list":
		return s.list(op)
	case "checksum":
		return s.fileDigest(op, false)
	case "read":
		return s.read(op)
	case "mkdir":
		return s.mkdir(op)
	case "delete", "rmdir":
		if op.Op == "rmdir" && !op.Directory {
			return out, changed
		}
		return out, s.removeChecked(op)
	case "copy-step":
		return s.copyStep(op)
	case "rename", "rename-exclusive", "copy":
		return s.moveOrCopy(op)
	case "begin", "chunk", "publish":
		return s.upload(op)
	default:
		return out, invalid
	}
}

func (s share) stat(op operation) (out result, _ error) {
	// An older agent returns ordinary metadata here (no identity digest),
	// which the hub can distinguish and refuse before staging.
	if op.Step == "rename-identity" {
		return s.fileDigest(op, true)
	}
	if op.Path == "." {
		info, err := s.root.Lstat(".")
		if err != nil {
			return out, err
		}
		e, err := s.metadata(".", info, nil)
		if err != nil {
			return out, err
		}
		out.Entry = &e
		return out, nil
	}
	parent, err := s.openParent(op.Path)
	if err != nil {
		return out, err
	}
	defer parent.Close()
	base := path.Base(op.Path)
	info, err := parent.Lstat(base)
	if err != nil {
		return out, err
	}
	if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeIrregular != 0 ||
		(!info.IsDir() && !info.Mode().IsRegular()) || !exactEntry(parent, base, info) {
		return out, denied
	}
	e, err := (share{root: parent}).metadata(base, info, nil)
	if err != nil {
		return out, err
	}
	out.Entry = &e
	return out, nil
}

func (s share) list(op operation) (out result, _ error) {
	dirRoot, err := s.openDirectoryPinned(op.Path)
	if err != nil {
		return out, err
	}
	defer dirRoot.Close()
	d, err := dirRoot.Open(".")
	if err != nil {
		return out, err
	}
	defer d.Close()
	// Bound both the number of entries and the encoded response. Never truncate an inventory.
	names, err := d.ReadDir(8193)
	if err != nil && err != io.EOF {
		return out, err
	}
	if len(names) > 8192 {
		return out, invalid
	}
	items := make([]entry, 0, len(names))
	out.Entries = &items
	bytes := 0
	for _, item := range names {
		if err := op.beforeWrite(); err != nil {
			return out, err
		}
		if !validPath(item.Name()) || item.Type()&os.ModeSymlink != 0 {
			continue
		}
		info, err := dirRoot.Lstat(item.Name())
		if err != nil {
			return out, err
		}
		if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeIrregular != 0 ||
			(!info.IsDir() && !info.Mode().IsRegular()) || !exactEntry(dirRoot, item.Name(), info) {
			continue
		}
		bytes += len(item.Name())*6 + 200
		if bytes > 1800000 {
			return out, invalid
		}
		e, err := (share{root: dirRoot}).metadata(item.Name(), info, nil)
		if err != nil {
			return out, err
		}
		items = append(items, e)
	}
	return out, nil
}

func (s share) read(op operation) (out result, _ error) {
	if op.Offset < 0 || op.Length < 1 || op.Length > chunkSize {
		return out, invalid
	}
	f, err := s.openRegularForRead(op.Path)
	if err != nil {
		return out, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return out, err
	}
	if !s.matchesVersion(op.Path, st, f, op.Version) || op.Offset > st.Size()-int64(op.Length) {
		return out, changed
	}
	b := make([]byte, op.Length)
	if _, err = io.ReadFull(operationReader{op, io.NewSectionReader(f, op.Offset, int64(op.Length))}, b); err != nil {
		return out, err
	}
	st, err = f.Stat()
	if err != nil || !s.matchesVersion(op.Path, st, f, op.Version) {
		return out, changed
	}
	out.Data = b
	out.Digest = digest(b)
	return out, nil
}

func (s share) mkdir(op operation) (out result, _ error) {
	if err := op.beforeWrite(); err != nil {
		return out, err
	}
	parent, err := s.openParent(op.Path)
	if err != nil {
		return out, err
	}
	defer parent.Close()
	if err := parent.Mkdir(path.Base(op.Path), 0750); err != nil {
		return out, err
	}
	return out, afterMutation(s.syncRoot(parent))
}

func (s share) moveOrCopy(op operation) (out result, _ error) {
	if op.Destination == "." || !validPath(op.Destination) {
		return out, denied
	}
	if err := s.check(op.Destination, true); err != nil {
		return out, err
	}
	if err := op.beforeWrite(); err != nil {
		return out, err
	}
	if op.Op == "rename-exclusive" {
		return out, s.renamePinned(op.Path, op.Destination, false)
	}
	if !op.Overwrite {
		if _, err := s.root.Lstat(op.Destination); !errors.Is(err, fs.ErrNotExist) {
			return out, fs.ErrExist
		}
	}
	if err := op.beforeWrite(); err != nil {
		return out, err
	}
	if op.Op == "rename" {
		return out, s.renamePinned(op.Path, op.Destination, op.Overwrite)
	}
	return s.copyFile(op)
}

// copyFile writes a journal of the copy before its first byte, so a copy that was
// cut off is found and removed; its cleanup decides whether the outcome is known.
func (s share) copyFile(op operation) (out result, returnErr error) {
	src, err := s.openRegular(op.Path, os.O_RDONLY)
	if err != nil {
		return out, err
	}
	defer src.Close()
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return out, err
	}
	key := digest(nonce)
	if err := s.ensureStageDir(); err != nil {
		return out, err
	}
	marker := path.Join(s.stageDir(), "plain-"+key)
	journal, err := s.openRegular(marker, os.O_EXCL|os.O_CREATE|os.O_WRONLY)
	if err != nil {
		return out, err
	}
	_, err = journal.WriteString(op.Destination)
	if err = errors.Join(err, journal.Sync(), journal.Close(), s.syncParent(marker)); err != nil {
		return out, err
	}
	temporary := path.Join(path.Dir(op.Destination), ".vch-copy-"+key)
	parent, err := s.openParent(op.Destination)
	if err != nil {
		return out, err
	}
	defer parent.Close()
	dest, err := parent.OpenFile(path.Base(temporary), os.O_EXCL|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return out, err
	}
	defer func() {
		cleanup := parent.Remove(path.Base(temporary))
		if cleanup == nil {
			cleanup = s.syncRoot(parent)
		}
		if cleanup == nil {
			cleanup = s.removeMarker(marker)
		}
		if returnErr == nil {
			returnErr = afterMutation(cleanup)
		}
	}()
	_, err = io.Copy(dest, operationReader{op, src})
	defer func() {
		if closeErr := dest.Close(); returnErr == nil {
			returnErr = afterMutation(closeErr)
		}
	}()
	if err != nil {
		return out, err
	}
	if err := dest.Sync(); err != nil {
		return out, err
	}
	if err := op.beforeWrite(); err != nil {
		return out, err
	}
	if op.deadline.IsZero() {
		return out, changed
	}
	// Publish the copied inode and atomically refuse a concurrent destination.
	return out, publishOpenFile(parent, dest, path.Base(temporary), path.Base(op.Destination))
}
