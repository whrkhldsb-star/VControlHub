package main

import (
	"path/filepath"
	"sync"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/state"
)

func TestActivationSurvivesPollingWhileTheReportIsPublished(t *testing.T) {
	service, want, _ := activatedAgent(t, config.Config{StateDir: filepath.Join(t.TempDir(), "state"), Update: updatePolicy()})
	stop := make(chan struct{})
	var publisher sync.WaitGroup
	publisher.Go(func() {
		for {
			select {
			case <-stop:
				return
			default:
				// A reader holding the file open refuses the rename; the agent publishes again on its next poll.
				state.WriteJSON(service.ready(), want)
			}
		}
	})
	// Windows refuses an open that meets the publishing rename. That read says nothing about the candidate.
	var pollErr error
	for deadline := time.Now().Add(time.Second); pollErr == nil && time.Now().Before(deadline); {
		_, pollErr = service.confirmed(want)
	}
	close(stop)
	publisher.Wait()
	if pollErr != nil {
		t.Fatal("a read that met the publishing rename ended the activation", pollErr)
	}
	if err := state.WriteJSON(service.ready(), want); err != nil {
		t.Fatal(err)
	}
	if ok, err := service.confirmed(want); !ok || err != nil {
		t.Fatal("the published report did not confirm the activation", err)
	}
}
