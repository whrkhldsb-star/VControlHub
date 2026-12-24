package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestTheLogSaysWhyTheAgentStopped(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "agent.json.state")
	failure := errors.New("the hub knows no vca_server_secret")
	if err := logged(dir, func() error { return failure }); !errors.Is(err, failure) {
		t.Fatal(err)
	}
	log, err := os.ReadFile(filepath.Join(dir, "agent.log"))
	if err != nil || !strings.Contains(string(log), " started\n") || !strings.Contains(string(log), "stopped: the hub knows no [redacted]\n") {
		t.Fatalf("%v %s", err, log)
	}
}
