package files

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/transport"
)

func TestInterruptedWriteRetainsFenceAndRevokedPairing(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	const token = "vcf_fixture"
	s := share{root: root, namespace: digest([]byte(token)), writable: true}
	if err := s.ensureStageDir(); err != nil {
		t.Fatal(err)
	}
	const id = "interrupted"
	if err := s.saveIntent(s.jobMarker(id), id); err != nil {
		t.Fatal(err)
	}
	if err := s.replaceRecord(path.Join(s.stageDir(), "pending-receipt"), id); err != nil {
		t.Fatal(err)
	}
	s.cleanup(time.Now().Add(49 * time.Hour))
	job := work{ID: id, Operation: operation{Op: "mkdir", Path: "must-not-run"}}
	if r, err := s.dispatch(context.Background(), job); err != nil || r.Error != "unknown" || r.Offset != 0 {
		t.Fatal(r, err)
	}
	if _, err := root.Stat("must-not-run"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("repeated write")
	}
	hostname, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	handle, err := root.Open(".")
	if err != nil {
		t.Fatal(err)
	}
	identity, err := directoryID(handle)
	handle.Close()
	if err != nil {
		t.Fatal(err)
	}
	want := fmt.Sprintf("v2:%x", sha256.Sum256([]byte(token+"\x00"+hostname+"\x00"+dir+"\x00"+identity)))
	var polls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		polls.Add(1)
		var p struct {
			RootIdentity    string
			Writable        bool
			DeliveryVersion int
			Receipt         *receipt
		}
		if json.NewDecoder(r.Body).Decode(&p) != nil || p.RootIdentity != want || !p.Writable || p.DeliveryVersion != 2 ||
			p.Receipt == nil || p.Receipt.ID != id || p.Receipt.Result.Error != "unknown" || p.Receipt.Result.Offset != 0 {
			t.Error("incorrect write fence")
		}
		w.WriteHeader(401)
	}))
	defer server.Close()
	pairing := Pairing{Hub: server.URL, Token: token, Root: dir, Writable: true}
	for range 2 {
		if err := pairing.Run(context.Background()); !errors.Is(err, transport.ErrRevoked) {
			t.Fatal(err)
		}
	}
	if polls.Load() != 1 {
		t.Fatal("sent after revocation")
	}
	if _, err := root.Stat(path.Join(s.stageDir(), "quarantine/pending-receipt")); err != nil {
		t.Fatal(err)
	}
}
