package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/control"
	"vcontrolhub/agent-files/internal/files"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/supervise"
	"vcontrolhub/agent-files/internal/transport"
)

// Release builds supply the signed manifest's version with -ldflags -X.
var version = "2.0.0-dev"

// reportedVersion distinguishes the unified Go agent from legacy 1.x shell/script
// agents even when a hub release tag starts with v1.x.
func reportedVersion() string {
	if strings.HasPrefix(version, "vch-agent/") {
		return version
	}
	return "vch-agent/" + version
}

func main() {
	file := flag.String("config", "", "path to local JSON configuration")
	insecure := flag.Bool("allow-insecure-http", false, "allow an unencrypted connection on a trusted network")
	dir := flag.String("state-dir", "", "override the private state directory")
	show := flag.Bool("version", false, "print the agent version and exit")
	target := flag.String("apply-update", "", "apply a queued update to this absolute service executable from an independent helper")
	recovery := flag.String("recover-update", "", "restore the verified previous executable at this absolute path if an update helper exited mid-handover, then exit")
	flag.Parse()
	if *show {
		fmt.Println(version)
		return
	}
	if *file == "" {
		log.Fatal("pass the configuration file: vch-agent -config /path/to/agent.json")
	}
	if *target != "" && *recovery != "" {
		log.Fatal("pass either -apply-update or -recover-update")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	run := func(ctx context.Context) error {
		cfg, err := config.Load(*file, *dir, *insecure)
		if err != nil {
			return err
		}
		switch {
		case *target != "":
			return applyUpdate(ctx, cfg, *target)
		case *recovery != "":
			return recoverUpdate(ctx, cfg, *recovery)
		}
		return runChannels(ctx, cfg)
	}
	var err error
	if *target != "" || *recovery != "" {
		err = run(ctx)
	} else {
		err = serve(ctx, run)
	}
	if err != nil {
		log.Fatal(transport.Redact(err.Error()))
	}
}

func runChannels(ctx context.Context, cfg config.Config) error {
	if err := state.EnsurePrivate(cfg.StateDir); err != nil {
		return err
	}
	instance, err := state.Lock(cfg.StateDir)
	if err != nil {
		return err
	}
	defer instance.Close()
	ctx, cancel := context.WithCancel(ctx)
	var observers sync.WaitGroup
	defer func() {
		cancel()
		observers.Wait()
	}()
	var onPoll func()
	var activity supervise.Activity
	var admission *supervise.Admission
	if cfg.Update != nil && cfg.Update.Enabled {
		binary, err := os.Executable()
		if err != nil {
			return err
		}
		onPoll, admission, err = managedAgent(cfg, binary).observe(ctx, cancel, &observers, &activity)
		if err != nil {
			return err
		}
	} else {
		// A changed configuration cannot confirm an interrupted upgrade.
		service := managedAgent(cfg, "")
		admission = service.admission(ctx, &observers, func(context.Context) error {
			return errors.New("pending upgrade requires recovery with the trusted update policy enabled")
		})
	}
	// A revoked pairing stops only its own executor permanently; transient local
	// errors restart with backoff so one channel cannot die silently while other
	// channels keep the process alive. All workers drain before releasing the lock.
	done := make(chan error, len(cfg.Files)+1)
	count := 0
	start := func(channel, token string, run func(*state.Store) error) {
		count++
		go func() {
			done <- supervise.Run(ctx, channel, func() error {
				store, err := state.Open(cfg.StateDir, cfg.Hub, channel, token)
				if err != nil {
					return err
				}
				defer store.Close()
				return run(store)
			})
		}()
	}
	if cfg.Control != nil {
		token := cfg.Control.Token
		start("control", token, func(s *state.Store) error {
			runner := control.New(cfg.Hub, token, reportedVersion(), s)
			runner.OnPoll = onPoll
			runner.Activity = &activity
			runner.Admission = admission
			return runner.Run(ctx)
		})
	}
	// With a control channel, only its authenticated reply confirms an update.
	// A share can keep answering while commands and heartbeats are broken.
	fileReady := onPoll
	if cfg.Control != nil {
		fileReady = nil
	}
	roots := cfg.ShareRoots()
	for _, f := range cfg.Files {
		start("files", f.Token, func(s *state.Store) error {
			pairing := files.Pairing{Hub: cfg.Hub, Token: f.Token, Writable: f.Writable, OnPoll: fileReady, Activity: &activity, Admission: admission}
			err := roots.WithRoot(f, func(root *os.Root) error { return pairing.Run(ctx, root) })
			if errors.Is(err, transport.ErrRevoked) {
				return errors.Join(err, s.Quarantine())
			}
			return err
		})
	}
	var result error
	for range count {
		result = errors.Join(result, <-done)
	}
	return result
}
