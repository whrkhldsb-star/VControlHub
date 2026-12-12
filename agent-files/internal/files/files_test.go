package files

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestConditionalDeleteRenameIdentity(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "rename-test"}
	timestamp := time.Unix(1600000000, 0)
	for _, name := range []string{"document", "replacement"} {
		if err := root.WriteFile(name, []byte("equal bytes"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := root.Chtimes(name, timestamp, timestamp); err != nil {
			t.Fatal(err)
		}
	}
	st, err := s.handle(operation{Op: "stat", Path: "document"})
	if err != nil {
		t.Fatal(err)
	}
	identity := func(name, version string) string {
		r, err := s.handle(operation{Op: "stat", Path: name, Version: version, Step: "rename-identity"})
		if err != nil || len(r.Digest) != 64 {
			t.Fatalf("%s identity: %q, %v", name, r.Digest, err)
		}
		return r.Digest
	}
	before := identity("document", st.Entry.Version)
	if err := root.Rename("document", "staged"); err != nil {
		t.Fatal(err)
	}
	if identity("staged", "") != before || identity("replacement", "") == before {
		t.Fatal("staging must preserve identity; a replacement inode must differ")
	}
	if _, err := s.handle(operation{Op: "stat", Path: "replacement", Version: st.Entry.Version, Step: "rename-identity"}); !errors.Is(err, changed) {
		t.Fatalf("stale initial validator accepted: %v", err)
	}
	if err := root.WriteFile("staged", []byte("other bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := root.Chtimes("staged", timestamp, timestamp); err != nil {
		t.Fatal(err)
	}
	if identity("staged", "") == before {
		t.Fatal("the same inode, size and timestamp no longer contain the original bytes")
	}
}

func TestOutboundPollAndReceipt(t *testing.T) {
	const rootID = "test-shared-directory"
	const credential = "test-only-file-credential"
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/api/agent/v1/files" || r.Header.Get("Authorization") != "Bearer "+credential {
			http.Error(w, "invalid poll", http.StatusUnauthorized)
			return
		}
		var body struct {
			RootIdentity    string
			Writable        bool
			DeliveryVersion int
			Receipt         *receipt
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.RootIdentity != rootID || body.Writable || body.DeliveryVersion != 2 {
			http.Error(w, "invalid directory", http.StatusBadRequest)
			return
		}
		if body.Receipt == nil {
			json.NewEncoder(w).Encode(response{Job: &work{ID: "job1", Operation: operation{Op: "stat", Path: "backup"}}})
		} else if body.Receipt.ID == "job1" && body.Receipt.Result.Error == "missing" {
			json.NewEncoder(w).Encode(response{})
		} else {
			http.Error(w, "invalid receipt", http.StatusBadRequest)
		}
	}))
	defer server.Close()
	endpoint := server.URL + "/api/agent/v1/files"
	reply, err := poll(context.Background(), server.Client(), endpoint, credential, rootID, false, nil)
	if err != nil || reply.Job == nil || reply.Job.Operation.Path != "backup" {
		t.Fatal("missing file request", err)
	}
	reply, err = poll(context.Background(), server.Client(), endpoint, credential, rootID, false, &receipt{ID: reply.Job.ID, Result: result{Error: "missing"}})
	if err != nil || reply.Job != nil {
		t.Fatal("unacknowledged file receipt", err)
	}
}

func TestRejectInheritedWindowsJournal(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows DACL")
	}
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "fixture"}
	if err := root.Mkdir(s.stageDir(), 0777); err != nil {
		t.Fatal(err)
	}
	if err := s.ensureStageDir(); !errors.Is(err, denied) {
		t.Fatalf("expected to reject inherited journal permissions: %v", err)
	}
}

