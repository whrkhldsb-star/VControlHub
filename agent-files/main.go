package main

import (
	"context"
	"flag"
	"log"
	"os"
	"os/signal"
	"syscall"

	"vcontrolhub/agent-files/internal/config"
	"vcontrolhub/agent-files/internal/files"
	"vcontrolhub/agent-files/internal/supervise"
	"vcontrolhub/agent-files/internal/transport"
)

var (
	hubAddress  = config.HubAddress
	pollFailure = transport.PollFailure
	invalid     = transport.ErrInvalid
)

func run(ctx context.Context, configFile string, allowInsecureHTTP bool) error {
	cfg, err := config.LoadLegacy(configFile, allowInsecureHTTP)
	if err != nil {
		return err
	}
	pairing := cfg.Files[0]
	channel := files.Pairing{Hub: cfg.Hub, Token: pairing.Token, Writable: pairing.Writable}
	roots := cfg.ShareRoots()
	return supervise.Run(ctx, "files", func() error {
		return roots.WithRoot(pairing, func(root *os.Root) error { return channel.Run(ctx, root) })
	})
}

func main() {
	config := flag.String("config", "", "path to local JSON configuration")
	insecure := flag.Bool("allow-insecure-http", false, "accept an http:// hub address on a trusted local network (the pairing token is sent unencrypted)")
	flag.Parse()
	if *config == "" {
		log.Fatal("pass the configuration file: vch-files -config /path/to/file-agent.json")
	}
	// SIGTERM is what systemd, Docker and `kill` send. Without it the Agent was killed in the middle of a
	// write instead of finishing the current operation and releasing its writer lock.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, *config, *insecure); err != nil {
		log.Fatal(transport.Redact(err.Error()))
	}
}
