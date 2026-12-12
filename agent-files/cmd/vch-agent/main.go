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
	"syscall"
	"time"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/control"
	"vcontrolhub/agent-files/internal/files"
	"vcontrolhub/agent-files/internal/state"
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
	flag.Parse()
	if *show {
		fmt.Println(version)
		return
	}
	if *file == "" {
		log.Fatal("pass the configuration file: vch-agent -config /path/to/agent.json")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	err := serve(ctx, func(ctx context.Context) error {
		cfg, err := config.Load(*file, *dir, *insecure)
		if err != nil {
			return err
		}
		return supervise(ctx, cfg)
	})
	if err != nil {
		log.Fatal(transport.Redact(err.Error()))
	}
}

func supervise(ctx context.Context, cfg config.Config) error {
	if err := state.EnsurePrivate(cfg.StateDir); err != nil {
		return err
	}
	instance, err := state.Lock(cfg.StateDir)
	if err != nil {
		return err
	}
	defer instance.Close()
	// A revoked pairing stops only its own executor permanently; transient local
	// errors restart with backoff so one channel cannot die silently while other
	// channels keep the process alive. All workers drain before releasing the lock.
	done := make(chan error, len(cfg.Files)+1)
	count := 0
	start := func(channel, token string, run func(*state.Store) error) {
		count++
		go func() {
			var backoff transport.Backoff
			for ctx.Err() == nil {
				store, err := state.Open(cfg.StateDir, cfg.Hub, channel, token)
				if err == nil {
					err = run(store)
					store.Close()
				}
				if err == nil || ctx.Err() != nil {
					done <- err
					return
				}
				if errors.Is(err, transport.ErrRevoked) || errors.Is(err, state.ErrQuarantined) {
					log.Printf("%s channel stopped: %s", channel, transport.Redact(err.Error()))
					done <- err
					return
				}
				delay := backoff.Next(err)
				log.Printf("%s channel failed, retrying in %s: %s", channel, delay, transport.Redact(err.Error()))
				select {
				case <-ctx.Done():
					done <- nil
					return
				case <-time.After(delay):
				}
			}
			done <- nil
		}()
	}
	if cfg.Control != nil {
		token := cfg.Control.Token
		start("control", token, func(s *state.Store) error {
			return control.New(cfg.Hub, token, reportedVersion(), s).Run(ctx)
		})
	}
	for _, f := range cfg.Files {
		start("files", f.Token, func(s *state.Store) error {
			pairing := files.Pairing{Hub: cfg.Hub, Token: f.Token, Root: f.Root, Writable: f.Writable}
			err := pairing.Run(ctx)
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
