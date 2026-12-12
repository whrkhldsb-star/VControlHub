package update

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"

	"vcontrolhub/agent-files/internal/state"
)

// RefreshHelper publishes the running, trusted executable alongside itself.
// A mapped helper may prevent the rename, but is never opened for writing.
func RefreshHelper(binary string) error {
	target := filepath.Join(filepath.Dir(binary), "vch-agent-update.exe")
	staged, current, err := copyImage(binary, nil)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	info, err := os.Lstat(target)
	if err == nil {
		if !info.Mode().IsRegular() {
			return errors.New("invalid Windows update helper")
		}
		if info.Size() == current.Size {
			f, err := os.Open(target)
			if err != nil {
				return err
			}
			hash := sha256.New()
			_, err = io.Copy(hash, f)
			if err = errors.Join(err, f.Close()); err != nil {
				return err
			}
			if hex.EncodeToString(hash.Sum(nil)) == current.SHA256 {
				return nil
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return state.Replace(staged, target)
}
