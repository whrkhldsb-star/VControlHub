package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"
)

const chunkSize = 1024 * 1024

func (s share) stageDir() string { return ".vch-transfers-" + digest([]byte(s.namespace)) }

// Resolve one directory at a time and keep the verified object open. os.Root
// alone permits symlinks whose destination is elsewhere within the same share.
func (s share) openParent(name string) (*os.Root, error) {
	if path.Dir(name) == s.stageDir() {
		return s.openStageDirectory()
	}
	current, err := s.root.OpenRoot(".")
	if err != nil {
		return nil, err
	}
	for _, part := range strings.Split(path.Dir(name), "/") {
		if part == "." {
			continue
		}
		expected, err := current.Lstat(part)
		if err != nil {
			current.Close()
			return nil, err
		}
		if !expected.IsDir() || expected.Mode()&os.ModeSymlink != 0 || !exactEntry(current, part, expected) {
			current.Close()
			return nil, changed
		}
		next, err := current.OpenRoot(part)
		current.Close()
		if err != nil {
			return nil, err
		}
		actual, err := next.Stat(".")
		if err != nil || !os.SameFile(expected, actual) {
			next.Close()
			return nil, changed
		}
		current = next
	}
	return current, nil
}

// Pin the directory itself through openParent + OpenRoot so stat/list never follow
// an intra-share symlink or swapped directory component after check().
func (s share) openDirectoryPinned(name string) (*os.Root, error) {
	if name == "." {
		return s.root.OpenRoot(".")
	}
	parent, err := s.openParent(name)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	base := path.Base(name)
	expected, err := parent.Lstat(base)
	if err != nil {
		return nil, err
	}
	if !expected.IsDir() || expected.Mode()&os.ModeSymlink != 0 || !exactEntry(parent, base, expected) {
		return nil, denied
	}
	dirRoot, err := parent.OpenRoot(base)
	if err != nil {
		return nil, err
	}
	actual, err := dirRoot.Stat(".")
	if err != nil || !os.SameFile(expected, actual) {
		dirRoot.Close()
		return nil, changed
	}
	return dirRoot, nil
}

// Pin both containing directories under os.Root before the native operation.
func (s share) renamePinned(from, to string, overwrite bool) error {
	srcParent, err := s.openParent(from)
	if err != nil {
		return err
	}
	defer srcParent.Close()
	src, err := srcParent.Open(".")
	if err != nil {
		return err
	}
	defer src.Close()
	if path.Dir(from) == path.Dir(to) {
		return durableRename(src, path.Base(from), src, path.Base(to), overwrite)
	}
	dstParent, err := s.openParent(to)
	if err != nil {
		return err
	}
	defer dstParent.Close()
	dst, err := dstParent.Open(".")
	if err != nil {
		return err
	}
	defer dst.Close()
	return durableRename(src, path.Base(from), dst, path.Base(to), overwrite)
}

func durableRename(src *os.File, from string, dst *os.File, to string, overwrite bool) error {
	if err := renameAt(src, from, dst, to, overwrite); err != nil {
		return err
	}
	if src == dst {
		return syncDirectory(src)
	}
	return errors.Join(syncDirectory(dst), syncDirectory(src))
}

func syncRoot(root *os.Root) error {
	d, err := root.Open(".")
	if err != nil {
		return err
	}
	defer d.Close()
	return syncDirectory(d)
}

func (s share) syncParent(name string) error {
	d, err := s.openParent(name)
	if err != nil {
		return err
	}
	defer d.Close()
	return syncRoot(d)
}

func (s share) openStageDirectory() (*os.Root, error) {
	if s.stage != nil {
		return s.stage.OpenRoot(".")
	}
	dir := s.stageDir()
	trusted, err := openPrivateDirectory(s.root, dir)
	if err != nil {
		return nil, err
	}
	defer trusted.Close()
	private, err := s.openDirectoryPinned(dir)
	if err != nil {
		return nil, err
	}
	want, err := trusted.Stat()
	got, lookup := private.Stat(".")
	if err != nil || lookup != nil || !os.SameFile(want, got) {
		private.Close()
		return nil, changed
	}
	return private, nil
}

