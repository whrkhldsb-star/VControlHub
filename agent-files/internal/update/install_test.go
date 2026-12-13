package update

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/state"
)

func release(body string) Manifest {
	hash := sha256.Sum256([]byte(body))
	artifact := Artifact{OS: runtime.GOOS, Arch: runtime.GOARCH, Name: "vch-agent-" + runtime.GOOS + "-" + runtime.GOARCH,
		SHA256: hex.EncodeToString(hash[:]), Size: int64(len(body))}
	if runtime.GOOS == "windows" {
		artifact.Name += ".exe"
	}
	return Manifest{Format: 1, Product: Product, KeyID: "root", Version: "2.0", Channel: "stable", Sequence: 2,
		ExpiresAt: time.Now().Add(time.Hour), Artifacts: []Artifact{artifact}}
}

func key(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return pub, priv
}

func sign(t *testing.T, m Manifest, priv ed25519.PrivateKey) ([]byte, []byte) {
	raw, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return raw, ed25519.Sign(priv, raw)
}

func TestManifestTrustTargetAndExpiry(t *testing.T) {
	pub, priv := key(t)
	other, unknown := key(t)
	policy := trust{Sequence: 1, Keys: map[string]ed25519.PublicKey{"root": pub}}
	for _, test := range []struct {
		name  string
		alter func(*Manifest)
	}{
		{"format", func(m *Manifest) { m.Format = 0 }},
		{"product", func(m *Manifest) { m.Product = "other" }},
		{"channel", func(m *Manifest) { m.Channel = "nightly" }},
		{"expired", func(m *Manifest) { m.ExpiresAt = time.Now().Add(-time.Second) }},
		{"rollback", func(m *Manifest) { m.Sequence = 1 }},
		{"platform", func(m *Manifest) { m.Artifacts[0].OS = "other" }},
		{"architecture", func(m *Manifest) { m.Artifacts[0].Arch = "other" }},
		{"duplicate", func(m *Manifest) { m.Artifacts = append(m.Artifacts, m.Artifacts[0]) }},
		{"traversal", func(m *Manifest) { m.Artifacts[0].Name = "../replacement" }},
		{"key substitution", func(m *Manifest) { m.Rotations = []Rotation{{"root", other}} }},
		{"retire last key", func(m *Manifest) { m.RevokedKeyIDs = []string{"root"} }},
		{"unknown retirement", func(m *Manifest) { m.RevokedKeyIDs = []string{"unknown"} }},
	} {
		t.Run(test.name, func(t *testing.T) {
			m := release("image")
			test.alter(&m)
			raw, sig := sign(t, m, priv)
			if _, _, err := verify(raw, sig, "stable", policy, time.Now()); err == nil {
				t.Fatal("invalid release accepted")
			}
		})
	}
	raw, sig := sign(t, release("image"), priv)
	if _, _, err := verify(append(raw, ' '), sig, "stable", policy, time.Now()); !errors.Is(err, errSignature) {
		t.Fatal("exact bytes", err)
	}
	sig[3] ^= 1
	if _, _, err := verify(raw, sig, "stable", policy, time.Now()); !errors.Is(err, errSignature) {
		t.Fatal("tampering", err)
	}
	m := release("image")
	m.KeyID = "other"
	m.Rotations = []Rotation{{"other", other}}
	raw, sig = sign(t, m, unknown)
	if _, _, err := verify(raw, sig, "stable", policy, time.Now()); !errors.Is(err, errSignature) {
		t.Fatal("self-authorized key", err)
	}
}

