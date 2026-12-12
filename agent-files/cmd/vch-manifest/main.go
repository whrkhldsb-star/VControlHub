// Command vch-manifest signs exact release bytes on an offline workstation.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/update"
)

func main() {
	if err := run(os.Args[1:], os.Stdout); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return
		}
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(args []string, out io.Writer) error {
	if len(args) > 0 {
		switch args[0] {
		case "keygen":
			return keygen(args[1:], out)
		case "sign":
			return sign(args[1:])
		case "verify":
			return verify(args[1:], out)
		}
	}
	return errors.New("usage: vch-manifest keygen|sign|verify [flags]")
}

func keygen(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("keygen", flag.ContinueOnError)
	name := flags.String("private-key", "", "new private seed file")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if *name == "" || flags.NArg() != 0 {
		return errors.New("keygen requires -private-key FILE")
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	file, err := state.CreatePrivate(*name)
	if err != nil {
		return err
	}
	_, err = file.Write(priv.Seed())
	if err = errors.Join(err, file.Sync(), file.Close()); err != nil {
		os.Remove(*name)
		return err
	}
	id := sha256.Sum256(pub)
	_, err = fmt.Fprintf(out, "%x=%s\n", id[:8], base64.StdEncoding.EncodeToString(pub))
	return err
}

func loadPrivate(path string) (ed25519.PrivateKey, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	if !state.Private(file) {
		return nil, errors.New("restrict private key permissions to the signing account")
	}
	seed, err := io.ReadAll(io.LimitReader(file, ed25519.SeedSize+1))
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("invalid Ed25519 seed")
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

func publicKeys(flags *flag.FlagSet, name string) map[string]ed25519.PublicKey {
	keys := make(map[string]ed25519.PublicKey)
	flags.Func(name, "repeatable keyId=base64 Ed25519 public key", func(value string) error {
		id, encoded, ok := strings.Cut(value, "=")
		key, err := base64.StdEncoding.DecodeString(encoded)
		if !ok || id == "" || err != nil || len(key) != ed25519.PublicKeySize || keys[id] != nil {
			return errors.New("invalid or duplicate public key")
		}
		keys[id] = key
		return nil
	})
	return keys
}

var releaseName = regexp.MustCompile(`^vch-agent-(linux|windows)-(amd64|arm64)(\.exe)?$`)

func artifact(path string) (update.Artifact, error) {
	name := filepath.Base(path)
	parts := releaseName.FindStringSubmatch(name)
	if parts == nil || (parts[1] == "windows") != (parts[3] == ".exe") {
		return update.Artifact{}, fmt.Errorf("invalid release filename %q", name)
	}
	file, err := os.Open(path)
	if err != nil {
		return update.Artifact{}, err
	}
	defer file.Close()
	hash := sha256.New()
	size, err := io.Copy(hash, file)
	if err != nil {
		return update.Artifact{}, err
	}
	return update.Artifact{OS: parts[1], Arch: parts[2], Name: name, Size: size, SHA256: hex.EncodeToString(hash.Sum(nil))}, nil
}

func sign(args []string) error {
	flags := flag.NewFlagSet("sign", flag.ContinueOnError)
	m := update.Manifest{Format: 1, Product: update.Product}
	flags.StringVar(&m.Version, "version", "", "release version")
	flags.StringVar(&m.Channel, "channel", "stable", "release channel")
	flags.StringVar(&m.KeyID, "key-id", "", "trusted signing key ID")
	flags.Uint64Var(&m.Sequence, "sequence", 0, "increasing release sequence")
	published := flags.String("published-at", time.Now().UTC().Format(time.RFC3339), "RFC 3339 publication time")
	expires := flags.String("expires-at", "", "RFC 3339 expiry")
	flags.Func("revoke", "retire a trusted key ID (repeatable)", func(id string) error {
		m.RevokedKeyIDs = append(m.RevokedKeyIDs, id)
		return nil
	})
	pins := publicKeys(flags, "public-key")
	rotations := publicKeys(flags, "rotate")
	key := flags.String("private-key", "", "private seed file")
	path := flags.String("out", "manifest.json", "manifest path (detached signature adds .sig)")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if m.KeyID == "" || m.Version == "" || m.Sequence == 0 || *key == "" || *expires == "" || flags.NArg() == 0 {
		return errors.New("sign requires -key-id, -private-key, -version, -sequence, -expires-at and release binaries")
	}
	date, err := time.Parse(time.RFC3339, *published)
	if err != nil {
		return err
	}
	m.PublishedAt = &date
	m.ExpiresAt, err = time.Parse(time.RFC3339, *expires)
	if err != nil {
		return err
	}
	priv, err := loadPrivate(*key)
	if err != nil {
		return err
	}
	pub := priv.Public().(ed25519.PublicKey)
	if prior, ok := pins[m.KeyID]; ok && !pub.Equal(prior) {
		return errors.New("key ID does not match the pin")
	}
	pins[m.KeyID] = pub
	for id, pub := range rotations {
		m.Rotations = append(m.Rotations, update.Rotation{KeyID: id, PublicKey: pub})
	}
	slices.SortFunc(m.Rotations, func(a, b update.Rotation) int { return strings.Compare(a.KeyID, b.KeyID) })
	slices.Sort(m.RevokedKeyIDs)
	paths := flags.Args()
	slices.Sort(paths)
	for _, name := range paths {
		a, err := artifact(name)
		if err != nil {
			return err
		}
		m.Artifacts = append(m.Artifacts, a)
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	sig := ed25519.Sign(priv, raw)
	if _, err := update.Verify(raw, sig, m.Channel, pins, 0); err != nil {
		return err
	}
	// Refuse to overwrite inputs or mix a new signature with an existing release.
	if err := writeNew(*path+".sig", sig); err != nil {
		return err
	}
	if err := writeNew(*path, raw); err != nil {
		os.Remove(*path + ".sig")
		return err
	}
	return nil
}

func writeNew(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		os.Remove(path)
	}
	return err
}

func verify(args []string, out io.Writer) error {
	flags := flag.NewFlagSet("verify", flag.ContinueOnError)
	path := flags.String("manifest", "manifest.json", "manifest path")
	channel := flags.String("channel", "stable", "expected release channel")
	sequence := flags.Uint64("sequence", 0, "last installed sequence")
	dir := flags.String("dir", "", "also verify all release binaries in this directory")
	pins := publicKeys(flags, "public-key")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if len(pins) == 0 || flags.NArg() != 0 {
		return errors.New("verify requires -public-key ID=BASE64")
	}
	raw, err := os.ReadFile(*path)
	if err != nil {
		return err
	}
	signature, err := os.ReadFile(*path + ".sig")
	if err != nil {
		return err
	}
	m, err := update.Verify(raw, signature, *channel, pins, *sequence)
	if err != nil {
		return err
	}
	if *dir != "" {
		for _, want := range m.Artifacts {
			got, err := artifact(filepath.Join(*dir, want.Name))
			if err != nil {
				return err
			}
			if got != want {
				return fmt.Errorf("artifact mismatch: %s", want.Name)
			}
		}
	}
	_, err = fmt.Fprintf(out, "verified %s %s sequence %d (%d artifacts)\n", m.Channel, m.Version, m.Sequence, len(m.Artifacts))
	return err
}
