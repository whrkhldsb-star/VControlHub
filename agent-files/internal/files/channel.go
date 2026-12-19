package files

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net/http"
	"os"
	"path"
	"time"

	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/supervise"
	"vcontrolhub/agent-files/internal/transport"
)

func lockExecutor(f *os.File) error { return state.LockFile(f) }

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
	case errors.Is(err, uncertain):
		return "unknown"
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
	data, err := transport.Post(ctx, client, endpoint, token, body, transport.FilesLimit, transport.FilesLimit)
	if err != nil {
		return out, err
	}
	var envelope struct {
		Job json.RawMessage `json:"job"`
	}
	if json.Unmarshal(data, &envelope) != nil || json.Unmarshal(envelope.Job, &out.Job) != nil {
		return out, transport.ErrInvalid
	}
	if job := out.Job; job != nil && (job.ID == "" || len(job.ID) > 64 || job.Operation.Op == "") {
		return out, transport.ErrInvalid
	}
	return out, nil
}

// Pairing runs one credential and one resolved root, independent of other channels.
type Pairing struct {
	OnPoll   func()
	Activity *supervise.Activity
	// Admission, while held, keeps this share from claiming a write: a poll
	// may hand out any queued job. Readiness and receipt polls report the
	// share as read-only until admission opens.
	Admission *supervise.Admission
	Hub       string
	Token     string
	Writable  bool
}

func (cfg Pairing) Run(ctx context.Context, root *os.Root) error {
	rootPath := root.Name()
	endpoint := cfg.Hub + "/api/agent/v1/files"
	client := transport.Client(25 * time.Second)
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
		if err := s.syncRoot(s.root); err != nil {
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
		if _, err := s.stage.Lstat("quarantine"); err == nil {
			return transport.ErrRevoked
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		pending = s.pendingReceipt()
	}
	var retry transport.Backoff
	var lastCleanup time.Time
	var warning transport.Warning
	disconnected := false
	// A held share that confirms readiness polls at its usual pace and looks at
	// the admission in between, so it reports itself writable once it opens.
	var heldPollDue time.Time
	return cfg.Activity.Poll(ctx, func() (time.Duration, error) {
		held := cfg.Admission.Held()
		if held && ((cfg.OnPoll == nil && pending == nil) || time.Now().Before(heldPollDue)) {
			return supervise.AdmissionRecheck, nil
		}
		// The hub hands a read-only share reads alone, and the share refuses a
		// write it was handed anyway.
		active := s
		active.writable = s.writable && !held
		// Recovery can restore public names or finish a recursive deletion.
		if active.writable && time.Since(lastCleanup) > time.Hour {
			active.cleanup(time.Now())
			lastCleanup = time.Now()
		}
		pollStarted := time.Now()
		reply, err := poll(ctx, client, endpoint, cfg.Token, rootIdentity, active.writable, pending)
		if errors.Is(err, transport.ErrRevoked) {
			if cfg.Writable {
				return 0, errors.Join(err, s.quarantine())
			}
			return 0, err
		}
		delay := 3 * time.Second
		if pending != nil {
			delay = 200 * time.Millisecond
		}
		if err == nil {
			retry.Reset()
			if cfg.OnPoll != nil {
				cfg.OnPoll()
			}
			if disconnected {
				log.Print("file Agent: connected to the hub again")
				disconnected = false
				warning = transport.Warning{}
			}
			if pending != nil && cfg.Writable {
				if err := s.removeMarker("pending-receipt"); err == nil {
					if err := s.syncRoot(s.stage); err != nil {
						return 0, err
					}
				} else if !errors.Is(err, os.ErrNotExist) {
					return 0, err
				}
			}
			pending = nil
			if reply.Job != nil {
				reply.Job.Operation.deadline = pollStarted.Add(time.Duration(reply.Job.RemainingMs) * time.Millisecond)
				reply.Job.Operation.jobID = reply.Job.ID
				answer, err := active.dispatch(ctx, *reply.Job)
				if err != nil {
					answer = result{Error: errorCode(err)}
				}
				pending = &receipt{ID: reply.Job.ID, Result: answer}
				return 0, nil
			}
		} else {
			delay = retry.Next(err)
			if ctx.Err() == nil {
				// "poll unavailable" said nothing about a wrong address, a certificate the node does not
				// trust, or a hub that answers 502: the reason is what the operator needs.
				failure := transport.PollFailure(endpoint, err)
				if warning.Due(failure) {
					log.Print("file Agent poll failed: " + failure)
					disconnected = true
				}
			}
		}
		if held {
			heldPollDue = time.Now().Add(delay)
			return supervise.AdmissionRecheck, nil
		}
		return delay, nil
	})
}