func TestRetiredSigningKeyStaysRevokedAfterRestart(t *testing.T) {
	i, old, base := installation(t)
	pub, current := key(t)
	m := release("next")
	m.Sequence = 1
	m.Rotations = []Rotation{{"next", pub}}
	m.RevokedKeyIDs = []string{"root"}
	raw, sig := sign(t, m, old)
	service := i.Service.(*supervisor)
	service.fail = "next"
	if err := i.Install(context.Background(), raw, sig, base); err == nil {
		t.Fatal("accepted failed activation")
	}
	service.fail = ""
	m.Sequence++
	raw, sig = sign(t, m, old)
	if err := i.Install(context.Background(), raw, sig, base); err != nil {
		t.Fatal("new sequence after failed activation", err)
	}
	restarted := Installer{Dir: i.Dir, Binary: i.Binary, Channel: i.Channel, Service: service, transport: i.transport,
		Pinned: map[string]ed25519.PublicKey{"root": i.Pinned["root"], "alias": i.Pinned["root"]}}
	policy, err := restarted.current()
	if err != nil || len(policy.Keys) != 1 || !pub.Equal(policy.Keys["next"]) || !i.Pinned["root"].Equal(policy.RevokedKeys["root"]) {
		t.Fatal("lost retirement on restart", err)
	}
	m.Sequence, m.Rotations, m.RevokedKeyIDs = 3, nil, nil
	for _, id := range []string{"root", "alias"} {
		m.KeyID = id
		raw, sig = sign(t, m, old)
		if err := restarted.Install(context.Background(), raw, sig, base); !errors.Is(err, errSignature) {
			t.Fatal("accepted retired signer", id, err)
		}
	}
	m.KeyID = "next"
	for _, rotation := range []Rotation{{"root", pub}, {"reintroduced", i.Pinned["root"]}} {
		m.Rotations = []Rotation{rotation}
		raw, sig = sign(t, m, current)
		if err := restarted.Install(context.Background(), raw, sig, base); !errors.Is(err, errSignature) {
			t.Fatal("reintroduced retired key", rotation.KeyID, err)
		}
	}
	m.Rotations = nil
	raw, sig = sign(t, m, current)
	if err := restarted.Install(context.Background(), raw, sig, base); err != nil {
		t.Fatal("replacement key", err)
	}
	m.KeyID, m.Sequence = "root", 4
	raw, sig = sign(t, m, old)
	if err := i.Install(context.Background(), raw, sig, base); !errors.Is(err, errSignature) {
		t.Fatal("later activation lost retirement", err)
	}
}

type supervisor struct {
	binary      string
	fail        string
	crash       string
	activations int
	drained     bool
	onActivate  func()
}

// errUpdaterKilled stands in for the updater process dying mid-handover.
var errUpdaterKilled = errors.New("updater killed")

func (s *supervisor) Drain(context.Context) error { s.drained = true; return nil }
func (s *supervisor) Activate(context.Context) error {
	s.activations++
	if s.onActivate != nil {
		s.onActivate()
	}
	if !s.drained {
		return errors.New("activated before drain")
	}
	s.drained = false
	data, err := os.ReadFile(s.binary)
	if err != nil {
		return err
	}
	if string(data) == s.crash {
		// Deferred cleanups still run, as the OS releases locks of a dead process.
		panic(errUpdaterKilled)
	}
	if string(data) == s.fail {
		return errors.New("health probe failed")
	}
	return nil
}

func installation(t *testing.T) (Installer, ed25519.PrivateKey, string) {
	t.Helper()
	pub, priv := key(t)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.Header.Get("Authorization") != "" || r.URL.Path != "/assets/"+release("next").Artifacts[0].Name {
			t.Error("invalid asset request")
		}
		io.WriteString(w, "next")
	}))
	t.Cleanup(server.Close)
	base := t.TempDir()
	binary := filepath.Join(base, "agent")
	if err := os.WriteFile(binary, []byte("healthy"), 0700); err != nil {
		t.Fatal(err)
	}
	service := &supervisor{binary: binary}
	installer := Installer{Binary: binary, Dir: filepath.Join(base, "install"), Channel: "stable", Service: service,
		Pinned: map[string]ed25519.PublicKey{"root": pub}, transport: server.Client().Transport}
	installer.Replace = func(staged, binary string) error {
		if !service.drained {
			t.Error("swapped running binary")
		}
		return state.Replace(staged, binary)
	}
	return installer, priv, server.URL + "/assets"
}

func TestArtifactIntegrityAndHTTPS(t *testing.T) {
	i, priv, base := installation(t)
	for _, payload := range []string{"shorter", "evil"} {
		raw, sig := sign(t, release(payload), priv)
		if err := i.Install(context.Background(), raw, sig, base); err == nil {
			t.Fatal("invalid artifact accepted")
		}
	}
	raw, sig := sign(t, release("next"), priv)
	if err := i.Install(context.Background(), raw, sig, "http://invalid"); err == nil {
		t.Fatal("plaintext download")
	}
	if i.Service.(*supervisor).activations != 0 {
		t.Fatal("activated unverified image")
	}
}

