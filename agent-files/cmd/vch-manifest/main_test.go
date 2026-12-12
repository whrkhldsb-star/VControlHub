package main

import (
	"bytes"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/update"
)

func generate(t *testing.T, path string) (string, string) {
	t.Helper()
	var output bytes.Buffer
	args := []string{"keygen", "-private-key", path}
	if err := run(args, &output); err != nil {
		t.Fatal(err)
	}
	if err := run(args, io.Discard); err == nil {
		t.Fatal("overwrote a signing key")
	}
	key, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer key.Close()
	info, err := key.Stat()
	if err != nil || !state.Private(key) || runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
		t.Fatal("key permissions", err)
	}
	pin := strings.TrimSpace(output.String())
	id, encoded, ok := strings.Cut(pin, "=")
	public, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || !ok || len(public) != ed25519.PublicKeySize || id == "" {
		t.Fatal("invalid public key output")
	}
	return id, pin
}

func TestOfflineSigningRotationAndVerification(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "old.key")
	id, pin := generate(t, old)
	nextID, nextPin := generate(t, filepath.Join(dir, "new.key"))
	manifest := filepath.Join(dir, "release.json")
	linux := filepath.Join(dir, "vch-agent-linux-amd64")
	windows := filepath.Join(dir, "vch-agent-windows-arm64.exe")
	for _, name := range []string{linux, windows} {
		if err := os.WriteFile(name, []byte("release"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	published := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
	expiry := published.Add(24 * time.Hour).Format(time.RFC3339)
	args := []string{"sign", "-private-key", old, "-key-id", id, "-version", "1.2.3", "-channel", "beta",
		"-published-at", published.Format(time.RFC3339), "-expires-at", expiry, "-sequence", "12", "-out", manifest,
		"-rotate", nextPin, "-revoke", id, windows, linux}
	if err := run(args, io.Discard); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(manifest)
	if err != nil {
		t.Fatal(err)
	}
	var m update.Manifest
	if json.Unmarshal(raw, &m) != nil || m.PublishedAt == nil || !m.PublishedAt.Equal(published) || len(m.Rotations) != 1 ||
		m.Rotations[0].KeyID != nextID || len(m.RevokedKeyIDs) != 1 || m.RevokedKeyIDs[0] != id || len(m.Artifacts) != 2 {
		t.Fatal("lost release metadata")
	}
	valid := []string{"verify", "-manifest", manifest, "-channel", "beta", "-public-key", pin}
	check := func(args []string, ok bool) {
		t.Helper()
		err := run(args, io.Discard)
		if (err == nil) != ok {
			t.Fatalf("expected success=%v, got %v", ok, err)
		}
	}
	check(append(valid, "-sequence", "11", "-dir", dir), true)
	check(append(valid, "-sequence", "12"), false)
	check(append(valid, "-sequence", "13"), false)
	check([]string{"verify", "-manifest", manifest, "-public-key", nextPin, "-channel", "beta"}, false)
	check([]string{"verify", "-manifest", manifest, "-public-key", pin}, false)
	if err := os.WriteFile(linux, []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	check(valid, true)
	check(append(valid, "-dir", dir), false)
	if err := os.WriteFile(manifest, append(raw, '\n'), 0600); err != nil {
		t.Fatal(err)
	}
	check(valid, false)
}

func TestSignRejectsInvalidInputsWithoutPublishing(t *testing.T) {
	dir := t.TempDir()
	key := filepath.Join(dir, "key")
	id, _ := generate(t, key)
	binary := filepath.Join(dir, "vch-agent-linux-arm64")
	if err := os.WriteFile(binary, []byte("image"), 0600); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "manifest.json")
	expiry := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	args := []string{"sign", "-key-id", id, "-private-key", key, "-out", path, "-version", "1.0.0", "-sequence", "3", "-expires-at", expiry}
	for _, extra := range [][]string{
		{binary, binary}, {"-revoke", id, binary}, {"-expires-at", "2000-01-01T00:00:00Z", binary},
		{"-sequence", "0", binary}, {"-rotate", "bad=abc", binary}, {key},
	} {
		if err := run(append(args, extra...), io.Discard); err == nil {
			t.Fatalf("accepted %v", extra)
		}
		for _, file := range []string{path, path + ".sig"} {
			if _, err := os.Stat(file); !os.IsNotExist(err) {
				t.Fatal("published invalid manifest")
			}
		}
	}
}
