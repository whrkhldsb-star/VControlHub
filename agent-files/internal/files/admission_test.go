package files

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path"
	"sync/atomic"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/supervise"
)

func TestHeldFileShareDeliversReceiptWithoutOfferingWrites(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	const token = "vcf_receipt"
	s := share{root: root, namespace: digest([]byte(token)), writable: true}
	if err := s.ensureStageDir(); err != nil {
		t.Fatal(err)
	}
	marker := path.Join(s.stageDir(), "pending-receipt")
	if err := s.replaceRecord(marker, "pending"); err != nil {
		t.Fatal(err)
	}
	var polls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		polls.Add(1)
		var p struct {
			Writable bool
			Receipt  *receipt
		}
		if json.NewDecoder(r.Body).Decode(&p) != nil || p.Writable || p.Receipt == nil || p.Receipt.ID != "pending" {
			t.Error("expected a read-only receipt poll", p)
		}
		io.WriteString(w, `{"job":null}`)
	}))
	defer server.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	pairing := Pairing{Hub: server.URL, Token: token, Writable: true, Admission: supervise.NewHeldAdmission()}
	done := make(chan error, 1)
	go func() { done <- pairing.Run(ctx, root) }()
	for ctx.Err() == nil {
		if _, err := root.Stat(marker); errors.Is(err, os.ErrNotExist) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	if err := <-done; err != nil || polls.Load() != 1 {
		t.Fatal("receipt was not delivered while held", err, polls.Load())
	}
	if _, err := root.Stat(marker); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("acknowledged receipt retained", err)
	}
}
