package update

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestRefreshWindowsHelperPublishesOnlyCompleteImages(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "vch-agent.exe")
	helper := filepath.Join(dir, "vch-agent-update.exe")
	write := func(image string) {
		t.Helper()
		if err := os.WriteFile(binary, []byte(image), 0700); err != nil {
			t.Fatal(err)
		}
	}
	check := func(want string) os.FileInfo {
		t.Helper()
		got, err := os.ReadFile(helper)
		if err != nil || string(got) != want {
			t.Fatalf("helper = %q, want %q, error %v", got, want, err)
		}
		if names, err := filepath.Glob(filepath.Join(dir, ".vch-stage-*")); err != nil || len(names) > 0 {
			t.Fatal("staging remnants", names, err)
		}
		info, err := os.Stat(helper)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	write("old")
	if err := RefreshHelper(binary); err != nil {
		t.Fatal(err)
	}
	original := check("old")
	if err := RefreshHelper(binary); err != nil || !os.SameFile(original, check("old")) {
		t.Fatal("rewrote current helper", err)
	}
	write("new")
	name, err := windows.UTF16PtrFromString(helper)
	if err != nil {
		t.Fatal(err)
	}
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	err = RefreshHelper(binary)
	windows.CloseHandle(handle)
	if err == nil || !os.SameFile(original, check("old")) {
		t.Fatal("replaced an active helper")
	}
	if err := RefreshHelper(binary); err != nil {
		t.Fatal(err)
	}
	if os.SameFile(original, check("new")) {
		t.Fatal("modified helper in place")
	}
}
