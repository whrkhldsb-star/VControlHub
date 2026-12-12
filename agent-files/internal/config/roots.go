package config

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
)

// ShareRoots serializes admission of resolved aliases, never mount I/O.
// A missing or unresponsive volume only delays its own channel.
type ShareRoots struct {
	cfg    Config
	mu     sync.Mutex
	active map[string]mountedRoot
}

type mountedRoot struct {
	file File
	info os.FileInfo
}

func (cfg Config) ShareRoots() *ShareRoots {
	return &ShareRoots{cfg: cfg, active: make(map[string]mountedRoot)}
}

func (s *ShareRoots) admit(f File, info os.FileInfo) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, other := range s.active {
		if os.SameFile(info, other.info) {
			return errors.New("duplicate shared directory")
		}
		if err := checkOverlap(f, other.file); err != nil {
			return err
		}
	}
	s.active[f.Token] = mountedRoot{f, info}
	return nil
}

// Revalidate every time a share comes online. Keep the checked directory
// pinned through the entire pairing, including writer and receipt recovery.
func (s *ShareRoots) WithRoot(f File, run func(*os.Root) error) error {
	resolved, err := filepath.EvalSymlinks(f.Root)
	if err != nil {
		return err
	}
	f.Root = resolved
	if err := s.cfg.checkLocation(f); err != nil {
		return err
	}
	// EvalSymlinks can leave a Windows junction unresolved.
	expected, err := os.Lstat(resolved)
	if err != nil {
		return err
	}
	if !expected.IsDir() || expected.Mode()&os.ModeSymlink != 0 {
		return errors.New("invalid shared directory")
	}
	root, err := os.OpenRoot(resolved)
	if err != nil {
		return err
	}
	defer root.Close()
	info, err := root.Stat(".")
	if err != nil || !os.SameFile(expected, info) {
		return errors.New("shared directory changed while opening")
	}
	if err := s.admit(f, info); err != nil {
		return err
	}
	defer func() {
		s.mu.Lock()
		delete(s.active, f.Token)
		s.mu.Unlock()
	}()
	return run(root)
}
