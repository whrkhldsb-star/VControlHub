package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

type configuration struct {
	Hub      string `json:"hub"`
	Token    string `json:"token"`
	Root     string `json:"root"`
	Writable bool   `json:"writable"`
}
type receipt struct {
	ID     string `json:"id"`
	Result result `json:"result"`
}
type work struct {
	RemainingMs int64     `json:"remainingMs"`
	ID          string    `json:"id"`
	Operation   operation `json:"operation"`
}
type response struct {
	Job *work `json:"job"`
}

func errorCode(err error) string {
	switch {
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, context.Canceled):
		return "changed" // the lease authorizing this operation is no longer current
	case errors.Is(err, fs.ErrNotExist):
		return "missing"
	case errors.Is(err, fs.ErrExist):
		return "exists"
	case errors.Is(err, fs.ErrPermission), errors.Is(err, denied):
		return "denied"
	case errors.Is(err, changed):
		return "changed"
	case errors.Is(err, invalid):
		return "invalid"
	default:
		return "io"
	}
}
func poll(ctx context.Context, client *http.Client, endpoint, token, rootIdentity string, writable bool, pending *receipt) (response, error) {
	var out response
	body, err := json.Marshal(struct {
		RootIdentity    string   `json:"rootIdentity"`
		Writable        bool     `json:"writable"`
		DeliveryVersion int      `json:"deliveryVersion"`
		Receipt         *receipt `json:"receipt,omitempty"`
	}{rootIdentity, writable, 2, pending})
	if err != nil {
		return out, err
	}
	req, err := http.NewRequestWithContext(ctx, "POST", endpoint, bytes.NewReader(body))
	if err != nil {
		return out, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return out, err
	}
	defer res.Body.Close()
	if res.StatusCode == 401 {
		return out, denied
	}
	if res.StatusCode != 200 {
		return out, fmt.Errorf("hub returned HTTP %d", res.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, 2*1024*1024+1))
	if err != nil || len(data) > 2*1024*1024 {
		return out, invalid
	}
	return out, json.Unmarshal(data, &out)
}
// hubAddress checks the configured hub origin. The pairing token travels in
// every poll, so the address is HTTPS unless the operator passed
// -allow-insecure-http for a hub that is only reachable over a trusted local
// network: that is said in words, instead of "configure the HTTPS hub origin"
// for an address that was configured.
func hubAddress(raw string, allowInsecureHTTP bool) (*url.URL, error) {
	hub, err := url.Parse(raw)
	if err != nil || hub.Host == "" || hub.User != nil || hub.RawQuery != "" || hub.Fragment != "" {
		return nil, errors.New("configure the hub origin, for example https://hub.example.com")
	}
	switch {
	case hub.Scheme == "https":
	case hub.Scheme == "http" && allowInsecureHTTP:
	case hub.Scheme == "http":
		return nil, errors.New("the hub address uses http: the pairing token would be sent unencrypted. Use the https address of the hub, or start with -allow-insecure-http when the hub is only reachable over a trusted local network")
	default:
		return nil, errors.New("configure the hub origin, for example https://hub.example.com")
	}
	return hub, nil
}

// pollFailure words a failed poll for the log: which address, and why.
func pollFailure(endpoint string, err error) string {
	var urlError *url.Error
	if errors.As(err, &urlError) {
		// The address is logged once by the caller; the token is a header and never part of it.
		err = urlError.Err
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "no answer from " + endpoint + " within the time limit"
	case errors.Is(err, invalid):
		return "unreadable answer from " + endpoint + " (is this address the hub?)"
	default:
		return endpoint + ": " + err.Error()
	}
}

