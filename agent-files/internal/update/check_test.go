package update

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/state"
)

func TestQueuedUpdateReverifiesBeforeSwapAndRollsBack(t *testing.T) {
	i, priv, _ := installation(t)
	m := release("next")
	i.RunningVersion = m.Version
	nextKey, _ := key(t)
	m.Rotations = []Rotation{{KeyID: "next", PublicKey: nextKey}}
	raw, sig := sign(t, m, priv)
	newer := m
	newer.Sequence++
	newRaw, newSig := sign(t, newer, priv)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected request or credential")
		}
		switch r.URL.Path {
		case "/assets/manifest.json":
			w.Write(raw)
		case "/assets/manifest.json.sig":
			w.Write(sig)
		case "/assets/new.json":
			w.Write(newRaw)
		case "/assets/new.json.sig":
			w.Write(newSig)
		case "/assets/" + m.Artifacts[0].Name:
			io.WriteString(w, "next")
		case "/redirect":
			http.Redirect(w, r, "/assets/manifest.json", http.StatusFound)
		case "/oversized":
			w.Write(make([]byte, 1<<20+1))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	i.transport = server.Client().Transport
	address := server.URL + "/assets/manifest.json"
	for _, invalid := range []string{"http://host/manifest", server.URL + "/redirect", server.URL + "/oversized", address + "?token=secret"} {
		if ok, err := i.Check(t.Context(), invalid); ok || err == nil {
			t.Fatal("accepted invalid manifest URL or response", invalid)
		}
	}
	queue := func() {
		t.Helper()
		ok, err := i.Check(t.Context(), address)
		if err != nil || !ok {
			t.Fatal("queue", ok, err)
		}
	}
	queue()
	data, err := os.ReadFile(i.offerPath())
	var queued offer
	if err != nil || json.Unmarshal(data, &queued) != nil {
		t.Fatal("missing queued manifest")
	}
	queued.Signature[0] ^= 1
	if err := state.WriteJSON(i.offerPath(), queued); err != nil {
		t.Fatal(err)
	}
	if err := i.Apply(t.Context(), address); !errors.Is(err, errSignature) {
		t.Fatal("accepted changed offer", err)
	}
	service := i.Service.(*supervisor)
	if service.activations != 0 {
		t.Fatal("untrusted image reached service manager")
	}
	queue()
	service.fail = "next"
	if err := i.Apply(t.Context(), address); err == nil {
		t.Fatal("missing activation failure")
	}
	if previous, err := os.ReadFile(i.Binary); err != nil || string(previous) != "healthy" {
		t.Fatal("failed rollback", err)
	}
	var failure failedRelease
	data, err = os.ReadFile(i.failedPath())
	if err != nil || json.Unmarshal(data, &failure) != nil || failure.Sequence != m.Sequence || failure.Version != m.Version || failure.FailedAt.IsZero() {
		t.Fatal("missing failed release details", failure, err)
	}
	if ok, err := i.Check(t.Context(), address); err != nil || ok {
		t.Fatal("requeued failed activation", err)
	}
	if _, err := os.Stat(i.offerPath()); !os.IsNotExist(err) {
		t.Fatal("left a failed offer for the helper", err)
	}
	address = server.URL + "/assets/new.json"
	queue()
	service.fail = ""
	if err := i.Apply(t.Context(), address); err != nil {
		t.Fatal(err)
	}
	if image, err := os.ReadFile(i.Binary); err != nil || !bytes.Equal(image, []byte("next")) {
		t.Fatal("missing installed binary", err)
	}
	if backup, err := os.ReadFile(i.Binary + ".prev"); err != nil || string(backup) != "healthy" {
		t.Fatal("missing rollback image", err)
	}
	if current, err := i.current(); err != nil || !nextKey.Equal(current.Keys["next"]) {
		t.Fatal("missed the key rotation on a freshly installed release", err)
	}
	if ok, err := i.Check(t.Context(), address); err != nil || ok {
		t.Fatal("requeued installed sequence", err)
	}
}

func TestHigherSequenceCannotDowngradeRunningOrCommittedVersion(t *testing.T) {
	i, priv, base := installation(t)
	i.RunningVersion = "2.1.0"
	m := release("next")
	raw, sig := sign(t, m, priv)
	if err := i.Install(t.Context(), raw, sig, base); !errors.Is(err, errRollback) {
		t.Fatal("downgraded first install", err)
	}
	m.Version = "2.2.0"
	raw, sig = sign(t, m, priv)
	if err := i.Install(t.Context(), raw, sig, base); err != nil {
		t.Fatal(err)
	}
	m.Version = "2.2.0-rc.1"
	m.Sequence++
	raw, sig = sign(t, m, priv)
	if err := i.Install(t.Context(), raw, sig, base); !errors.Is(err, errRollback) {
		t.Fatal("accepted prerelease downgrade", err)
	}
	future := time.Now().Add(time.Minute)
	m.PublishedAt = &future
	raw, sig = sign(t, m, priv)
	if err := i.Install(t.Context(), raw, sig, base); !errors.Is(err, errManifest) {
		t.Fatal("accepted future release", err)
	}
}

func TestHandoffWaitsForHelperAfterItTakesTheOffer(t *testing.T) {
	i, _, _ := installation(t)
	lock, err := i.lock()
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	for _, withdraw := range []bool{false, true} {
		if finished, err := i.HandoffFinished(withdraw); finished || err != nil {
			t.Fatal("resumed intake during helper download", err)
		}
	}
	if err := lock.Close(); err != nil {
		t.Fatal(err)
	}
	if finished, err := i.HandoffFinished(false); !finished || err != nil {
		t.Fatal("failed to resume after helper exit", err)
	}
}
