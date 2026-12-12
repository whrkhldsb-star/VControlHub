// Package update verifies offline releases. It does not accept script offers
// or credentials from the management protocol.
package update

import (
	"bytes"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"
)

const Product = "vch-agent"

type Artifact struct {
	OS     string `json:"os"`
	Arch   string `json:"arch"`
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

type Rotation struct {
	KeyID     string            `json:"keyId"`
	PublicKey ed25519.PublicKey `json:"publicKey"`
}

type Manifest struct {
	Format    int        `json:"format"`
	Product   string     `json:"product"`
	Channel   string     `json:"channel"`
	KeyID     string     `json:"keyId"`
	Version   string     `json:"version"`
	Sequence  uint64     `json:"sequence"`
	ExpiresAt time.Time  `json:"expiresAt"`
	Rotations []Rotation `json:"rotations,omitempty"`
	Artifacts []Artifact `json:"artifacts"`
}

type trust struct {
	Sequence uint64                       `json:"sequence"`
	Keys     map[string]ed25519.PublicKey `json:"keys"`
}

var (
	identifier   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	errManifest  = errors.New("invalid release manifest")
	errSignature = errors.New("untrusted release signature")
	errRollback  = errors.New("release sequence already installed")
)

// A rotation is covered by the detached signature over the entire document.
// Only a previously trusted signer can authorize a new key, and a key ID
// cannot silently change meaning. New keys take effect after activation.
func verify(raw, signature []byte, channel string, prior trust, now time.Time) (Artifact, trust, error) {
	var m Manifest
	if len(raw) > 1<<20 || !utf8.Valid(raw) {
		return Artifact{}, prior, errManifest
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(&m) != nil || d.Decode(new(any)) != io.EOF {
		return Artifact{}, prior, errManifest
	}
	key := prior.Keys[m.KeyID]
	if !identifier.MatchString(m.KeyID) || len(key) != ed25519.PublicKeySize || !ed25519.Verify(key, raw, signature) {
		return Artifact{}, prior, errSignature
	}
	if m.Format != 1 || m.Product != Product || m.Channel != channel || !m.ExpiresAt.After(now) || m.Version == "" || len(m.Version) > 64 {
		return Artifact{}, prior, errManifest
	}
	if m.Sequence <= prior.Sequence {
		return Artifact{}, prior, errRollback
	}
	next := trust{Sequence: m.Sequence, Keys: make(map[string]ed25519.PublicKey)}
	for id, k := range prior.Keys {
		next.Keys[id] = k
	}
	for _, rotation := range m.Rotations {
		if !identifier.MatchString(rotation.KeyID) || len(rotation.PublicKey) != ed25519.PublicKeySize {
			return Artifact{}, prior, errManifest
		}
		if k, exists := next.Keys[rotation.KeyID]; exists && !bytes.Equal(k, rotation.PublicKey) {
			return Artifact{}, prior, errSignature
		}
		next.Keys[rotation.KeyID] = rotation.PublicKey
	}
	platforms := make(map[string]bool)
	names := make(map[string]bool)
	var selected Artifact
	for _, a := range m.Artifacts {
		target := a.OS + "/" + a.Arch
		hash, err := hex.DecodeString(a.SHA256)
		if err != nil || len(hash) != 32 || strings.ToLower(a.SHA256) != a.SHA256 || a.Size <= 0 || a.Size > 1<<30 ||
			!identifier.MatchString(a.Name) || !identifier.MatchString(a.OS) || !identifier.MatchString(a.Arch) || platforms[target] || names[a.Name] {
			return Artifact{}, prior, errManifest
		}
		platforms[target], names[a.Name] = true, true
		if a.OS == runtime.GOOS && a.Arch == runtime.GOARCH {
			selected = a
		}
	}
	if selected.Name == "" {
		return Artifact{}, prior, errors.New("release has no artifact for this platform")
	}
	return selected, next, nil
}
