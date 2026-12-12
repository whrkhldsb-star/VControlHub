package files

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestExpiredCopyAndPersistentJobReceipt(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, namespace: "test", writable: true}
	if err := root.WriteFile("src", []byte("bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.handle(operation{Op: "copy", Path: "src", Destination: "dst", deadline: time.Now().Add(-time.Second)}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("expired COPY", err)
	}
	if _, err := root.Stat("dst"); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("expired publish", err)
	}
	job := work{ID: "unique-move", Operation: operation{Op: "rename", Path: "src", Destination: "dst", deadline: time.Now().Add(time.Minute)}}
	answer, err := s.dispatch(context.Background(), job)
	if err != nil || answer.Error != "" {
		t.Fatalf("first delivery: %v %v", answer, err)
	}
	newProcess := share{root: root, namespace: "test", writable: true}
	if pending := newProcess.pendingReceipt(); pending == nil || pending.ID != job.ID || pending.Result.Error != "" {
		t.Fatal("missing saved receipt", pending)
	}
	if err := root.WriteFile("src", []byte("new source"), 0600); err != nil {
		t.Fatal(err)
	}
	replayed, err := newProcess.dispatch(context.Background(), job)
	if err != nil || replayed.Error != "" {
		t.Fatal("duplicate did not return its original result", err, replayed)
	}
	if b, err := root.ReadFile("src"); err != nil || string(b) != "new source" {
		t.Fatal("duplicate moved the new source", err)
	}
	if err := s.renamePinned("src", "dst", false); !errors.Is(err, fs.ErrExist) {
		t.Fatal("occupied native destination", err)
	}
	if b, err := root.ReadFile("dst"); err != nil || string(b) != "bytes" {
		t.Fatal("no-replace changed destination", err)
	}
}

func TestVersionDistinguishesEqualSizedReplacementWithPreservedTime(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "version"}
	timestamp := time.Unix(1600000000, 0)
	for _, item := range []struct{ name, text string }{{"file", "one"}, {"updated", "two"}} {
		if err = root.WriteFile(item.name, []byte(item.text), 0600); err != nil {
			t.Fatal(err)
		}
		if err = root.Chtimes(item.name, timestamp, timestamp); err != nil {
			t.Fatal(err)
		}
	}
	stat, err := s.handle(operation{Op: "stat", Path: "file"})
	if err != nil {
		t.Fatal(err)
	}
	if err = root.Rename("updated", "file"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.handle(operation{Op: "delete", Path: "file", Version: stat.Entry.Version}); !errors.Is(err, changed) {
		t.Fatalf("stale version: %v", err)
	}
	data, err := root.ReadFile("file")
	if err != nil || string(data) != "two" {
		t.Fatalf("updated file: %q %v", data, err)
	}
}

func TestExpiredDirectoryOperationsAndExclusiveExecutor(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "deadline"}
	if err = root.WriteFile("source", []byte("current"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, op := range []operation{{Op: "mkdir", Path: "target"}, {Op: "delete", Path: "source"}, {Op: "rename-exclusive", Path: "source", Destination: "target"}, {Op: "copy-step", Step: "promote", Path: "target"}} {
		op.deadline = time.Now().Add(-time.Second)
		if _, err = s.handle(op); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("%s: %v", op.Op, err)
		}
	}
	if _, err = root.Stat("target"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("expired operation created a name")
	}
	if _, err = root.Stat("source"); err != nil {
		t.Fatal(err)
	}
	first, err := root.OpenFile("lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	other, err := root.OpenFile("lock", os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if err = lockExecutor(first); err != nil {
		t.Fatal(err)
	}
	if lockExecutor(other) == nil {
		t.Fatal("second write executor acquired an active lock")
	}
	first.Close()
	if err = lockExecutor(other); err != nil {
		t.Fatal(err)
	}
}

