package control

import (
	"context"
	"encoding/json"
	"strings"
	"time"
	"unicode/utf16"

	"vcontrolhub/agent-files/internal/exec"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/transport"
)

type request struct {
	Version      string        `json:"version"`
	Capabilities []string      `json:"capabilities"`
	Metrics      string        `json:"metricsRaw,omitempty"`
	Error        string        `json:"error,omitempty"`
	Heartbeat    string        `json:"heartbeatJobId,omitempty"`
	Stopping     bool          `json:"stopping,omitempty"`
	Result       *state.Result `json:"result,omitempty"`
}

type job struct {
	ID        string `json:"id"`
	Command   string `json:"command"`
	TimeoutMs int64  `json:"timeoutMs"`
}

type reply struct {
	PollAfterMs int64
	Job         *job
	Cancelled   bool
	sent        time.Time
}

// The schema counts UTF-16 units. Bound UTF-8 bytes as well, then account
// for escaping in the complete JSON envelope, without mutating the journal.
func encode(p request) ([]byte, error) {
	p.Version = exec.Prefix(p.Version, 64)
	p.Error = exec.Prefix(transport.Redact(p.Error), 1000)
	p.Metrics = exec.Prefix(p.Metrics, 64000)
	if p.Result == nil {
		return json.Marshal(p)
	}
	r := *p.Result
	r.Stdout = exec.Prefix(strings.ReplaceAll(r.Stdout, "\x00", ""), exec.StdoutLimit)
	r.Stderr = exec.Prefix(strings.ReplaceAll(r.Stderr, "\x00", ""), exec.StderrLimit)
	p.Result = &r
	for {
		body, err := json.Marshal(p)
		if err != nil || len(body) <= transport.ControlLimit {
			return body, err
		}
		// Even fully escaped stderr fits by itself. Keep its final stop
		// notice intact while scaling stdout to the encoded envelope.
		scale := float64(transport.ControlLimit-512*1024) / float64(len(body))
		r.Stdout = exec.Prefix(r.Stdout, int(float64(len(r.Stdout))*scale))
	}
}

func (a *Runner) poll(ctx context.Context, p request) (reply, error) {
	p.Version = a.version
	p.Capabilities = append([]string{"metrics", "command"}, exec.Capabilities...)
	if !p.Stopping {
		a.includeMetrics(ctx, &p)
	}
	body, err := encode(p)
	if err != nil {
		return reply{}, err
	}
	sent := time.Now()
	raw, err := transport.Post(ctx, a.client, a.hub+"/api/agent/v1/poll", a.token, body, transport.ControlLimit, transport.ControlReplyLimit)
	if err != nil {
		return reply{}, err
	}
	// A 200 with a missing or malformed job is not an acknowledgement.
	// Script-based update offers are intentionally ignored.
	var wire struct {
		PollAfterMs *int64          `json:"pollAfterMs"`
		Job         json.RawMessage `json:"job"`
		Cancelled   *bool           `json:"cancelled"`
	}
	var out reply
	if json.Unmarshal(raw, &wire) != nil || wire.PollAfterMs == nil || *wire.PollAfterMs < 0 || json.Unmarshal(wire.Job, &out.Job) != nil {
		return reply{}, transport.ErrInvalid
	}
	out.sent = sent
	out.PollAfterMs = *wire.PollAfterMs
	if p.Heartbeat != "" {
		if wire.Cancelled == nil || out.Job != nil {
			return reply{}, transport.ErrInvalid
		}
		out.Cancelled = *wire.Cancelled
	}
	if j := out.Job; j != nil {
		if p.Stopping || j.ID == "" || len(utf16.Encode([]rune(j.ID))) > 128 || strings.ContainsRune(j.ID, 0) || j.Command == "" || j.TimeoutMs <= 0 {
			return reply{}, transport.ErrInvalid
		}
	}
	return out, nil
}
