package main

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

const safeOpenFlags = syscall.O_NONBLOCK | syscall.O_NOFOLLOW

func syncDirectory(dir *os.File) error {
	err := dir.Sync()
	if errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.EOPNOTSUPP) || errors.Is(err, syscall.ENOSYS) || errors.Is(err, errors.ErrUnsupported) {
		return nil
	}
	return err
}

// Locate legacy quarantines on child mounts without walking the whole share.
func (s share) deletionRoots() []string {
	roots := []string{"."}
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return roots
	}
	rootName := s.root.Name()
	if abs, err := filepath.Abs(rootName); err == nil {
		rootName = abs
	}
	if resolved, err := filepath.EvalSymlinks(rootName); err == nil {
		rootName = resolved
	}
	unescape := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 5 {
			continue
		}
		rel, err := filepath.Rel(rootName, unescape.Replace(fields[4]))
		if err == nil && rel != "." && validPath(rel) {
			roots = append(roots, rel)
		}
	}
	return roots
}

func singleLink(_ *os.File, st os.FileInfo) bool {
	raw, ok := st.Sys().(*syscall.Stat_t)
	return ok && raw.Nlink == 1
}

// readableLink accepts a regular file with any number of names for reading.
// Writes and deletes keep singleLink.
func readableLink(_ *os.File, st os.FileInfo) bool {
	raw, ok := st.Sys().(*syscall.Stat_t)
	return ok && raw.Nlink >= 1
}

func exactEntry(_ *os.Root, _ string, _ os.FileInfo) bool { return true }

func directoryID(dir *os.File) (string, error) {
	st, err := dir.Stat()
	if err != nil {
		return "", err
	}
	raw := st.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%d:%d", raw.Dev, raw.Ino), nil
}

func renameAt(src *os.File, from string, dst *os.File, to string, overwrite bool) error {
	if overwrite {
		return unix.Renameat(int(src.Fd()), from, int(dst.Fd()), to)
	}
	err := unix.Renameat2(int(src.Fd()), from, int(dst.Fd()), to, unix.RENAME_NOREPLACE)
	if err == unix.ENOSYS || err == unix.EOPNOTSUPP || err == unix.EINVAL {
		return invalid
	}
	return err
}

func changeIdentity(_ *os.Root, _ string, st os.FileInfo, _ *os.File) (string, error) {
	raw := st.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%x:%x:%x:%x", raw.Dev, raw.Ino, raw.Ctim.Sec, raw.Ctim.Nsec), nil
}

func lockExecutor(f *os.File) error {
	return unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB)
}

// Use the kernel mount ID when available so bind mounts of the same device
// get a separate staging area. Rename itself fails closed across mount points.
func mountID(dir *os.File) (uint64, error) {
	var stx unix.Statx_t
	if err := unix.Statx(int(dir.Fd()), "", unix.AT_EMPTY_PATH, unix.STATX_MNT_ID, &stx); err == nil && stx.Mask&unix.STATX_MNT_ID != 0 {
		return stx.Mnt_id, nil
	}
	// Older kernels expose the same mount ID on the open descriptor. Device
	// numbers alone cannot distinguish bind mounts, so fail closed without it.
	data, err := os.ReadFile(fmt.Sprintf("/proc/self/fdinfo/%d", dir.Fd()))
	if err != nil {
		return 0, err
	}
	for _, line := range strings.Split(string(data), "\n") {
		if id, ok := strings.CutPrefix(line, "mnt_id:"); ok {
			return strconv.ParseUint(strings.TrimSpace(id), 10, 64)
		}
	}
	return 0, denied
}

func checkDeletionMount(parent *os.Root, child *os.File) error {
	p, err := parent.Open(".")
	if err != nil {
		return err
	}
	defer p.Close()
	a, err := mountID(p)
	if err != nil {
		return err
	}
	b, err := mountID(child)
	if err != nil || a != b {
		return denied
	}
	return nil
}

// A bind mount can also cover a regular file. Inspect the directory entry
// itself without following a symlink or opening a special device for I/O.
func checkDeletionLeaf(parent *os.Root, name string) error {
	p, err := parent.Open(".")
	if err != nil {
		return err
	}
	defer p.Close()
	fd, err := unix.Openat(int(p.Fd()), name, unix.O_PATH|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	child := os.NewFile(uintptr(fd), name)
	defer child.Close()
	return checkDeletionMount(parent, child)
}

func (s share) deletionMountRoot(parent string) (*os.Root, error) {
	best, err := s.openDirectoryPinned(parent)
	if err != nil {
		return nil, err
	}
	dir, err := best.Open(".")
	if err != nil {
		best.Close()
		return nil, err
	}
	id, err := mountID(dir)
	dir.Close()
	if err != nil {
		best.Close()
		return nil, err
	}
	for parent != "." {
		next := path.Dir(parent)
		candidate, err := s.openDirectoryPinned(next)
		if err != nil {
			best.Close()
			return nil, err
		}
		f, err := candidate.Open(".")
		if err != nil {
			candidate.Close()
			best.Close()
			return nil, err
		}
		ancestor, err := mountID(f)
		f.Close()
		if err != nil {
			candidate.Close()
			best.Close()
			return nil, err
		}
		if id != ancestor {
			candidate.Close()
			break
		}
		best.Close()
		best = candidate
		parent = next
	}
	return best, nil
}

func openPrivateDirectory(parent *os.Root, name string) (*os.File, error) {
	if err := parent.Mkdir(name, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	f, err := parent.OpenFile(name, unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || info.Mode().Perm() != 0700 || info.Sys().(*syscall.Stat_t).Uid != uint32(os.Geteuid()) {
		f.Close()
		return nil, denied
	}
	return f, nil
}

func publishOpenFile(parent *os.Root, file *os.File, _, to string) error {
	dir, err := parent.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := unix.Linkat(unix.AT_FDCWD, fmt.Sprintf("/proc/self/fd/%d", file.Fd()), int(dir.Fd()), to, unix.AT_SYMLINK_FOLLOW); err != nil {
		return err
	}
	return syncDirectory(dir)
}
