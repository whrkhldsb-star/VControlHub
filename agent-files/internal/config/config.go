// Package config reads the versioned host config and the original files-only format.
package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/update"
)

type Config struct {
	Version    int            `json:"version"`
	Hub        string         `json:"hub"`
	StateDir   string         `json:"stateDir,omitempty"`
	Control    *Control       `json:"control,omitempty"`
	Files      []File         `json:"files,omitempty"`
	Update     *update.Policy `json:"update,omitempty"`
	configPath string
}

type Control struct {
	Token string `json:"token"`
}
type File struct {
	Token    string `json:"token"`
	Root     string `json:"root"`
	Writable bool   `json:"writable"`
}

var invalid = errors.New("invalid agent configuration")

func decode(raw []byte, legacyOnly bool) (Config, error) {
	var cfg Config
	var header struct {
		Version json.RawMessage `json:"version"`
	}
	if !utf8.Valid(raw) || json.Unmarshal(raw, &header) != nil {
		return cfg, invalid
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if header.Version == nil {
		var old struct {
			Hub string `json:"hub"`
			File
		}
		if d.Decode(&old) != nil {
			return cfg, errors.New("invalid file Agent configuration")
		}
		cfg = Config{Version: 2, Hub: old.Hub, Files: []File{old.File}}
	} else if legacyOnly || d.Decode(&cfg) != nil || cfg.Version != 2 {
		return Config{}, invalid
	}
	if cfg.Update != nil && cfg.Update.Enabled {
		if err := cfg.Update.Validate(); err != nil {
			return Config{}, err
		}
	}
	if cfg.Control == nil && len(cfg.Files) == 0 {
		return Config{}, errors.New("configure at least one channel")
	}
	return cfg, nil
}

func Load(name, override string, allowHTTP bool) (Config, error) {
	return load(name, override, allowHTTP, false, state.Private)
}

// The original vch-files executable accepts existing deployment permissions.
// vch-agent checks permissions even when upgrading an unversioned config.
func LoadLegacy(name string, allowHTTP bool) (Config, error) {
	return load(name, "", allowHTTP, true, nil)
}

func load(name, override string, allowHTTP, legacyOnly bool, private func(*os.File) bool) (Config, error) {
	file, err := os.Open(name)
	if err != nil {
		return Config{}, errors.New("cannot open agent configuration")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return Config{}, invalid
	}
	if private != nil && !private(file) {
		return Config{}, errors.New("restrict configuration permissions to the service account")
	}
	raw, err := io.ReadAll(io.LimitReader(file, 1<<20+1))
	if err != nil || len(raw) > 1<<20 {
		return Config{}, invalid
	}
	cfg, err := decode(raw, legacyOnly)
	if err != nil {
		return Config{}, err
	}
	hub, err := HubAddress(cfg.Hub, allowHTTP)
	if err != nil {
		return Config{}, err
	}
	if !legacyOnly && (hub.Path != "" && hub.Path != "/" || hub.RawPath != "" || hub.ForceQuery || strings.Contains(cfg.Hub, "#")) {
		return Config{}, errors.New("configure the hub origin without a path, query or fragment")
	}
	hub.Path, hub.RawPath = "", ""
	cfg.Hub = hub.String()
	if cfg.Control != nil && !validToken(cfg.Control.Token, "vca_") {
		return Config{}, errors.New("configure the control credential (it starts with vca_)")
	}
	configPath, err := filepath.Abs(name)
	if err != nil {
		return Config{}, invalid
	}
	resolvedConfig, err := filepath.EvalSymlinks(configPath)
	if err != nil {
		return Config{}, invalid
	}
	if !legacyOnly {
		if override != "" {
			cfg.StateDir = override
		}
		if cfg.StateDir == "" {
			cfg.StateDir = resolvedConfig + ".state"
		}
	}
	// Check the configured spellings too. Resolving the private paths can
	// expand a DOS short name shared by the config, state and share roots.
	if err := cfg.checkRoots(configPath); err != nil {
		return Config{}, err
	}
	cfg.configPath = resolvedConfig
	if !legacyOnly {
		cfg.StateDir, err = resolveState(cfg.StateDir)
		if err != nil {
			return Config{}, errors.New("invalid agent state directory")
		}
	}
	for _, f := range cfg.Files {
		if err := cfg.checkPrivatePaths(f.Root); err != nil {
			return Config{}, err
		}
	}
	if hub.Scheme == "http" {
		log.Print("the hub address uses http; the pairing token is sent unencrypted (-allow-insecure-http)")
	}
	return cfg, nil
}

func validToken(token, prefix string) bool {
	if !strings.HasPrefix(token, prefix) || len(token) <= len(prefix) {
		return false
	}
	for _, c := range token {
		if c <= 32 || c >= 127 {
			return false
		}
	}
	return true
}

// Resolve the nearest existing parent before creating any state. A missing
// leaf must not hide a symlink to a share higher in the path.
func resolveState(name string) (string, error) {
	dir, err := filepath.Abs(name)
	if err != nil {
		return "", err
	}
	var suffix string
	for {
		_, err := os.Lstat(dir)
		if err == nil {
			real, err := filepath.EvalSymlinks(dir)
			if err != nil {
				return "", err
			}
			// A Windows junction may survive EvalSymlinks as its final
			// component. Never create private state through such an alias.
			info, err := os.Lstat(real)
			if err != nil || !info.IsDir() {
				return "", errors.New("invalid state directory parent")
			}
			return filepath.Join(real, suffix), nil
		}
		if !errors.Is(err, os.ErrNotExist) || filepath.Dir(dir) == dir {
			return "", err
		}
		suffix = filepath.Join(filepath.Base(dir), suffix)
		dir = filepath.Dir(dir)
	}
}

func within(root, name string) bool {
	if root == "" || name == "" {
		return false
	}
	rel, err := filepath.Rel(root, name)
	return err == nil && (rel == "." || filepath.IsLocal(rel))
}

func (cfg *Config) checkRoots(configPath string) error {
	cfg.configPath = configPath
	tokens := make(map[string]bool)
	for i := range cfg.Files {
		f := &cfg.Files[i]
		if !validToken(f.Token, "vcf_") {
			return errors.New("configure the file pairing token (it starts with vcf_)")
		}
		if tokens[f.Token] {
			return errors.New("duplicate file credential")
		}
		tokens[f.Token] = true
		if !filepath.IsAbs(f.Root) || strings.ContainsRune(f.Root, 0) {
			return errors.New("configure an absolute shared directory")
		}
		f.Root = filepath.Clean(f.Root)
		if err := cfg.checkLocation(*f); err != nil {
			return err
		}
	}
	return nil
}

func (cfg Config) checkPrivatePaths(root string) error {
	if within(root, cfg.configPath) || within(root, cfg.StateDir) || within(cfg.StateDir, root) {
		return errors.New("store the configuration and state outside the shared directory")
	}
	return nil
}

func (cfg Config) checkLocation(f File) error {
	if filepath.Dir(f.Root) == f.Root {
		return errors.New("choose a shared subdirectory")
	}
	if err := cfg.checkPrivatePaths(f.Root); err != nil {
		return err
	}
	for _, other := range cfg.Files {
		if f.Token == other.Token {
			continue
		}
		if err := checkOverlap(f, other); err != nil {
			return err
		}
	}
	return nil
}

func checkOverlap(a, b File) error {
	if rel, err := filepath.Rel(a.Root, b.Root); err == nil && rel == "." {
		return errors.New("duplicate shared directory")
	}
	if (a.Writable || b.Writable) && (within(a.Root, b.Root) || within(b.Root, a.Root)) {
		return errors.New("writable shares must not overlap other shared directories")
	}
	return nil
}
