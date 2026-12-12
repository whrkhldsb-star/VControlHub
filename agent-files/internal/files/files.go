package files

import (
	"context"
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
		return s.durableRename(src, path.Base(from), src, path.Base(to), overwrite)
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
	return s.durableRename(src, path.Base(from), dst, path.Base(to), overwrite)
}

func (s share) durableRename(src *os.File, from string, dst *os.File, to string, overwrite bool) error {
	if err := renameAt(src, from, dst, to, overwrite); err != nil {
		return err
	}
	err := s.syncDirectory(dst)
	if src != dst {
		err = errors.Join(err, s.syncDirectory(src))
	}
	return afterMutation(err)
}

func (s share) syncRoot(root *os.Root) error {
	d, err := root.Open(".")
	if err != nil {
		return err
	}
	defer d.Close()
	return s.syncDirectory(d)
}

func (s share) syncParent(name string) error {
	d, err := s.openParent(name)
	if err != nil {
		return err
	}
	defer d.Close()
	return s.syncRoot(d)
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
	return s.syncRoot(s.root)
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
	syncDir   func(*os.File) error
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
