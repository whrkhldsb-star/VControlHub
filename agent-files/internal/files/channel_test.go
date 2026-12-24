package files

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

func TestUncertainMutationReceiptsSurviveRedelivery(t *testing.T) {
	for _, fault := range []string{
		"delete confirmation sync", "delete cancellation", "rename sync", "publish sync",
		"publish metadata", "copy sync", "promote sync", "mkdir sync", "receipt sync",
	} {
		t.Run(fault, func(t *testing.T) {
			root, err := os.OpenRoot(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer root.Close()
			s := share{root: root, writable: true, namespace: "fault"}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			op := operation{jobID: "job", deadline: time.Now().Add(time.Minute), Path: "target"}
			switch fault {
			case "delete confirmation sync", "delete cancellation":
				if err := root.Mkdir("target", 0700); err != nil {
					t.Fatal(err)
				}
				if err := root.WriteFile("target/child", []byte("data"), 0600); err != nil {
					t.Fatal(err)
				}
				st, err := s.handle(operation{Op: "stat", Path: op.Path})
				if err != nil {
					t.Fatal(err)
				}
				op.Op, op.Directory, op.Recursive, op.Version = "delete", true, true, st.Entry.Version
			case "publish sync", "publish metadata":
				op.Op, op.Digest = "begin", digest(nil)
				if _, err := s.handle(op); err != nil {
					t.Fatal(err)
				}
				op.Op, op.Version = "publish", "absent"
			case "mkdir sync":
				op.Op = "mkdir"
			default:
				if err := root.WriteFile("source", []byte("data"), 0600); err != nil {
					t.Fatal(err)
				}
				switch fault {
				case "promote sync":
					op.Op, op.Step, op.CopyID, op.Destination = "copy-step", "stage", digest(nil), "source"
					if _, err := s.handle(op); err != nil {
						t.Fatal(err)
					}
					op.Step = "promote"
				case "copy sync":
					op.Op, op.Path, op.Destination = "copy", "source", "target"
				default:
					op.Op, op.Path, op.Destination = "rename-exclusive", "source", "target"
				}
			}
			injected := false
			s.syncDir = func(dir *os.File) error {
				if err := syncDirectory(dir); err != nil || injected {
					return err
				}
				if op.Op == "delete" {
					markers, err := filepath.Glob(filepath.Join(root.Name(), ".vch-deletions-*", "*.confirmed"))
					if err != nil || len(markers) == 0 {
						return err
					}
				} else if _, err := root.Stat("target"); err != nil {
					return nil
				}
				if fault == "receipt sync" {
					var r receipt
					if !s.readIntent(s.jobMarker(op.jobID), &r) || r.ID != op.jobID {
						return nil
					}
				}
				injected = true
				switch fault {
				case "delete cancellation":
					cancel()
					return nil
				case "publish metadata":
					// Make the newly linked public name fail the single-link check.
					if err := root.Link("target", "other"); err != nil {
						t.Fatal(err)
					}
					return nil
				case "rename sync":
					return os.ErrPermission
				default:
					return io.ErrUnexpectedEOF
				}
			}
			job := work{ID: op.jobID, Operation: op}
			answer, err := s.dispatch(ctx, job)
			if !injected || err != nil || answer.Error != "unknown" {
				t.Fatalf("fault injected=%v, receipt=%+v, err=%v", injected, answer, err)
			}
			restarted := share{root: root, writable: true, namespace: s.namespace}
			if r := restarted.pendingReceipt(); r == nil || r.Result.Error != "unknown" {
				t.Fatal("lost pending fence", r)
			}
			if err := restarted.removeMarker("pending-receipt"); err != nil {
				t.Fatal(err)
			}
			restarted.cleanup(time.Now().Add(49 * time.Hour))
			if r, err := restarted.dispatch(context.Background(), job); err != nil || r.Error != "unknown" {
				t.Fatal("redelivery cleared fence", r, err)
			}
		})
	}
}

func TestCancelledBeforeMutationHasDefinitiveReceipt(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	s := share{root: root, writable: true}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	job := work{ID: "cancelled", Operation: operation{Op: "mkdir", Path: "target"}}
	if r, err := s.dispatch(ctx, job); err != nil || r.Error != "changed" {
		t.Fatal("unexpected pre-write receipt", r, err)
	}
	if _, err := root.Stat("target"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("cancelled operation created a directory", err)
	}
}

func TestInterruptedWriteKeepsItsFenceWhileThePairingIsRefused(t *testing.T) {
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
	pairing := Pairing{Hub: server.URL, Token: token, Writable: true}
	for range 2 {
		if err := pairing.Run(context.Background(), root); !errors.Is(err, transport.ErrRevoked) {
			t.Fatal(err)
		}
	}
	if polls.Load() != 2 {
		t.Fatal("one refused run, one question", polls.Load())
	}
	if r, err := s.dispatch(context.Background(), job); err != nil || r.Error != "unknown" {
		t.Fatal("a refused pairing cleared the fence", r, err)
	}
}
