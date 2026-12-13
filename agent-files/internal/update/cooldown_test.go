package update

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/state"
)

func failActivation(t *testing.T, i Installer, priv ed25519.PrivateKey, base string, m Manifest) {
	t.Helper()
	service := i.Service.(*supervisor)
	service.fail = "next"
	raw, sig := sign(t, m, priv)
	if err := i.Install(t.Context(), raw, sig, base); err == nil {
		t.Fatal("accepted failed activation")
	}
	service.fail = ""
	if readText(t, i.Binary) != "healthy" {
		t.Fatal("failed activation was not rolled back")
	}
}

func backdateFailure(t *testing.T, i Installer, age time.Duration) {
	t.Helper()
	var failed failedRelease
	data, err := os.ReadFile(i.failedPath())
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &failed); err != nil {
		t.Fatal(err)
	}
	failed.FailedAt = time.Now().Add(-age).UTC()
	if err := state.WriteJSON(i.failedPath(), failed); err != nil {
		t.Fatal(err)
	}
}

func TestFailedReleaseIsRetriedOnlyAfterItsCooldown(t *testing.T) {
	i, priv, base := installation(t)
	m := release("next")
	failActivation(t, i, priv, base, m)
	raw, sig := sign(t, m, priv)
	if err := i.Install(t.Context(), raw, sig, base); !errors.Is(err, errCoolingDown) || !errors.Is(err, errRollback) {
		t.Fatal("retried a failed release within its cooldown", err)
	}
	backdateFailure(t, i, 23*time.Hour)
	if err := i.Install(t.Context(), raw, sig, base); !errors.Is(err, errCoolingDown) {
		t.Fatal("default cooldown is shorter than 24 hours", err)
	}
	backdateFailure(t, i, 25*time.Hour)
	if err := i.Install(t.Context(), raw, sig, base); err != nil {
		t.Fatal("a transient failure froze the release", err)
	}
	if readText(t, i.Binary) != "next" {
		t.Fatal("retried release was not installed")
	}
	if c, err := i.current(); err != nil || c.Sequence != m.Sequence {
		t.Fatal("retried release was not committed", err)
	}
}

func TestNewerSequenceBypassesAFailedReleaseCooldown(t *testing.T) {
	i, priv, base := installation(t)
	m := release("next")
	failActivation(t, i, priv, base, m)
	m.Sequence++
	raw, sig := sign(t, m, priv)
	if err := i.Install(t.Context(), raw, sig, base); err != nil {
		t.Fatal("a newer release waited for an older failure", err)
	}
	if c, err := i.current(); err != nil || c.Sequence != m.Sequence {
		t.Fatal("newer release was not committed", err)
	}
}

func TestConfiguredCooldownAndClockReset(t *testing.T) {
	i, priv, base := installation(t)
	m := release("next")
	failActivation(t, i, priv, base, m)
	raw, sig := sign(t, m, priv)
	backdateFailure(t, i, 7*time.Hour)
	if err := i.Install(t.Context(), raw, sig, base); !errors.Is(err, errCoolingDown) {
		t.Fatal("default cooldown ignored", err)
	}
	shorter := i
	shorter.RetryCooldown = 6 * time.Hour
	if err := shorter.Install(t.Context(), raw, sig, base); err != nil {
		t.Fatal("configured cooldown ignored", err)
	}

	now := time.Now()
	for _, tt := range []struct {
		name    string
		offset  time.Duration
		cooling bool
	}{
		{"recent", -time.Hour, true},
		{"expired", -25 * time.Hour, false},
		{"small clock skew", time.Hour, true},
		{"clock reset", 25 * time.Hour, false},
	} {
		if got := (failedRelease{FailedAt: now.Add(tt.offset)}).coolingDown(now, 24*time.Hour); got != tt.cooling {
			t.Errorf("%s: cooling down = %v", tt.name, got)
		}
	}
}

func TestCheckOffersAFailedReleaseAgainAfterItsCooldown(t *testing.T) {
	i, priv, base := installation(t)
	m := release("next")
	failActivation(t, i, priv, base, m)
	raw, sig := sign(t, m, priv)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/stable/manifest.json":
			w.Write(raw)
		case "/stable/manifest.json.sig":
			w.Write(sig)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	i.transport = server.Client().Transport
	address := server.URL + "/stable/manifest.json"
	if ok, err := i.Check(t.Context(), address); ok || err != nil {
		t.Fatal("queued a release during its cooldown", ok, err)
	}
	if _, err := os.Stat(i.offerPath()); !os.IsNotExist(err) {
		t.Fatal("left an offer for a cooling-down release", err)
	}
	backdateFailure(t, i, 25*time.Hour)
	if ok, err := i.Check(t.Context(), address); !ok || err != nil {
		t.Fatal("never offered the release again", ok, err)
	}
}

func TestPolicyRetryCooldownBounds(t *testing.T) {
	policy := func(seconds int) *Policy {
		return &Policy{ManifestURL: "https://releases.example/manifest.json", Channel: "stable", ServiceName: "vch-agent",
			ServiceManager: map[string]string{"linux": "systemd", "windows": "windows-task"}[runtime.GOOS],
			PublicKeys:     map[string]ed25519.PublicKey{"root": make([]byte, ed25519.PublicKeySize)}, RetryCooldownSeconds: seconds}
	}
	p := policy(0)
	if err := p.Validate(); err != nil || p.RetryCooldownSeconds != 86400 {
		t.Fatal("default retry cooldown", p.RetryCooldownSeconds, err)
	}
	for _, seconds := range []int{21600, 2592000} {
		if err := policy(seconds).Validate(); err != nil {
			t.Fatal("rejected a valid cooldown", seconds, err)
		}
	}
	for _, seconds := range []int{-1, 3600, 21599, 2592001, 1 << 62} {
		if err := policy(seconds).Validate(); err == nil {
			t.Fatal("accepted a cooldown that permits rapid retry loops or overflows", seconds)
		}
	}
}
