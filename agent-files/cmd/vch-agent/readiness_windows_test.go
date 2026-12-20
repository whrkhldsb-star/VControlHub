package main

import (
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/state"
)

func TestActivationWaitsForAReportThatIsStillBeingPublished(t *testing.T) {
	service, want, _ := activatedAgent(t, config.Config{StateDir: filepath.Join(t.TempDir(), "state"), Update: updatePolicy()})
	if err := state.WriteJSON(service.ready(), want); err != nil {
		t.Fatal(err)
	}
	name, err := windows.UTF16PtrFromString(service.ready())
	if err != nil {
		t.Fatal(err)
	}
	// The publishing rename shares nothing until its write-through returns.
	handle, err := windows.CreateFile(name, windows.GENERIC_READ, 0, nil, windows.OPEN_EXISTING, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	ok, err := service.confirmed(want)
	windows.CloseHandle(handle)
	if ok || err != nil {
		t.Fatal("a report that could not be opened yet ended the activation", ok, err)
	}
	if ok, err := service.confirmed(want); !ok || err != nil {
		t.Fatal("the published report did not confirm the activation", err)
	}
}
