package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/files"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/supervise"
	"vcontrolhub/agent-files/internal/update"
)

func TestUpdateHealthFollowsAuthenticatedFilePollAndDrains(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	stateDir := filepath.Join(t.TempDir(), "state")
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		StateDir: stateDir, Files: []config.File{{Token: "vcf_test", Root: t.TempDir()}},
		Update: &update.Policy{Enabled: true, ServiceManager: "windows-task", ServiceName: "test", Channel: "stable",
			PublicKeys: map[string]ed25519.PublicKey{"root": make([]byte, ed25519.PublicKeySize)}, CheckIntervalSeconds: 3600},
	}
	service := managedAgent(cfg, binary)
	if err := state.EnsurePrivate(stateDir); err != nil {
		t.Fatal(err)
	}
	if err := state.EnsurePrivate(service.dir); err != nil {
		t.Fatal(err)
	}
	// The handover owns the update lock throughout activation.
	lock, err := state.Lock(service.dir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	want := readiness{Binary: binary, Generation: "activation-1"}
	if err := state.WriteJSON(service.activation(), want); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer vcf_test" {
			t.Error("missing channel credential")
		}
		if _, err := os.Stat(service.ready()); !os.IsNotExist(err) {
			t.Error("health acknowledged before server response")
		}
		io.WriteString(w, `{"job":null}`)
	}))
	defer server.Close()
	cfg.Hub = server.URL
	done := make(chan error, 1)
	go func() { done <- runChannels(ctx, cfg) }()
	if err := waitFor(ctx, func() (bool, error) { return service.confirmed(want) }); err != nil {
		t.Fatal("a files-only agent did not confirm its activation", err)
	}
	if err := state.WriteJSON(service.drainRequest(), true); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil || ctx.Err() != nil {
		t.Fatal("failed graceful task drain", err, ctx.Err())
	}
	instance, err := state.Lock(stateDir)
	if err != nil {
		t.Fatal("executor still held", err)
	}
	instance.Close()
}

