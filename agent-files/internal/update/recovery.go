package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"vcontrolhub/agent-files/internal/state"
)

// RecoveryPath names the independent copy of the agent that the service
// manager runs to apply or roll back an update. Swapping the service
// executable never touches it, so an interrupted swap is always undone by an
// executable that was healthy before the swap began.
func RecoveryPath(binary string) string {
	name := "vch-agent-recovery"
	if runtime.GOOS == "windows" {
		name = "vch-agent-update.exe"
	}
	return filepath.Join(filepath.Dir(binary), name)
}

// RefreshRecovery publishes the confirmed service executable as the recovery
// copy. While a swap is unconfirmed the running executable may be the
// candidate, so the copy from before the swap stays in place. The copy is
// replaced by rename and never opened for writing, so a running helper keeps
// its image.
func (i Installer) RefreshRecovery() error {
	lock, err := i.lock()
	if err != nil {
		return err
	}
	defer lock.Close()
	if _, err := os.Stat(i.marker()); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	staged, current, err := copyImage(i.Binary, nil)
	if err != nil {
		return err
	}
	defer os.Remove(staged)
	target := RecoveryPath(i.Binary)
	if same, err := holds(target, current); same || err != nil {
		return err
	}
	return state.Replace(staged, target)
}

func holds(path string, want image) (bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() {
		return false, errors.New("invalid agent recovery copy")
	}
	if info.Size() != want.Size {
		return false, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	hash := sha256.New()
	_, err = io.Copy(hash, f)
	if err = errors.Join(err, f.Close()); err != nil {
		return false, err
	}
	return hex.EncodeToString(hash.Sum(nil)) == want.SHA256, nil
}

// RecoverInterrupted finishes a handover whose updater exited after it had
// stopped the service, for example because it was killed or the host lost
// power. It restores the verified previous executable unless the new release
// was already committed, and never downloads anything. A held update lock
// belongs to a live updater, which recovers the swap itself: wait up to
// patience for it to finish, then return state.ErrLocked.
func (i Installer) RecoverInterrupted(ctx context.Context, patience time.Duration) error {
	deadline := time.Now().Add(patience)
	for {
		err := i.Recover(ctx)
		if !errors.Is(err, state.ErrLocked) || !time.Now().Before(deadline) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
}
