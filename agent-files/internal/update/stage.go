package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"vcontrolhub/agent-files/internal/transport"
)

type image struct {
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// Stage on the destination volume. The file becomes executable only after
// its exact byte count and digest have been verified.
func stage(dir string, source io.Reader, want *image) (string, image, error) {
	temp, err := os.CreateTemp(dir, ".vch-stage-*")
	if err != nil {
		return "", image{}, err
	}
	name := temp.Name()
	keep := false
	defer func() {
		if !keep {
			os.Remove(name)
		}
	}()
	if want != nil {
		source = io.LimitReader(source, want.Size+1)
	}
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(temp, hash), source)
	actual := image{size, hex.EncodeToString(hash.Sum(nil))}
	if err == nil && (size == 0 || want != nil && actual != *want) {
		err = errors.New("release size or SHA-256 mismatch")
	}
	if err == nil {
		err = temp.Chmod(0700)
	}
	if err = errors.Join(err, temp.Sync(), temp.Close()); err != nil {
		return "", image{}, err
	}
	keep = true
	return name, actual, nil
}

func copyImage(path string, want *image) (string, image, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", image{}, err
	}
	defer f.Close()
	return stage(filepath.Dir(path), f, want)
}

func (i Installer) fetch(ctx context.Context, base string, a Artifact) (string, error) {
	u, err := url.Parse(base)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("release URL must use HTTPS without credentials")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.JoinPath(a.Name).String(), nil)
	if err != nil {
		return "", err
	}
	client := transport.Client(5 * time.Minute)
	client.Transport = i.transport
	res, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.ContentLength >= 0 && res.ContentLength != a.Size {
		return "", errors.New("invalid release response")
	}
	name, _, err := stage(filepath.Dir(i.Binary), res.Body, &image{a.Size, a.SHA256})
	return name, err
}
