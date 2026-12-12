package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/control"
	"vcontrolhub/agent-files/internal/files"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/transport"
)

// Release builds supply the signed manifest's version with -ldflags -X.
var version = "2.0.0-dev"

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
	// A revoked or unavailable pairing stops only its own executor. All
	// workers drain before releasing the instance lock on service stop.
	done := make(chan error, len(cfg.Files)+1)
	count := 0
	start := func(channel, token string, run func(*state.Store) error) {
		count++
		go func() {
			store, err := state.Open(cfg.StateDir, cfg.Hub, channel, token)
			if err == nil {
				err = run(store)
				store.Close()
			}
			if err != nil {
				log.Printf("%s channel stopped: %s", channel, transport.Redact(err.Error()))
			}
			done <- err
		}()
	}
	if cfg.Control != nil {
		token := cfg.Control.Token
		start("control", token, func(s *state.Store) error {
			return control.New(cfg.Hub, token, version, s).Run(ctx)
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