func TestDeleteRestoresEntryReplacedAfterVersionCheck(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "delete"}
	if err := root.WriteFile("target", []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	original, err := root.Open("target")
	if err != nil {
		t.Fatal(err)
	}
	defer original.Close()
	checked, err := original.Stat()
	if err != nil {
		t.Fatal(err)
	}
	if err := root.Rename("target", "moved"); err != nil {
		t.Fatal(err)
	}
	if err := root.WriteFile("target", []byte("new"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, op := range []operation{{Op: "delete", Path: "target"}, {Op: "copy-step", Step: "rollback", Path: "target"}} {
		if err := s.quarantineAndRemove(root, op, checked); !errors.Is(err, changed) {
			t.Fatalf("replacement after check: %v", err)
		}
		if data, err := root.ReadFile("target"); err != nil || string(data) != "new" {
			t.Fatalf("replacement lost: %q %v", data, err)
		}
	}
}

func TestStatAndListRejectIntraShareSymlinksAndSwapRace(t *testing.T) {
	dir := t.TempDir()
	for _, sub := range []string{"granted/sub", "private"} {
		if err := os.MkdirAll(filepath.Join(dir, filepath.FromSlash(sub)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "granted", "sub", "ok.txt"), []byte("ok"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "private", "secret.txt"), []byte("top-secret"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../private", filepath.Join(dir, "granted", "link-dir")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := os.Symlink("../../private/secret.txt", filepath.Join(dir, "granted", "sub", "link-file")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root}

	for _, target := range []string{"granted/link-dir", "granted/link-dir/secret.txt", "granted/sub/link-file"} {
		if _, err := s.handle(operation{Op: "stat", Path: target}); err == nil {
			t.Fatalf("stat accepted symlink path %q", target)
		}
	}
	if _, err := s.handle(operation{Op: "list", Path: "granted/link-dir"}); err == nil {
		t.Fatal("list accepted intra-share symlink directory")
	}
	listed, err := s.handle(operation{Op: "list", Path: "granted/sub"})
	if err != nil || listed.Entries == nil || len(*listed.Entries) != 1 || (*listed.Entries)[0].Name != "ok.txt" {
		t.Fatalf("unexpected listing for granted/sub: %+v, err=%v", listed.Entries, err)
	}

	// Concurrent swap between a real directory and an intra-share symlink must never leak private/secret.txt.
	swapPath := filepath.Join(dir, "granted", "swap")
	realDir := filepath.Join(dir, "granted", "real-swap")
	if err := os.Mkdir(realDir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(realDir, "safe.txt"), []byte("safe"), 0600); err != nil {
		t.Fatal(err)
	}
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				_ = os.Remove(swapPath)
				_ = os.Symlink("../private", swapPath)
				_ = os.Remove(swapPath)
				_ = os.Rename(realDir, swapPath)
				_ = os.Rename(swapPath, realDir)
			}
		}
	}()
	for i := 0; i < 200; i++ {
		if res, err := s.handle(operation{Op: "list", Path: "granted/swap"}); err == nil && res.Entries != nil {
			for _, item := range *res.Entries {
				if item.Name == "secret.txt" {
					close(stop)
					wg.Wait()
					t.Fatal("list leaked secret.txt across intra-share symlink swap")
				}
			}
		}
		if res, err := s.handle(operation{Op: "stat", Path: "granted/swap/secret.txt"}); err == nil && res.Entry != nil {
			close(stop)
			wg.Wait()
			t.Fatal("stat leaked secret.txt across intra-share symlink swap")
		}
	}
	close(stop)
	wg.Wait()
}

func TestRecoverQuarantineBoundaries(t *testing.T) {
	const key = "123456789012345678901234567890ab"
	for _, tc := range []struct {
		name, marker                 string
		capture, live, restore, keep bool
	}{
		{"before rename", ".json", false, true, false, false},
		{"after rename", ".json", true, false, true, false},
		{"restore conflict", ".json", true, true, false, true},
		{"confirmed delete", ".confirmed", true, true, false, false},
		{"after unlink", ".confirmed", false, true, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root, err := os.OpenRoot(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer root.Close()
			s := share{root: root, writable: true, namespace: "recovery"}
			q, err := s.deletionDirectory(".")
			if err != nil {
				t.Fatal(err)
			}
			defer q.Close()
			if err := (share{root: q}).saveIntent(key+tc.marker, "target"); err != nil {
				t.Fatal(err)
			}
			if tc.live {
				if err := root.WriteFile("target", []byte("live"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if tc.capture {
				if tc.marker == ".confirmed" {
					if err := q.Mkdir(key+".entry", 0700); err != nil {
						t.Fatal(err)
					}
					if err := q.WriteFile(key+".entry/remaining", []byte("partial tree"), 0600); err != nil {
						t.Fatal(err)
					}
				} else if err := q.WriteFile(key+".entry", []byte("captured"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			s.cleanup(time.Now())
			s.cleanup(time.Now())
			body, err := root.ReadFile("target")
			want := "live"
			if tc.restore {
				want = "captured"
			}
			if err != nil || string(body) != want {
				t.Fatalf("target: %q %v", body, err)
			}
			for _, suffix := range []string{tc.marker, ".entry"} {
				_, err := q.Lstat(key + suffix)
				if (tc.keep && err != nil) || (!tc.keep && !errors.Is(err, os.ErrNotExist)) {
					t.Fatalf("%s: %v", suffix, err)
				}
			}
		})
	}
}

func TestStreamCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	r := operationReader{operation{ctx: ctx}, bytes.NewReader(make([]byte, 128*1024))}
	buf := make([]byte, 128*1024)
	if n, err := r.Read(buf); n != 64*1024 || err != nil {
		t.Fatal(n, err)
	}
	cancel()
	if n, err := r.Read(buf); n != 0 || !errors.Is(err, context.Canceled) {
		t.Fatal(n, err)
	}
}