func run(ctx context.Context, configFile string, allowInsecureHTTP bool) error {
	raw, err := os.ReadFile(configFile)
	if err != nil {
		return err
	}
	var cfg configuration
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err = dec.Decode(&cfg); err != nil {
		return errors.New("invalid file Agent configuration")
	}
	hub, err := hubAddress(cfg.Hub, allowInsecureHTTP)
	if err != nil {
		return err
	}
	if !strings.HasPrefix(cfg.Token, "vcf_") {
		return errors.New("configure the file pairing token (it starts with vcf_)")
	}
	if hub.Scheme == "http" {
		log.Print("file Agent: the hub address uses http; the pairing token is sent unencrypted (-allow-insecure-http)")
	}
	if !filepath.IsAbs(cfg.Root) {
		return errors.New("configure an absolute shared directory")
	}
	rootPath, err := filepath.EvalSymlinks(cfg.Root)
	if err != nil {
		return err
	}
	configPath, err := filepath.Abs(configFile)
	if err != nil {
		return err
	}
	configPath, err = filepath.EvalSymlinks(configPath)
	if err != nil {
		return err
	}
	if filepath.Dir(rootPath) == rootPath {
		return errors.New("choose a shared subdirectory")
	}
	if rel, err := filepath.Rel(rootPath, configPath); err == nil && (rel == "." || filepath.IsLocal(rel)) {
		return errors.New("store the configuration outside the shared directory")
	}
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		return err
	}
	defer root.Close()
	hub.Path = "/api/agent/v1/files"
	hub.RawPath = ""
	client := &http.Client{Timeout: 25 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	s := share{root: root, writable: cfg.Writable, namespace: digest([]byte(cfg.Token))}
	hostname, err := os.Hostname()
	if err != nil {
		return err
	}
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	identity, err := directoryID(dir)
	dir.Close()
	if err != nil {
		return err
	}
	rootIdentity := "v2:" + digest([]byte(cfg.Token+"\x00"+hostname+"\x00"+rootPath+"\x00"+identity))
	var pending *receipt
	if cfg.Writable {
		s.stage, err = s.openStageDirectory()
		if err != nil {
			return err
		}
		defer s.stage.Close()
		if err := syncRoot(s.root); err != nil {
			return err
		}
		lock, err := s.openRegular(path.Join(s.stageDir(), "executor.lock"), os.O_RDWR|os.O_CREATE)
		if err != nil {
			return err
		}
		defer lock.Close()
		if err = lockExecutor(lock); err != nil {
			return fmt.Errorf("file Agent writer lock: %w", err)
		}
		pending = s.pendingReceipt()
	}
	var lastCleanup time.Time
	// The reason of a failed poll is logged when it changes and once a minute while it lasts,
	// not every three seconds.
	var lastFailure string
	var lastFailureLogged time.Time
	for ctx.Err() == nil {
		if cfg.Writable && time.Since(lastCleanup) > time.Hour {
			s.cleanup(time.Now())
			lastCleanup = time.Now()
		}
		pollStarted := time.Now()
		reply, err := poll(ctx, client, hub.String(), cfg.Token, rootIdentity, cfg.Writable, pending)
		if errors.Is(err, denied) {
			return errors.New("pairing revoked or node disabled")
		}
		delay := 3 * time.Second
		if pending != nil {
			delay = 200 * time.Millisecond
		}
		if err == nil {
			if lastFailure != "" {
				log.Print("file Agent: connected to the hub again")
				lastFailure = ""
			}
			if pending != nil && cfg.Writable {
				s.removeMarker("pending-receipt")
			}
			pending = nil
			if reply.Job != nil {
				reply.Job.Operation.deadline = pollStarted.Add(time.Duration(reply.Job.RemainingMs) * time.Millisecond)
				reply.Job.Operation.jobID = reply.Job.ID
				answer, err := s.dispatch(ctx, *reply.Job)
				if err != nil {
					answer = result{Error: errorCode(err)}
				}
				pending = &receipt{ID: reply.Job.ID, Result: answer}
				continue
			}
		} else {
			delay = 3 * time.Second
			if ctx.Err() == nil {
				// "poll unavailable" said nothing about a wrong address, a certificate the node does not
				// trust, or a hub that answers 502: the reason is what the operator needs.
				failure := pollFailure(hub.String(), err)
				if failure != lastFailure || time.Since(lastFailureLogged) > time.Minute {
					log.Print("file Agent poll failed: " + failure)
					lastFailure = failure
					lastFailureLogged = time.Now()
				}
			}
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(delay):
		}
	}
	return nil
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
		log.Fatal(err)
	}
}
