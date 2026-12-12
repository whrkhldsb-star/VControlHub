package files

import (
	"crypto/rand"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
)

func (s share) handle(op operation) (result, error) {
	var out result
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
			break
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
	case "list":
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
	case "checksum":
		return s.fileDigest(op, false)
	case "read":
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
	case "mkdir":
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
		return out, syncRoot(parent)
	case "delete", "rmdir":
		if op.Op == "rmdir" && !op.Directory {
			return out, changed
		}
		return out, s.removeChecked(op)
	case "copy-step":
		return s.copyStep(op)
	case "rename", "rename-exclusive", "copy":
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
			if parent.Remove(path.Base(temporary)) == nil && syncRoot(parent) == nil {
				s.removeMarker(marker)
			}
		}()
		_, err = io.Copy(dest, operationReader{op, src})
		defer dest.Close()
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
	case "begin", "chunk", "publish":
		if !validDigest(op.Digest) || op.Size < 0 || op.Offset < 0 || op.Offset > op.Size {
			return out, invalid
		}
		// Separate namespaces on re-pairing. The hub can never supply a staging path.
		key := digest([]byte(s.namespace + "\x00" + op.Path + "\x00" + op.Digest))
		tmp := path.Join(path.Dir(op.Path), ".vch-upload-"+key)
		if op.Op == "begin" {
			if err := s.ensureStageDir(); err != nil {
				return out, err
			}
			if err := op.beforeWrite(); err != nil {
				return out, err
			}
			cur, err := s.root.OpenRoot(".")
			if err != nil {
				return out, err
			}
			for _, part := range strings.Split(path.Dir(op.Path), "/") {
				if part == "." {
					continue
				}
				if err := op.beforeWrite(); err != nil {
					cur.Close()
					return out, err
				}
				mkdirErr := cur.Mkdir(part, 0750)
				if mkdirErr == nil {
					mkdirErr = syncRoot(cur)
				}
				if mkdirErr != nil && !errors.Is(mkdirErr, fs.ErrExist) {
					cur.Close()
					return out, mkdirErr
				}
				info, err := cur.Lstat(part)
				if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !exactEntry(cur, part, info) {
					cur.Close()
					return out, denied
				}
				next, err := cur.OpenRoot(part)
				cur.Close()
				if err != nil {
					return out, err
				}
				actual, err := next.Stat(".")
				if err != nil || !os.SameFile(info, actual) {
					next.Close()
					return out, changed
				}
				cur = next
			}
			cur.Close()
			if err := s.trackUpload(key, op.Path); err != nil {
				return out, err
			}
		}
		if err := s.relocateLegacyUpload(op, key, tmp); err != nil {
			return out, err
		}
		if op.Op == "begin" {
			f, err := s.openRegular(tmp, os.O_RDWR|os.O_CREATE)
			if err != nil {
				return out, err
			}
			defer f.Close()
			st, err := f.Stat()
			if err != nil {
				return out, err
			}
			out.Offset = st.Size()
			if out.Offset > op.Size {
				return out, changed
			}
			return out, s.syncParent(tmp)
		}
		info, err := s.root.Lstat(tmp)
		if err != nil || !info.Mode().IsRegular() {
			return out, changed
		}
		if op.Op == "chunk" {
			if len(op.Data) == 0 || len(op.Data) > chunkSize || int64(len(op.Data)) > op.Size-op.Offset || digest(op.Data) != op.ChunkDigest {
				return out, invalid
			}
			f, err := s.openRegular(tmp, os.O_RDWR)
			if err != nil {
				return out, err
			}
			defer f.Close()
			st, err := f.Stat()
			if err != nil {
				return out, err
			}
			if st.Size() != op.Offset {
				return out, changed
			}
			if err := op.beforeWrite(); err != nil {
				return out, err
			}
			for i := 0; i < len(op.Data); {
				if err = op.beforeWrite(); err != nil {
					return out, errors.Join(err, f.Truncate(op.Offset))
				}
				end := min(i+64*1024, len(op.Data))
				if _, err = f.WriteAt(op.Data[i:end], op.Offset+int64(i)); err != nil {
					return out, errors.Join(err, f.Truncate(op.Offset))
				}
				i = end
			}
			if err = f.Sync(); err != nil {
				return out, err
			}
			out.Offset = op.Offset + int64(len(op.Data))
			return out, nil
		}
		parent, err := s.openParent(op.Path)
		if err != nil {
			return out, err
		}
		defer parent.Close()
		pinned := share{root: parent}
		published, err := s.publishVerifiedUpload(op, parent, path.Base(tmp))
		if err != nil {
			return out, err
		}
		// NTFS settles ChangeTime when the last writer closes. Take the receipt
		// from the public name now, but only if it still names the file we hashed.
		name := path.Base(op.Path)
		f, err := pinned.openRegular(name, os.O_RDONLY)
		if err != nil {
			return out, err
		}
		defer f.Close()
		info, err = f.Stat()
		if err != nil {
			return out, err
		}
		if !os.SameFile(published, info) {
			return out, changed
		}
		e, err := pinned.metadata(name, info, f)
		if err != nil {
			return out, err
		}
		out.Entry = &e
		return out, nil
	default:
		return out, invalid
	}
	return out, nil
}
