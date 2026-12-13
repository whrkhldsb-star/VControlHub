package update

import (
	"os"
	"testing"

	"golang.org/x/sys/windows"
)

func TestRecoveryCopyNeverRewritesARunningHelper(t *testing.T) {
	i, _, _ := installation(t)
	recovery := RecoveryPath(i.Binary)
	if err := i.RefreshRecovery(); err != nil {
		t.Fatal(err)
	}
	original, err := os.Stat(recovery)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(i.Binary, []byte("new"), 0700); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(recovery)
	if err != nil {
		t.Fatal(err)
	}
	// A mapped executable is shared without FILE_SHARE_DELETE.
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	err = i.RefreshRecovery()
	windows.CloseHandle(handle)
	if current, statErr := os.Stat(recovery); err == nil || statErr != nil || !os.SameFile(original, current) || readText(t, recovery) != "healthy" {
		t.Fatal("replaced or modified an active helper", err, statErr)
	}
	if err := i.RefreshRecovery(); err != nil {
		t.Fatal(err)
	}
	if current, err := os.Stat(recovery); err != nil || os.SameFile(original, current) || readText(t, recovery) != "new" {
		t.Fatal("modified the helper in place", err)
	}
}