func TestResumeAndVerifyBackup(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true, namespace: "fixture"}
	data := make([]byte, 8*chunkSize+17)
	if _, err = rand.Read(data); err != nil {
		t.Fatal(err)
	}
	op := operation{Op: "begin", Path: "nightly/db  backup.tar", Size: int64(len(data)), Digest: digest(data)}
	run := func(op operation) result {
		t.Helper()
		if op.deadline.IsZero() {
			op.deadline = time.Now().Add(time.Minute)
		}
		r, err := s.handle(op)
		if err != nil {
			t.Fatalf("%s: %v", op.Op, err)
		}
		return r
	}
	if run(op).Offset != 0 {
		t.Fatal("initial offset")
	}
	for pos := 0; pos < len(data); {
		end := min(pos+chunkSize, len(data))
		part := op
		part.Op = "chunk"
		part.Offset = int64(pos)
		part.Data = data[pos:end]
		part.ChunkDigest = digest(part.Data)
		if pos == 0 {
			bad := part
			bad.ChunkDigest = digest(nil)
			if _, err = s.handle(bad); err == nil {
				t.Fatal("bad chunk accepted")
			}
		}
		if run(part).Offset != int64(end) {
			t.Fatal("chunk boundary")
		}
		pos = end
		if pos == chunkSize*3 {
			// A new process has no in-memory transfer state.
			root2, err := os.OpenRoot(dir)
			if err != nil {
				t.Fatal(err)
			}
			defer root2.Close()
			s.root = root2
			if resume := run(op); resume.Offset != int64(pos) {
				t.Fatal("resume did not retain acknowledged bytes")
			}
			if _, err = os.Stat(filepath.Join(dir, filepath.FromSlash(op.Path))); !errors.Is(err, fs.ErrNotExist) {
				t.Fatal("incomplete file visible")
			}
		}
	}
	op.Op = "publish"
	op.Version, op.jobID, op.deadline = "absent", "publish-fixture", time.Now().Add(time.Minute)
	published := run(op).Entry
	if published == nil || published.Version == "" {
		t.Fatal("publish returned no version")
	}
	meta := run(operation{Op: "stat", Path: op.Path}).Entry
	if meta == nil || meta.Version != published.Version {
		t.Fatalf("publish version %q does not match immediate stat: %+v", published.Version, meta)
	}
	list := run(operation{Op: "list", Path: "nightly"}).Entries
	if list == nil || len(*list) != 1 || (*list)[0].Name != meta.Name || (*list)[0].Version != published.Version {
		t.Fatalf("publish version %q does not match immediate list: %+v", published.Version, list)
	}
	full := run(operation{Op: "checksum", Path: op.Path, Version: meta.Version})
	if full.Digest != digest(data) {
		t.Fatal("published digest")
	}
	tail := run(operation{Op: "read", Path: op.Path, Version: meta.Version, Offset: chunkSize - 3, Length: 17})
	if tail.Digest != digest(tail.Data) || !bytes.Equal(tail.Data, data[chunkSize-3:chunkSize+14]) {
		t.Fatal("range mismatch")
	}
	run(operation{Op: "copy", Path: op.Path, Destination: "copy.tar"})
	if _, err = s.handle(operation{Op: "copy", Path: op.Path, Destination: "copy.tar"}); err == nil {
		t.Fatal("existing copy replaced")
	}
	run(operation{Op: "rename", Path: "copy.tar", Destination: "moved.tar"})
	run(operation{Op: "delete", Path: "moved.tar", Version: run(operation{Op: "stat", Path: "moved.tar"}).Entry.Version})
	bad := operation{Op: "begin", Path: op.Path, Size: 1, Digest: digest([]byte{1})}
	run(bad)
	bad.Op = "chunk"
	bad.Data = []byte{2}
	bad.ChunkDigest = digest(bad.Data)
	run(bad)
	bad.Op = "publish"
	if _, err = s.handle(bad); err == nil {
		t.Fatal("bad file published")
	}
	if actual, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(op.Path))); err != nil || !bytes.Equal(actual, data) {
		t.Fatal("previous backup changed")
	}
}
func TestDirectoryPermissions(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root}
	for _, name := range []string{"../elsewhere", "/absolute", "a\\b", "a:stream", ".vch-transfers/state"} {
		if _, err := s.handle(operation{Op: "stat", Path: name}); err == nil {
			t.Errorf("accepted %q", name)
		}
	}
	for _, op := range []string{"begin", "chunk", "publish", "delete", "mkdir", "rename", "copy"} {
		if _, err := s.handle(operation{Op: op, Path: "report"}); !errors.Is(err, denied) {
			t.Errorf("read-only accepted %s", op)
		}
	}
	outside := filepath.Join(t.TempDir(), "original")
	if err := os.WriteFile(outside, []byte("fixture"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outside, filepath.Join(dir, "alias")); err != nil {
		t.Fatal(err)
	}
	// A file with a second name may be read (rsync --link-dest and rsnapshot
	// backups are made of such files), but not opened for a change.
	aliasInfo, err := s.handle(operation{Op: "stat", Path: "alias"})
	if err != nil || aliasInfo.Entry == nil {
		t.Fatal("hard link not listed", err)
	}
	sum, err := s.handle(operation{Op: "checksum", Path: "alias", Version: aliasInfo.Entry.Version})
	if err != nil || sum.Digest != digest([]byte("fixture")) {
		t.Fatalf("hard link checksum: %q, %v", sum.Digest, err)
	}
	part, err := s.handle(operation{Op: "read", Path: "alias", Version: aliasInfo.Entry.Version, Offset: 0, Length: 7})
	if err != nil || string(part.Data) != "fixture" {
		t.Fatalf("hard link read: %q, %v", part.Data, err)
	}
	if f, err := s.openRegular("alias", os.O_RDONLY); !errors.Is(err, denied) {
		if f != nil {
			f.Close()
		}
		t.Fatal("hard link opened by a path that may change it", err)
	}
	if f, err := s.openRegularLinks("alias", os.O_RDWR, true); !errors.Is(err, denied) {
		if f != nil {
			f.Close()
		}
		t.Fatal("hard link opened for writing", err)
	}
	if _, err := s.handle(operation{Op: "stat", Path: "alias", Version: aliasInfo.Entry.Version, Step: "rename-identity"}); !errors.Is(err, denied) {
		t.Fatal("hard link accepted for a move", err)
	}
	if err := os.Symlink(outside, filepath.Join(dir, "linked")); err == nil {
		if _, err = s.handle(operation{Op: "stat", Path: "linked"}); err == nil {
			t.Fatal("symbolic link followed")
		}
	}
}

