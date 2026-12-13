package update

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/transport"
)

type Policy struct {
	Enabled              bool                         `json:"enabled"`
	ManifestURL          string                       `json:"manifestUrl"`
	Channel              string                       `json:"channel"`
	PublicKeys           map[string]ed25519.PublicKey `json:"publicKeys"`
	CheckIntervalSeconds int                          `json:"checkIntervalSeconds"`
	DrainTimeoutSeconds  int                          `json:"drainTimeoutSeconds,omitempty"`
	RetryCooldownSeconds int                          `json:"retryCooldownSeconds,omitempty"`
	ServiceManager       string                       `json:"serviceManager"`
	ServiceName          string                       `json:"serviceName"`
}

// A release whose activation failed is offered again only after this pause,
// so a hub outage during a rollout cannot strand a host on the old version.
// The floor keeps a release that always fails from cycling the service
// every check interval.
const (
	defaultRetryCooldown = 24 * time.Hour
	minRetryCooldown     = 6 * time.Hour
	maxRetryCooldown     = 30 * 24 * time.Hour
)

func (p *Policy) Validate() error {
	if _, err := manifestURL(p.ManifestURL); err != nil {
		return err
	}
	if !identifier.MatchString(p.Channel) || !identifier.MatchString(p.ServiceName) || len(p.PublicKeys) == 0 {
		return errors.New("configure an update channel, service name and pinned public keys")
	}
	for id, key := range p.PublicKeys {
		if !identifier.MatchString(id) || len(key) != ed25519.PublicKeySize {
			return errors.New("invalid update public key")
		}
	}
	if p.CheckIntervalSeconds == 0 {
		p.CheckIntervalSeconds = 3600
	}
	if p.CheckIntervalSeconds < 1 || int64(p.CheckIntervalSeconds) > int64((1<<63-1)/time.Second) {
		return errors.New("invalid update interval")
	}
	if p.DrainTimeoutSeconds == 0 {
		p.DrainTimeoutSeconds = 60
	}
	if p.DrainTimeoutSeconds < 1 || p.DrainTimeoutSeconds > 3600 {
		return errors.New("invalid update drain timeout")
	}
	if p.RetryCooldownSeconds == 0 {
		p.RetryCooldownSeconds = int(defaultRetryCooldown / time.Second)
	}
	if p.RetryCooldownSeconds < int(minRetryCooldown/time.Second) || p.RetryCooldownSeconds > int(maxRetryCooldown/time.Second) {
		return errors.New("invalid update retry cooldown")
	}
	if runtime.GOOS == "linux" && p.ServiceManager == "systemd" ||
		runtime.GOOS == "windows" && (p.ServiceManager == "windows-service" || p.ServiceManager == "windows-task") {
		return nil
	}
	return errors.New("invalid update service manager for this platform")
}

func manifestURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		u.RawQuery != "" || u.ForceQuery || strings.Contains(raw, "#") || u.Path == "" || strings.HasSuffix(u.Path, "/") {
		return nil, errors.New("configure an HTTPS manifest URL without credentials, query or fragment")
	}
	return u, nil
}

func (i Installer) read(ctx context.Context, address string, limit int64) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, err
	}
	client := transport.Client(30 * time.Second)
	client.Transport = i.transport
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.ContentLength > limit {
		return nil, errManifest
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || int64(len(raw)) > limit {
		return nil, errManifest
	}
	return raw, nil
}

type offer struct {
	Manifest  []byte
	Signature []byte
	Binary    string
	Version   string
}

func (i Installer) offerPath() string { return filepath.Join(i.Dir, "offer.json") }

// The service manager starts the helper asynchronously. Keep intake paused
// until Apply has consumed the offer and released its lock, or withdraw an
// unclaimed offer under that same lock if the launch failed or timed out.
func (i Installer) HandoffFinished(withdraw bool) (bool, error) {
	if !withdraw {
		for _, path := range []string{i.offerPath(), i.marker()} {
			if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
				return false, err
			}
		}
	}
	lock, err := i.lock()
	if errors.Is(err, state.ErrLocked) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer lock.Close()
	if withdraw {
		return true, state.Remove(i.offerPath())
	}
	return true, nil
}

// Check queues only a verified offer. The helper repeats verification under
// the same lock before downloading a binary or stopping the service.
func (i Installer) Check(ctx context.Context, address string) (bool, error) {
	lock, err := i.lock()
	if err != nil {
		return false, err
	}
	defer lock.Close()
	if _, err := os.Stat(i.marker()); !errors.Is(err, os.ErrNotExist) {
		return err == nil, err
	}
	u, err := manifestURL(address)
	if err != nil {
		return false, err
	}
	current, err := i.current()
	if err != nil {
		return false, err
	}
	raw, err := i.read(ctx, u.String(), 1<<20)
	if err != nil {
		return false, err
	}
	sig, err := i.read(ctx, u.String()+".sig", ed25519.SignatureSize)
	if err != nil {
		return false, err
	}
	_, next, err := i.verifyCandidate(raw, sig, current)
	if errors.Is(err, errRollback) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	// A fresh install can already run this release but still need its key
	// transition to trust the next manifest.
	if current.Sequence == 0 && semanticVersion(next.Version) == semanticVersion(i.RunningVersion) &&
		len(next.Keys) == len(current.Keys) && len(next.RevokedKeys) == 0 {
		return false, nil
	}
	data := offer{Manifest: raw, Signature: sig, Binary: i.Binary, Version: i.RunningVersion}
	if err := state.WriteJSON(i.offerPath(), data); err != nil {
		return false, err
	}
	return true, nil
}

// Apply runs outside the service's process tree. Recover an interrupted swap
// before considering network access, even if the release host is offline.
func (i Installer) Apply(ctx context.Context, address string) error {
	lock, err := i.lock()
	if err != nil {
		return err
	}
	defer lock.Close()
	if _, err := os.Stat(i.marker()); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return err
		}
		return i.recover(ctx)
	}
	data, err := os.ReadFile(i.offerPath())
	if err != nil {
		return err
	}
	var queued offer
	if json.Unmarshal(data, &queued) != nil || queued.Binary != i.Binary {
		return errManifest
	}
	u, err := manifestURL(address)
	if err != nil {
		return err
	}
	if err := state.Remove(i.offerPath()); err != nil {
		return err
	}
	i.RunningVersion = queued.Version
	return i.install(ctx, queued.Manifest, queued.Signature, u.JoinPath("..").String())
}
