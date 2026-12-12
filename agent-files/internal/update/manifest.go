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
	"maps"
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
	Format        int        `json:"format"`
	Product       string     `json:"product"`
	Channel       string     `json:"channel"`
	KeyID         string     `json:"keyId"`
	Version       string     `json:"version"`
	Sequence      uint64     `json:"sequence"`
	ExpiresAt     time.Time  `json:"expiresAt"`
	Rotations     []Rotation `json:"rotations,omitempty"`
	RevokedKeyIDs []string   `json:"revokedKeyIds,omitempty"`
	Artifacts     []Artifact `json:"artifacts"`
}

type trust struct {
	Sequence    uint64                       `json:"sequence"`
	Keys        map[string]ed25519.PublicKey `json:"keys"`
	RevokedKeys map[string]ed25519.PublicKey `json:"revokedKeys,omitempty"`
}

var (
	identifier   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	errManifest  = errors.New("invalid release manifest")
	errSignature = errors.New("untrusted release signature")
	errRollback  = errors.New("release sequence already installed")
)

// Retire both the ID and its key material, including aliases in installer pins.
func (t trust) revoked(id string, key ed25519.PublicKey) bool {
	if _, ok := t.RevokedKeys[id]; ok {
		return true
	}
	for _, retired := range t.RevokedKeys {
		if bytes.Equal(key, retired) {
			return true
		}
	}
	return false
}

// Only the previously trusted signer can authorize changes. They take effect
// with the sequence after activation, including when the signer retires itself.
func (prior trust) rotate(m Manifest) (trust, error) {
	next := trust{Sequence: m.Sequence, Keys: make(map[string]ed25519.PublicKey), RevokedKeys: make(map[string]ed25519.PublicKey)}
	maps.Copy(next.RevokedKeys, prior.RevokedKeys)
	for _, id := range m.RevokedKeyIDs {
		if _, retired := next.RevokedKeys[id]; retired {
			continue
		}
		key := prior.Keys[id]
		if !identifier.MatchString(id) || len(key) != ed25519.PublicKeySize {
			return prior, errManifest
		}
		next.RevokedKeys[id] = key
	}
	for id, key := range prior.Keys {
		if !next.revoked(id, key) {
			next.Keys[id] = key
		}
	}
	for _, rotation := range m.Rotations {
		id, key := rotation.KeyID, rotation.PublicKey
		if !identifier.MatchString(id) || len(key) != ed25519.PublicKeySize {
			return prior, errManifest
		}
		if k, exists := next.Keys[id]; next.revoked(id, key) || (exists && !bytes.Equal(k, key)) {
			return prior, errSignature
		}
		next.Keys[id] = key
	}
	if len(next.Keys) == 0 {
		return prior, errManifest
	}
	return next, nil
}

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
	if !identifier.MatchString(m.KeyID) || len(key) != ed25519.PublicKeySize || prior.revoked(m.KeyID, key) || !ed25519.Verify(key, raw, signature) {
		return Artifact{}, prior, errSignature
	}
	if m.Format != 1 || m.Product != Product || m.Channel != channel || !m.ExpiresAt.After(now) || m.Version == "" || len(m.Version) > 64 {
		return Artifact{}, prior, errManifest
	}
	if m.Sequence <= prior.Sequence {
		return Artifact{}, prior, errRollback
	}
	next, err := prior.rotate(m)
	if err != nil {
		return Artifact{}, prior, err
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
