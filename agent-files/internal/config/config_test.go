package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"vcontrolhub/agent-files/internal/state"
)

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
	root := t.TempDir()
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
	if _, err := load(file, filepath.Join(root, "new", "state"), true, false, allow); err == nil {
		t.Fatal("state inside root")
	}
	link := filepath.Join(dir, "link")
	if os.Symlink(root, link) == nil {
		if _, err := load(file, filepath.Join(link, "state"), true, false, allow); err == nil {
			t.Fatal("state via symlink")
		}
	}
	inside := filepath.Join(root, "config.json")
	if err := os.WriteFile(inside, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := load(inside, "", true, false, allow); err == nil {
		t.Fatal("config inside root")
	}
}