func (s share) ensureStageDir() error {
	if s.stage != nil {
		return nil
	}
	d, err := s.openStageDirectory()
	if err != nil {
		return err
	}
	defer d.Close()
	return syncRoot(s.root)
}

func (s share) removeMarker(name string) error {
	d, err := s.openStageDirectory()
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Remove(path.Base(name))
}

type operation struct {
	ctx         context.Context
	deadline    time.Time
	jobID       string
	Op          string `json:"op"`
	CopyID      string `json:"copyId"`
	Step        string `json:"step"`
	Path        string `json:"path"`
	Destination string `json:"destination"`
	Offset      int64  `json:"offset"`
	Size        int64  `json:"size"`
	Length      int    `json:"length"`
	Digest      string `json:"digest"`
	ChunkDigest string `json:"chunkDigest"`
	Version     string `json:"version"`
	Data        []byte `json:"data"`
	Directory   bool   `json:"directory"`
	Recursive   bool   `json:"recursive"`
	Overwrite   bool   `json:"overwrite"`
}
type entry struct {
	Name      string `json:"name"`
	Directory bool   `json:"isDirectory"`
	Size      int64  `json:"size"`
	Modified  int64  `json:"lastModifiedMs"`
	Version   string `json:"etag"`
}
type result struct {
	Error   string   `json:"error,omitempty"`
	Entry   *entry   `json:"entry,omitempty"`
	Entries *[]entry `json:"entries,omitempty"`
	Offset  int64    `json:"offset"`
	Data    []byte   `json:"data,omitempty"`
	Digest  string   `json:"digest,omitempty"`
}
type share struct {
	root      *os.Root
	stage     *os.Root
	writable  bool
	namespace string
}

var denied = errors.New("denied")
var invalid = errors.New("invalid")
var changed = errors.New("changed")

func validPath(name string) bool {
	if name == "." {
		return true
	}
	if !fs.ValidPath(name) || !filepath.IsLocal(filepath.FromSlash(name)) || strings.ContainsAny(name, "\\:*?\"<>|") {
		return false
	}
	for _, part := range strings.Split(name, "/") {
		if strings.HasPrefix(strings.ToLower(part), ".vch-") || strings.HasSuffix(part, ".") || strings.TrimSpace(part) != part || len(part) > 255 {
			return false
		}
		for _, c := range part {
			if c < 32 || c == 127 {
				return false
			}
		}
	}
	return len(name) <= 2000
}
func (s share) check(name string, allowMissing bool) error {
	if !validPath(name) {
		return denied
	}
	prefix := "."
	for _, part := range strings.Split(name, "/") {
		prefix = path.Join(prefix, part)
		info, err := s.root.Lstat(prefix)
		if allowMissing && prefix == name && errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if !exactEntry(s.root, prefix, info) || (!info.IsDir() && !info.Mode().IsRegular()) || info.Mode()&os.ModeIrregular != 0 {
			return denied
		}
	}
	return nil
}
func (s share) metadata(name string, info fs.FileInfo, f *os.File) (entry, error) {
	id, err := changeIdentity(s.root, name, info, f)
	if err != nil {
		return entry{}, err
	}
	version := digest([]byte(fmt.Sprintf("v3:%s:%d:%d", id, info.Size(), info.ModTime().UnixNano())))
	return entry{Name: info.Name(), Directory: info.IsDir(), Size: info.Size(), Modified: info.ModTime().UnixMilli(), Version: version}, nil
}

func (s share) matchesVersion(name string, st os.FileInfo, f *os.File, version string) bool {
	e, err := s.metadata(name, st, f)
	return err == nil && e.Version == version
}

func (op operation) beforeWrite() error {
	if op.ctx != nil && op.ctx.Err() != nil {
		return op.ctx.Err()
	}
	if !op.deadline.IsZero() && !time.Now().Before(op.deadline) {
		return context.DeadlineExceeded
	}
	return nil
}

// Hide WriterTo/ReaderFrom fast paths so even a kernel-assisted copy checks
// the lease between bounded chunks. A blocked syscall itself isn't interruptible.
type operationReader struct {
	op     operation
	reader io.Reader
}

func (r operationReader) Read(b []byte) (int, error) {
	if err := r.op.beforeWrite(); err != nil {
		return 0, err
	}
	return r.reader.Read(b[:min(len(b), 64*1024)])
}