func TestFailedHealthRollbackAndDurableRotation(t *testing.T) {
	i, priv, base := installation(t)
	pub2, priv2 := key(t)
	m := release("next")
	m.Sequence = 1
	m.Rotations = []Rotation{{"new", pub2}}
	raw, sig := sign(t, m, priv)
	service := i.Service.(*supervisor)
	service.fail = "next"
	if err := i.Install(context.Background(), raw, sig, base); err == nil {
		t.Fatal("accepted failed activation")
	}
	if data, err := os.ReadFile(i.Binary); err != nil || string(data) != "healthy" || service.activations != 2 {
		t.Fatal("failed rollback", err)
	}
	if c, err := i.current(); err != nil || c.Sequence != 0 || len(c.Keys) != 1 {
		t.Fatal("committed before health", err)
	}
	service.fail = ""
	if err := i.Install(context.Background(), raw, sig, base); !errors.Is(err, errRollback) {
		t.Fatal("retried a rolled-back release", err)
	}
	m.Sequence++
	raw, sig = sign(t, m, priv)
	if err := i.Install(context.Background(), raw, sig, base); err != nil {
		t.Fatal(err)
	}
	if err := i.Install(context.Background(), raw, sig, base); !errors.Is(err, errRollback) {
		t.Fatal("replayed release", err)
	}
	m.KeyID, m.Sequence, m.Rotations = "new", 3, nil
	raw, sig = sign(t, m, priv2)
	if err := i.Install(context.Background(), raw, sig, base); err != nil {
		t.Fatal("rotated key", err)
	}
	if c, err := i.current(); err != nil || c.Sequence != 3 {
		t.Fatal("missing high-water", err)
	}
}

// A started candidate holds new work while the handover is pending, so the
// marker must outlive the activation and go only once the release is
// committed or the previous executable restored.
func TestHandoverStaysPendingUntilTheReleaseIsCommitted(t *testing.T) {
	i, priv, base := installation(t)
	service := i.Service.(*supervisor)
	var during []bool
	service.onActivate = func() {
		pending, err := i.HandoverPending()
		if err != nil {
			t.Error(err)
		}
		during = append(during, pending)
	}
	if pending, err := i.HandoverPending(); pending || err != nil {
		t.Fatal("pending without an update", err)
	}
	service.fail = "next"
	raw, sig := sign(t, release("next"), priv)
	if err := i.Install(context.Background(), raw, sig, base); err == nil {
		t.Fatal("accepted failed activation")
	}
	if pending, err := i.HandoverPending(); pending || err != nil || len(during) != 2 || !during[0] || !during[1] {
		t.Fatal("rollback left the handover pending or cleared it during activation", during, err)
	}
	service.fail, during = "", nil
	m := release("next")
	m.Sequence = 3
	raw, sig = sign(t, m, priv)
	if err := i.Install(context.Background(), raw, sig, base); err != nil {
		t.Fatal(err)
	}
	if pending, err := i.HandoverPending(); pending || err != nil || len(during) != 1 || !during[0] {
		t.Fatal("commit left the handover pending or cleared it during activation", during, err)
	}
}

func TestInterruptedHandoverVerifiesBackup(t *testing.T) {
	i, _, _ := installation(t)
	if err := state.EnsurePrivate(i.Dir); err != nil {
		t.Fatal(err)
	}
	backup, healthy, err := copyImage(i.Binary, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := state.Replace(backup, i.backup()); err != nil {
		t.Fatal(err)
	}
	p := pending{Binary: i.Binary, Channel: i.Channel, Sequence: 4, Healthy: healthy}
	if err := state.WriteJSON(i.marker(), p); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(i.Binary, []byte("unconfirmed"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(i.backup(), []byte("corrupt"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := i.Recover(context.Background()); err == nil {
		t.Fatal("restored modified binary")
	}
	if err := os.WriteFile(i.backup(), []byte("healthy"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := i.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(i.Binary); err != nil || string(data) != "healthy" {
		t.Fatal("failed recovery", err)
	}
	if err := i.Recover(context.Background()); err != nil {
		t.Fatal(err)
	}
}

// The hub's uninstallers remove the rollback copy by this name (AGENT_SSH_CLEANUP_SCRIPT and
// windowsAgentSelfRemoval): renaming it would leave an Agent binary behind on every host.
func TestRollbackCopySitsBesideTheBinary(t *testing.T) {
	binary := filepath.Join(t.TempDir(), "vch-agent")
	if got := (Installer{Binary: binary}).backup(); got != binary+".prev" {
		t.Fatalf("rollback copy %q, want %q", got, binary+".prev")
	}
}