func TestCopyRollbackKeepsChangedTargetAndOriginalBackup(t *testing.T) {
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	for name, body := range map[string]string{"draft": "new", "current": "old"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	s := share{root: root, writable: true, namespace: "copy fixture"}
	op := operation{Op: "copy-step", CopyID: digest([]byte("test operation")), Path: "current", Destination: "draft"}
	do := func(step string) result {
		t.Helper()
		op.Step = step
		out, err := s.handle(op)
		if err != nil {
			t.Fatal(step, err)
		}
		return out
	}
	if do("stage").Offset != 3 {
		t.Fatal("copy size")
	}
	do("backup")
	op.Version = do("promote").Entry.Version
	if err := os.WriteFile(filepath.Join(dir, "current"), []byte("edited locally"), 0600); err != nil {
		t.Fatal(err)
	}
	op.Step = "rollback"
	if _, err = s.handle(op); !errors.Is(err, changed) {
		t.Fatalf("unexpected rollback result: %v", err)
	}
	if do("has-backup").Offset != 1 {
		t.Fatal("lost original backup")
	}
	got, err := os.ReadFile(filepath.Join(dir, "current"))
	if err != nil || string(got) != "edited locally" {
		t.Fatal("lost edited destination")
	}
	if err := os.Remove(filepath.Join(dir, "current")); err != nil {
		t.Fatal(err)
	}
	do("restore")
	got, err = os.ReadFile(filepath.Join(dir, "current"))
	if err != nil || string(got) != "old" {
		t.Fatal("restore did not recover original file")
	}
}
