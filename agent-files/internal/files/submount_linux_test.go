package files

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Exercise descriptor mount IDs on an unprivileged Linux builder, too.
func TestDeletionMountBoundary(t *testing.T) {
	parent, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()
	same, err := parent.Open(".")
	if err != nil {
		t.Fatal(err)
	}
	defer same.Close()
	if err := checkDeletionMount(parent, same); err != nil {
		t.Fatalf("same mount: %v", err)
	}
	other, err := os.Open("/proc/self")
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if err := checkDeletionMount(parent, other); !errors.Is(err, denied) {
		t.Fatalf("foreign mount: %v", err)
	}
}

func TestRecursiveDeleteRefusesNestedMounts(t *testing.T) {
	if os.Getenv("VCH_FILE_AGENT_TEST_PRIVATE_MOUNT") != "1" {
		t.Skip("requires a private mount namespace")
	}
	for _, kind := range []string{"tmpfs", "bind"} {
		t.Run(kind, func(t *testing.T) {
			base := t.TempDir()
			mount := filepath.Join(base, "tree", "nested")
			if err := os.MkdirAll(mount, 0700); err != nil {
				t.Fatal(err)
			}
			source, fs, flags := "tmpfs", "tmpfs", uintptr(unix.MS_NODEV)
			if kind == "bind" {
				source, fs, flags = t.TempDir(), "", unix.MS_BIND
			}
			if err := unix.Mount(source, mount, fs, flags, ""); err != nil {
				t.Fatal(err)
			}
			defer func() {
				if err := unix.Unmount(mount, 0); err != nil {
					t.Error(err)
				}
			}()
			root, err := os.OpenRoot(base)
			if err != nil {
				t.Fatal(err)
			}
			defer root.Close()
			s := share{root: root, writable: true, namespace: "mount-test"}
			files := []string{"tree/ordinary", "tree/nested/other-volume"}
			for _, file := range files {
				if err := root.WriteFile(file, []byte(file), 0600); err != nil {
					t.Fatal(err)
				}
			}
			st, err := s.handle(operation{Op: "stat", Path: "tree"})
			if err != nil {
				t.Fatal(err)
			}
			if _, err := s.handle(operation{Op: "delete", Path: "tree", Directory: true, Recursive: true, Version: st.Entry.Version}); !errors.Is(err, denied) {
				t.Fatalf("mounted tree was not refused: %v", err)
			}
			s.recoverDeletions()
			for _, file := range files {
				if data, err := root.ReadFile(file); err != nil || string(data) != file {
					t.Fatalf("%s not preserved: %q, %v", file, data, err)
				}
			}
		})
	}
}

func TestUploadAcrossChildMount(t *testing.T) {
	if os.Getenv("VCH_FILE_AGENT_TEST_PRIVATE_MOUNT") != "1" {
		t.Skip("requires a private mount namespace")
	}
	dir := t.TempDir()
	volume := filepath.Join(dir, "volume")
	if err := os.Mkdir(volume, 0700); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mount("tmpfs", volume, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV, "size=4m"); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := unix.Unmount(volume, 0); err != nil {
			t.Error(err)
		}
	}()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "test-volume"}
	data := []byte("cross-device upload")
	op := operation{Op: "begin", Path: "volume/file", Digest: digest(data), Size: int64(len(data))}
	if err := s.ensureStageDir(); err != nil {
		t.Fatal(err)
	}
	key := digest([]byte(s.namespace + "\x00" + op.Path + "\x00" + op.Digest))
	if err := root.WriteFile(s.stageDir()+"/"+key, data[:4], 0600); err != nil {
		t.Fatal(err)
	}
	answer, err := s.handle(op)
	if err != nil || answer.Offset != 4 {
		t.Fatalf("resume from original filesystem: %v %v", answer, err)
	}
	op.Op, op.Offset, op.Data = "chunk", answer.Offset, data[answer.Offset:]
	op.ChunkDigest = digest(op.Data)
	if _, err := s.handle(op); err != nil {
		t.Fatal(err)
	}
	op.Op, op.Version, op.jobID, op.deadline = "publish", "absent", "job-submount", time.Now().Add(time.Minute)
	if _, err := s.handle(op); err != nil {
		t.Fatal(err)
	}
	if b, err := root.ReadFile(op.Path); err != nil || string(b) != string(data) {
		t.Fatalf("published on child filesystem: %q %v", b, err)
	}
	stat, err := s.handle(operation{Op: "stat", Path: op.Path})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.handle(operation{Op: "delete", Path: op.Path, Version: stat.Entry.Version}); err != nil {
		t.Fatal("delete on child filesystem", err)
	}
	if _, err := root.Stat(op.Path); !os.IsNotExist(err) {
		t.Fatalf("deleted child remains: %v", err)
	}
}

func TestStageDirectoryRequiresPrivacyAndPinsJournal(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "journal"}
	name := s.stageDir()
	if err := root.Mkdir(name, 0700); err != nil {
		t.Fatal(err)
	}
	if err := root.Chmod(name, 0750); err != nil {
		t.Fatal(err)
	}
	if err := s.ensureStageDir(); err == nil {
		t.Fatal("non-private journal was accepted")
	}
	if err := root.Chmod(name, 0700); err != nil {
		t.Fatal(err)
	}
	s.stage, err = s.openStageDirectory()
	if err != nil {
		t.Fatal(err)
	}
	defer s.stage.Close()
	if err := root.Rename(name, "original"); err != nil {
		t.Fatal(err)
	}
	if err := root.Mkdir(name, 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.replaceRecord(name+"/pending-receipt", "job"); err != nil {
		t.Fatal(err)
	}
	if data, err := root.ReadFile("original/pending-receipt"); err != nil || string(data) != "\"job\"\n" {
		t.Fatalf("pinned receipt: %q, %v", data, err)
	}
	if _, err := root.Stat(name + "/pending-receipt"); !os.IsNotExist(err) {
		t.Fatalf("receipt in replacement journal: %v", err)
	}
}
