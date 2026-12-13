package config

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"vcontrolhub/agent-files/internal/state"
)

func TestUpdateConfigRequiresExplicitTrustAndManager(t *testing.T) {
	const base = `{"version":2,"hub":"https://hub.example","control":{"token":"vca_control"}`
	for _, raw := range []string{base + "}", base + `,"update":{"enabled":false}}`} {
		cfg, err := decode([]byte(raw), false)
		if err != nil || cfg.Update != nil && cfg.Update.Enabled {
			t.Fatal("unexpected updates", err)
		}
	}
	manager := "systemd"
	if runtime.GOOS == "windows" {
		manager = "windows-service"
	}
	key := base64.StdEncoding.EncodeToString(make([]byte, ed25519.PublicKeySize))
	enabled := base + `,"update":{"enabled":true,"manifestUrl":"https://releases.example/manifest.json","publicKeys":{"root":"` + key +
		`"},"channel":"stable","serviceName":"VControlHubAgent","serviceManager":"` + manager + `"}}`
	cfg, err := decode([]byte(enabled), false)
	if err != nil || cfg.Update == nil || cfg.Update.CheckIntervalSeconds != 3600 || cfg.Update.DrainTimeoutSeconds != 60 ||
		cfg.Update.RetryCooldownSeconds != 86400 {
		t.Fatal("update defaults", err)
	}
	for _, raw := range []string{
		strings.Replace(enabled, manager, "shell", 1),
		strings.Replace(enabled, key, "AAAA", 1),
		strings.Replace(enabled, "https://releases", "http://releases", 1),
		strings.Replace(enabled, "stable", "../edge", 1),
		strings.Replace(enabled, `"enabled":true`, `"enabled":true,"checkIntervalSeconds":-1`, 1),
		strings.Replace(enabled, `"enabled":true`, `"enabled":true,"drainTimeoutSeconds":-1`, 1),
		strings.Replace(enabled, `"enabled":true`, `"enabled":true,"drainTimeoutSeconds":3601`, 1),
		strings.Replace(enabled, `"enabled":true`, `"enabled":true,"retryCooldownSeconds":3600`, 1),
	} {
		if _, err := decode([]byte(raw), false); err == nil {
			t.Fatal("invalid policy accepted")
		}
	}
	if _, err := decode([]byte(enabled), true); err == nil {
		t.Fatal("vch-files accepted v2")
	}
}

func TestConfigVersionsAndPairings(t *testing.T) {
	dir := t.TempDir()
	private := filepath.Join(dir, "service")
	if err := state.EnsurePrivate(private); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(private, "config.json")
	root := t.TempDir()
	rootJSON, _ := json.Marshal(root)
	base := `"hub":"https://hub.example"`
	pair := `{"token":"vcf_test","root":` + string(rootJSON) + `}`
	for _, tt := range []struct {
		name, raw string
		control   bool
		files     int
	}{
		{"unversioned", `{` + base + `,"token":"vcf_old","root":` + string(rootJSON) + `}`, false, 1},
		{"control", `{"version":2,` + base + `,"control":{"token":"vca_test"}}`, true, 0},
		{"both", `{"version":2,` + base + `,"control":{"token":"vca_test"},"files":[` + pair + `]}`, true, 1},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if err := os.WriteFile(file, []byte(tt.raw), 0600); err != nil {
				t.Fatal(err)
			}
			cfg, err := Load(file, "", false)
			if err != nil || cfg.Version != 2 || (cfg.Control != nil) != tt.control || len(cfg.Files) != tt.files || cfg.StateDir == "" {
				t.Fatal("invalid normalization", err)
			}
			if tt.files == 1 && cfg.Files[0].Writable {
				t.Fatal("default must be read only")
			}
		})
	}
	for _, bad := range []string{
		`{"version":1,` + base + `,"files":[` + pair + `]}`,
		`{"version":null,` + base + `,"files":[` + pair + `]}`,
		`{"version":2,` + base + `}`,
		`{"version":2,` + base + `,"control":{"token":"vcf_secret"}}`,
		`{"version":2,` + base + `,"control":{"token":"vca_secret","extra":1}}`,
		`{"version":2,` + base + `,"token":"vcf_secret","files":[` + pair + `]}`,
		`{"version":2,` + base + `,"files":[` + strings.Replace(pair, "vcf_test", "vca_secret", 1) + `]}`,
		`{"version":2,` + base + `,"files":[` + pair + "," + pair + `]}`,
		`{"version":2,` + base + `,"files":[` + pair + "," + strings.Replace(pair, "test", "other", 1) + `]}`,
		`{"version":2,"hub":"http://lan","files":[` + pair + `]}`,
		`{"version":2,"hub":"https://hub/path","files":[` + pair + `]}`,
		`{"version":2,` + base + `,"files":[` + pair + `]}{}`,
	} {
		if err := os.WriteFile(file, []byte(bad), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(file, "", false); err == nil || strings.Contains(err.Error(), "secret") {
			t.Fatalf("invalid config accepted or leaked a secret: %v", err)
		}
	}
}