func digest(b []byte) string { sum := sha256.Sum256(b); return hex.EncodeToString(sum[:]) }
func validDigest(s string) bool {
	b, err := hex.DecodeString(s)
	return err == nil && len(b) == sha256.Size && strings.ToLower(s) == s
}
// openRegular opens a regular file that is, or may become, part of a change:
// it must have exactly one hard link, so that what is written, replaced or
// deleted through the share is this entry and nothing else on the disk.
func (s share) openRegular(name string, flags int) (*os.File, error) {
	return s.openRegularLinks(name, flags, false)
}

// openRegularForRead opens a file only to read it, whatever its link count.
// Backups made with rsync --link-dest or rsnapshot hard-link every unchanged
// file between snapshots; refusing them made whole backup trees unreadable.
// Reading cannot change the other names of the file. The entry must still be
// a regular file found under this name (no symbolic link, no reparse point).
func (s share) openRegularForRead(name string) (*os.File, error) {
	return s.openRegularLinks(name, os.O_RDONLY, true)
}

func (s share) openRegularLinks(name string, flags int, anyLinkCount bool) (*os.File, error) {
	parent, err := s.openParent(name)
	if err != nil {
		return nil, err
	}
	defer parent.Close()
	base := path.Base(name)
	f, err := parent.OpenFile(base, flags|safeOpenFlags, 0600)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	entry, lookup := parent.Lstat(base)
	// The link count is looked at only once the file is known to have been opened and found.
	if err != nil || lookup != nil || !st.Mode().IsRegular() ||
		!(singleLink(f, st) || (anyLinkCount && flags == os.O_RDONLY && readableLink(f, st))) ||
		!os.SameFile(entry, st) || !exactEntry(parent, base, entry) {
		f.Close()
		return nil, denied
	}
	return f, nil
}

func (s share) fileDigest(op operation, renameIdentity bool) (result, error) {
	// A checksum only reads. The rename identity belongs to a move, which keeps the single-link rule.
	open := s.openRegularForRead
	if renameIdentity {
		open = func(name string) (*os.File, error) { return s.openRegular(name, os.O_RDONLY) }
	}
	f, err := open(op.Path)
	if err != nil {
		return result{}, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return result{}, err
	}
	before, err := s.metadata(op.Path, st, f)
	// Only the post-rename comparison may start without the original version.
	if err != nil || ((!renameIdentity || op.Version != "") && before.Version != op.Version) {
		return result{}, changed
	}
	hash := sha256.New()
	if renameIdentity {
		id, err := directoryID(f)
		if err != nil {
			return result{}, err
		}
		// ctime changes on rename. Bind the bytes as well as the inode so a
		// same-length in-place edit with the original mtime still differs.
		fmt.Fprintf(hash, "rename:%s:%d:%d\x00", id, st.Size(), st.ModTime().UnixNano())
	}
	if _, err = io.Copy(hash, operationReader{op, f}); err != nil {
		return result{}, err
	}
	st, err = f.Stat()
	if err != nil || !s.matchesVersion(op.Path, st, f, before.Version) {
		return result{}, changed
	}
	return result{Digest: hex.EncodeToString(hash.Sum(nil))}, nil
}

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
func (s share) cleanup(now time.Time) {
	s.recoverDeletions()
	stageDir := s.stageDir()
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
				s.expireJob(e.Name(), st.ModTime(), now)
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
	defer func() { err = errors.Join(err, f.Close()) }()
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
	return f.Stat()
}

// Capture the checked regular file under a private name and recheck it. A writer
// arriving during verification wins the no-replace link. Keep any displaced
// inode whose restoration conflicts so it can be recovered by operation ID.
func (s share) publishChecked(op operation, parent *os.Root, stage *os.File, tmp string) error {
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
	pinned := share{root: parent}
	name := path.Base(op.Path)
	stageID, err := directoryID(stage)
	if err != nil {
		return err
	}
	record := publishIntent{Path: op.Path, Digest: op.Digest, Job: op.jobID, StageID: stageID}
	if err := s.saveIntent(marker, record); err != nil {
		return err
	}
	defer s.recoverUpload(marker, key)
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