func TestAtomicSwapCanRestorePreviousExecutable(t *testing.T) {
	dir := t.TempDir()
	binary := filepath.Join(dir, "agent")
	for _, entry := range []struct{ name, content string }{{binary, "old"}, {binary + ".prev", "old"}, {binary + ".stage", "new"}} {
		if err := os.WriteFile(entry.name, []byte(entry.content), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, step := range []struct{ suffix, want string }{{".stage", "new"}, {".prev", "old"}} {
		if err := replaceBinary(binary+step.suffix, binary); err != nil {
			t.Fatal(err)
		}
		if contents, err := os.ReadFile(binary); err != nil || string(contents) != step.want {
			t.Fatal("unexpected installed bytes", err)
		}
	}
}

func TestReadinessRetriesFailedPublicationForTheOriginalActivation(t *testing.T) {
	cfg := config.Config{StateDir: filepath.Join(t.TempDir(), "state"), Update: updatePolicy()}
	service, want, _ := activatedAgent(t, cfg)
	ctx, cancel := context.WithCancel(t.Context())
	var observers sync.WaitGroup
	defer observers.Wait()
	defer cancel()
	onPoll, _, err := service.observe(ctx, cancel, &observers, &supervise.Activity{})
	if err != nil {
		t.Fatal(err)
	}
	// Block the first atomic rename, then let another share report success.
	if err := os.Mkdir(service.ready(), 0700); err != nil {
		t.Fatal(err)
	}
	onPoll()
	if err := os.Remove(service.ready()); err != nil {
		t.Fatal(err)
	}
	next := readiness{Binary: want.Binary, Generation: "later"}
	if err := state.WriteJSON(service.activation(), next); err != nil {
		t.Fatal(err)
	}
	onPoll()
	if ok, err := service.confirmed(want); !ok || err != nil {
		t.Fatal("failed to retry readiness for the starting generation", err)
	}
	if err := state.WriteJSON(service.ready(), next); err != nil {
		t.Fatal(err)
	}
	onPoll()
	if ok, err := service.confirmed(next); !ok || err != nil {
		t.Fatal("overwrote a later report after publishing readiness", err)
	}
}

func TestHelperDefersForBusyShareAndResumesAfterLaunchFailure(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	base := t.TempDir()
	s := managedAgent(config.Config{StateDir: base, Update: &update.Policy{
		Channel: "stable", DrainTimeoutSeconds: 1, PublicKeys: map[string]ed25519.PublicKey{"root": make([]byte, ed25519.PublicKeySize)},
	}}, filepath.Join(base, "agent"))
	if err := state.EnsurePrivate(s.dir); err != nil {
		t.Fatal(err)
	}
	queue := filepath.Join(s.dir, "offer.json")
	if err := state.WriteJSON(queue, "queued"); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	started, release, ack := make(chan struct{}), make(chan struct{}), make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct{ Receipt *struct{ ID string } }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
		}
		if body.Receipt != nil && body.Receipt.ID == "write" {
			ack <- struct{}{}
			io.WriteString(w, `{"job":null}`)
			return
		}
		io.WriteString(w, `{"job":{"id":"write","remainingMs":10000,"operation":{"op":"mkdir","path":"result"}}}`)
	}))
	defer server.Close()
	activity := &supervise.Activity{}
	pairing := files.Pairing{Hub: server.URL, Token: "vcf_test", Writable: true, Activity: activity, OnPoll: sync.OnceFunc(func() {
		close(started)
		select {
		case <-release:
		case <-ctx.Done():
		}
	})}
	done := make(chan error, 1)
	go func() { done <- pairing.Run(ctx, root) }()
	select {
	case <-started:
	case err := <-done:
		t.Fatal(err)
	case <-ctx.Done():
		t.Fatal("file job did not start")
	}
	err = s.launchAfterDrain(ctx, activity, func(context.Context) error {
		t.Error("started helper during write")
		return nil
	}, s.launchRecovery)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("update was not deferred", err)
	}
	if _, err := os.Stat(queue); !os.IsNotExist(err) {
		t.Fatal("left the deferred offer executable", err)
	}
	// Only the first attempt should time out. Give the real write and its
	// durable receipt the rest of the test deadline, even on a slow disk.
	s.policy.DrainTimeoutSeconds = 10
	time.AfterFunc(50*time.Millisecond, func() { close(release) })
	launchFailure := errors.New("scheduler unavailable")
	err = s.launchAfterDrain(ctx, activity, func(context.Context) error {
		if _, err := root.Stat("result"); err != nil {
			t.Fatal("scheduled before write completed", err)
		}
		markers, err := filepath.Glob(filepath.Join(root.Name(), ".vch-transfers-*", "pending-receipt"))
		if err != nil || len(markers) != 1 {
			t.Fatal("missing durable pending receipt", err)
		}
		return launchFailure
	}, s.launchRecovery)
	if !errors.Is(err, launchFailure) {
		t.Fatal(err)
	}
	select {
	case <-ack:
	case err := <-done:
		t.Fatal("file channel stopped before acknowledging the write", err)
	case <-ctx.Done():
		t.Fatal("intake did not resume")
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestFailedLaunchWaitsForOfferWithdrawal(t *testing.T) {
	base := t.TempDir()
	service := managedAgent(config.Config{StateDir: base, Update: updatePolicy()}, filepath.Join(base, "agent"))
	service.policy.DrainTimeoutSeconds = 1
	if err := state.EnsurePrivate(service.dir); err != nil {
		t.Fatal(err)
	}
	offer := filepath.Join(service.dir, "offer.json")
	if err := state.WriteJSON(offer, "queued"); err != nil {
		t.Fatal(err)
	}
	// A transient failure opening the lock must not leave a runnable offer.
	lock := filepath.Join(service.dir, "executor.lock")
	if err := os.Mkdir(lock, 0700); err != nil {
		t.Fatal(err)
	}
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		unavailable := errors.New("scheduler unavailable")
		done := make(chan error, 1)
		go func() {
			done <- service.launchAfterDrain(ctx, &supervise.Activity{}, func(context.Context) error {
				return unavailable
			}, service.launchRecovery)
		}()
		synctest.Wait()
		select {
		case err := <-done:
			t.Fatal("handoff finished before withdrawing the offer", err)
		default:
		}
		if err := os.Remove(lock); err != nil {
			t.Fatal(err)
		}
		if err := <-done; !errors.Is(err, unavailable) || ctx.Err() != nil {
			t.Fatal("withdrawal did not finish after the lock became available", err)
		}
		if _, err := os.Stat(offer); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("left the failed offer executable", err)
		}
	})
}

