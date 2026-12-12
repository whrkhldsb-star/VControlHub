package files

import (
	"errors"
	"io/fs"
	"os"
	"testing"
	"time"
)

func TestPublishAndDeletePreserveNonemptyDirectory(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "fixture"}
	if err := root.Mkdir("folder", 0700); err != nil {
		t.Fatal(err)
	}
	if err := root.WriteFile("folder/other", []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	dir, err := root.Stat("folder")
	if err != nil {
		t.Fatal(err)
	}
	op := operation{Op: "begin", Path: "folder", Digest: digest(nil)}
	if _, err := s.handle(op); err != nil {
		t.Fatal(err)
	}
	current, err := s.metadata("folder", dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	op.Op, op.Version, op.jobID, op.deadline = "publish", current.Version, "job", time.Now().Add(time.Minute)
	if _, err := s.handle(op); !errors.Is(err, changed) {
		t.Fatalf("publish accepted directory: %v", err)
	}
	for _, method := range []string{"delete", "rmdir"} {
		if _, err := s.handle(operation{Op: method, Path: "folder", Directory: true, Version: op.Version}); err == nil {
			t.Fatalf("%s accepted a nonempty directory", method)
		}
	}
	if contents, err := root.ReadFile("folder/other"); err != nil || string(contents) != "keep" {
		t.Fatalf("lost batch-external file: %q, %v", contents, err)
	}
	if err := root.Remove("folder/other"); err != nil {
		t.Fatal(err)
	}
	dir, err = root.Stat("folder")
	if err != nil {
		t.Fatal(err)
	}
	current, err = s.metadata("folder", dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.handle(operation{Op: "rmdir", Path: "folder", Directory: true, Version: current.Version}); err != nil {
		t.Fatal(err)
	}
}

func TestExclusiveRenameKeepsBothFilesAtOccupiedDestination(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true}
	for _, name := range []string{"source", "unindexed"} {
		if err := root.WriteFile(name, []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.handle(operation{Op: "rename-exclusive", Path: "source", Destination: "unindexed"}); !errors.Is(err, fs.ErrExist) {
		t.Fatal(err)
	}
	for _, name := range []string{"source", "unindexed"} {
		body, err := root.ReadFile(name)
		if err != nil || string(body) != name {
			t.Fatal(name, string(body), err)
		}
	}
}

func TestLegacyUploadResumesInTheDestinationDirectory(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "test"}
	if err := s.ensureStageDir(); err != nil {
		t.Fatal(err)
	}
	data := []byte("resumed upload")
	op := operation{Op: "begin", Path: "mounted/final", Size: int64(len(data)), Digest: digest(data)}
	key := digest([]byte(s.namespace + "\x00" + op.Path + "\x00" + op.Digest))
	legacy := s.stageDir() + "/" + key
	if err := root.WriteFile(legacy, data[:7], 0600); err != nil {
		t.Fatal(err)
	}
	if err := root.Mkdir("mounted", 0700); err != nil {
		t.Fatal(err)
	}
	// A crash left an incomplete private copy, while the original survived.
	if err := root.WriteFile("mounted/.vch-upload-"+key, data[:2], 0600); err != nil {
		t.Fatal(err)
	}
	begin, err := s.handle(op)
	if err != nil || begin.Offset != 7 {
		t.Fatal("resume offset", begin.Offset, err)
	}
	if _, err := root.Lstat(legacy); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("old stage still present", err)
	}
	op.Op, op.Offset, op.Data = "chunk", begin.Offset, data[begin.Offset:]
	op.ChunkDigest = digest(op.Data)
	if _, err := s.handle(op); err != nil {
		t.Fatal(err)
	}
	op.Op, op.Version, op.jobID, op.deadline = "publish", "absent", "resume", time.Now().Add(time.Minute)
	if _, err := s.handle(op); err != nil {
		t.Fatal(err)
	}
	if result, err := root.ReadFile(op.Path); err != nil || string(result) != string(data) {
		t.Fatal(string(result), err)
	}
}

func TestInterruptedUploadPublication(t *testing.T) {
	for _, published := range []bool{false, true} {
		t.Run(map[bool]string{true: "linked", false: "old displaced"}[published], func(t *testing.T) {
			root, err := os.OpenRoot(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer root.Close()
			s := share{root: root, writable: true, namespace: "test"}
			const target = "volume/report"
			data := []byte("complete upload")
			op := operation{Op: "begin", Path: target, Digest: digest(data), Size: int64(len(data))}
			if _, err := s.handle(op); err != nil {
				t.Fatal(err)
			}
			op.Op, op.Data, op.ChunkDigest = "chunk", data, op.Digest
			if _, err := s.handle(op); err != nil {
				t.Fatal(err)
			}
			upload := digest([]byte(s.namespace + "\x00" + target + "\x00" + op.Digest))
			tmp := "volume/.vch-upload-" + upload
			file, err := s.openRegular(tmp, os.O_RDONLY)
			if err != nil {
				t.Fatal("stage must share the target directory", err)
			}
			id, err := directoryID(file)
			file.Close()
			if err != nil {
				t.Fatal(err)
			}
			key := digest([]byte(s.namespace + "\x00publish-job"))
			marker := s.stageDir() + "/publish-" + key
			backup := "volume/.vch-publish-" + key
			if err := root.WriteFile(target, []byte("original"), 0600); err != nil {
				t.Fatal(err)
			}
			if err := s.saveIntent(marker, publishIntent{Path: target, Digest: op.Digest, Job: "publish-job", StageID: id}); err != nil {
				t.Fatal(err)
			}
			if err := s.renamePinned(target, backup, false); err != nil {
				t.Fatal(err)
			}
			if published {
				if err := root.Link(tmp, target); err != nil {
					t.Fatal(err)
				}
			}
			s.cleanup(time.Now())
			s.cleanup(time.Now())
			contents, err := root.ReadFile(target)
			want := "original"
			if published {
				want = string(data)
			}
			if err != nil || string(contents) != want {
				t.Fatal("recovered data", string(contents), err)
			}
			handle, err := s.openRegular(target, os.O_RDONLY)
			if err != nil {
				t.Fatal("recovered file must have one link", err)
			}
			handle.Close()
			for _, name := range []string{backup, marker} {
				if _, err := root.Lstat(name); !errors.Is(err, fs.ErrNotExist) {
					t.Fatal("unrecovered name", name, err)
				}
			}
		})
	}
}