func TestConfigPermissionsAndStateOutsideShare(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "config.json")
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(Config{Version: 2, Hub: "http://lan", Files: []File{{Token: "vcf_fixture", Root: root}}})
	if err := os.WriteFile(file, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := load(file, "", true, false, func(*os.File) bool { return false }); err == nil {
		t.Fatal("accepted public config")
	}
	if runtime.GOOS == "linux" {
		if err := os.Chmod(file, 0640); err != nil {
			t.Fatal(err)
		}
		if _, err := Load(file, "", true); err == nil {
			t.Fatal("group-readable config")
		}
	}
	allow := func(*os.File) bool { return true }
	if _, err := load(file, "", true, false, allow); err != nil {
		t.Fatal(err)
	}
	if cfg, err := load(file, filepath.Join(root, "new", "state"), true, false, allow); err == nil {
		t.Fatalf("state %q inside root %q", cfg.StateDir, root)
	}
	link := filepath.Join(dir, "link")
	directoryAlias(t, root, link)
	if cfg, err := load(file, filepath.Join(link, "state"), true, false, allow); err == nil {
		t.Fatalf("state %q reached share %q via symlink %q", cfg.StateDir, root, link)
	}
	inside := filepath.Join(root, "config.json")
	if err := os.WriteFile(inside, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := load(inside, "", true, false, allow); err == nil {
		t.Fatal("config inside root")
	}
}

func directoryAlias(t *testing.T, target, alias string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		// Directory junctions work without SeCreateSymbolicLinkPrivilege.
		cmd := exec.Command("cmd.exe", "/d", "/c", "mklink", "/J", filepath.Base(alias), target)
		cmd.Dir = filepath.Dir(alias)
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("create junction: %s: %v", output, err)
		}
	} else if err := os.Symlink(target, alias); err != nil {
		t.Fatal(err)
	}
}

func TestPairingRootOverlap(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	parent := filepath.Join(base, "share")
	child := filepath.Join(parent, "nested")
	sibling := filepath.Join(base, "share-other")
	for _, dir := range []string{child, sibling} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	check := func(a, b string, writableA, writableB bool) error {
		cfg := Config{Version: 2, Files: []File{
			{Token: "vcf_first", Root: a, Writable: writableA},
			{Token: "vcf_second", Root: b, Writable: writableB},
		}}
		if err := cfg.checkRoots(filepath.Join(base, "config.json")); err != nil {
			return err
		}
		roots := cfg.ShareRoots()
		return roots.WithRoot(cfg.Files[0], func(*os.Root) error {
			return roots.WithRoot(cfg.Files[1], func(*os.Root) error { return nil })
		})
	}
	for _, roots := range [][2]string{{parent, child}, {child, parent}} {
		for _, writable := range [][2]bool{{true, false}, {false, true}, {true, true}} {
			if err := check(roots[0], roots[1], writable[0], writable[1]); err == nil {
				t.Fatalf("accepted overlapping pairings %v, writable %v", roots, writable)
			}
		}
	}
	if err := check(parent, child, false, false); err != nil {
		t.Fatal("read-only pairings", err)
	}
	if err := check(parent, sibling, true, true); err != nil {
		t.Fatal("disjoint pairings", err)
	}
	t.Run("symlink", func(t *testing.T) {
		alias := filepath.Join(base, "alias")
		directoryAlias(t, child, alias)
		if _, err := os.Stat(alias); err != nil {
			t.Fatal("resolve aliased root", err)
		}
		if err := check(alias, parent, false, true); err == nil {
			t.Fatal("accepted a nested share through a symlink")
		}
	})
}

func TestOfflineShareValidationAndLateAlias(t *testing.T) {
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	offline := filepath.Join(base, "missing")
	private := filepath.Join(base, "state")
	cfg := Config{StateDir: private, Files: []File{{Token: "vcf_missing", Root: offline, Writable: true}}}
	configPath := filepath.Join(base, "agent.json")
	if err := cfg.checkRoots(configPath); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"relative", offline + "\x00", offline, filepath.Join(offline, "child"), base, private} {
		other := Config{StateDir: private, Files: []File{cfg.Files[0], {Token: "vcf_other", Root: bad}}}
		if err := other.checkRoots(configPath); err == nil {
			t.Fatalf("accepted invalid or overlapping root %q", bad)
		}
	}
	roots := cfg.ShareRoots()
	unexpected := func(*os.Root) error { t.Fatal("opened unavailable or private root"); return nil }
	if err := roots.WithRoot(cfg.Files[0], unexpected); !os.IsNotExist(err) {
		t.Fatal("missing mount", err)
	}
	if err := os.Mkdir(private, 0700); err != nil {
		t.Fatal(err)
	}
	directoryAlias(t, private, offline)
	if err := roots.WithRoot(cfg.Files[0], unexpected); err == nil {
		t.Fatal("accepted a mount redirected to the state directory")
	}
}

func TestLegacyPairingRetriesMissingDirectory(t *testing.T) {
	base := t.TempDir()
	mount := filepath.Join(base, "mount")
	name := filepath.Join(base, "file-agent.json")
	if err := state.WriteJSON(name, map[string]string{"hub": "https://hub.example", "token": "vcf_file", "root": mount}); err != nil {
		t.Fatal(err)
	}
	cfg, err := LoadLegacy(name, false)
	if err != nil {
		t.Fatal(err)
	}
	roots := cfg.ShareRoots()
	open := func() error {
		return roots.WithRoot(cfg.Files[0], func(*os.Root) error { return nil })
	}
	if err := open(); !os.IsNotExist(err) {
		t.Fatal("expected unavailable mount", err)
	}
	if err := os.Mkdir(mount, 0700); err != nil {
		t.Fatal(err)
	}
	if err := open(); err != nil {
		t.Fatal("mount did not recover", err)
	}
}