func TestLiveHandoffHoldsIntakeUntilJournalClears(t *testing.T) {
	t.Run("withdrawn offer", func(t *testing.T) { checkLiveHandoff(t, true) })
	t.Run("consumed offer", func(t *testing.T) { checkLiveHandoff(t, false) })
}

func checkLiveHandoff(t *testing.T, withdraw bool) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	base := t.TempDir()
	service := managedAgent(config.Config{StateDir: base, Update: updatePolicy()}, filepath.Join(base, "agent"))
	service.policy.DrainTimeoutSeconds = 1
	if err := state.EnsurePrivate(service.dir); err != nil {
		t.Fatal(err)
	}
	offer := filepath.Join(service.dir, "offer.json")
	marker := filepath.Join(service.dir, "pending-upgrade.json")
	if err := state.WriteJSON(offer, "queued"); err != nil {
		t.Fatal(err)
	}
	activity := &supervise.Activity{}
	launchErr := errors.New("helper exited")
	launch := func(context.Context) error {
		if err := state.WriteJSON(marker, "unconfirmed"); err != nil {
			return err
		}
		if withdraw {
			return launchErr
		}
		return state.Remove(offer)
	}
	recovery := make(chan context.Context, 1)
	done := make(chan error, 1)
	go func() {
		done <- service.launchAfterDrain(ctx, activity, launch, func(bounded context.Context) error {
			recovery <- bounded
			if withdraw {
				return errors.New("recovery service temporarily unavailable")
			}
			return nil
		})
	}()
	select {
	case bounded := <-recovery:
		if _, ok := bounded.Deadline(); !ok {
			t.Fatal("recovery request has no deadline")
		}
	case err := <-done:
		t.Fatal("handoff completed with a pending journal", err)
	case <-ctx.Done():
		t.Fatal("recovery was never requested")
	}
	if _, err := os.Stat(offer); !os.IsNotExist(err) {
		t.Fatal("offer still queued during recovery", err)
	}
	started := make(chan struct{})
	go activity.Poll(ctx, func() (time.Duration, error) {
		close(started)
		return 0, context.Canceled
	})
	select {
	case <-started:
		t.Fatal("intake resumed with a pending journal")
	case <-time.After(300 * time.Millisecond):
	}
	if err := state.Remove(marker); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if (withdraw && !errors.Is(err, launchErr)) || (!withdraw && err != nil) {
			t.Fatal("unexpected handoff result", err)
		}
	case <-ctx.Done():
		t.Fatal("handoff did not finish after recovery")
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("intake stayed suspended after journal clearance")
	}
}

func TestApplyRecoversCommittedUpdateWithOfflineMount(t *testing.T) {
	private := filepath.Join(t.TempDir(), "private")
	if err := state.EnsurePrivate(private); err != nil {
		t.Fatal(err)
	}
	manager := "systemd"
	if runtime.GOOS == "windows" {
		manager = "windows-task"
	}
	file := filepath.Join(private, "agent.json")
	if err := state.WriteJSON(file, config.Config{
		Version: 2, Hub: "https://hub.example", Files: []config.File{{Token: "vcf_test", Root: filepath.Join(t.TempDir(), "offline")}},
		Update: &update.Policy{Enabled: true, Channel: "stable", ManifestURL: "https://releases.example/manifest.json",
			ServiceName: "vch-agent", ServiceManager: manager, PublicKeys: map[string]ed25519.PublicKey{"root": make([]byte, ed25519.PublicKeySize)}},
	}); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(file, "", false)
	if err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(private, "agent")
	dir := filepath.Join(cfg.StateDir, "updates")
	if err := state.EnsurePrivate(cfg.StateDir); err != nil {
		t.Fatal(err)
	}
	if err := state.EnsurePrivate(dir); err != nil {
		t.Fatal(err)
	}
	if err := state.WriteJSON(filepath.Join(dir, "vch-agent-stable.json"), map[string]int{"sequence": 2}); err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, "pending-upgrade.json")
	if err := state.WriteJSON(marker, map[string]any{"binary": binary, "channel": "stable", "sequence": 2, "healthy": map[string]int{"size": 1}}); err != nil {
		t.Fatal(err)
	}
	if err := applyUpdate(t.Context(), cfg, binary); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("pending recovery was not completed", err)
	}
}
