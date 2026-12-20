package control

import (
	"encoding/json"
	"errors"
	"os"
	"testing"
	"time"

	"vcontrolhub/agent-files/internal/exec"
	"vcontrolhub/agent-files/internal/state"
	"vcontrolhub/agent-files/internal/transport"
)

type pollSample struct {
	Status int
	Reply  json.RawMessage
}

// The PostgreSQL integration test checks these same replies against the live route.
func TestPollV1Contract(t *testing.T) {
	var v1 struct {
		RenewalSeconds, LeaseSeconds                             time.Duration
		StdoutBytes, StderrBytes, RequestBytes                   int
		SlowJob, Renewed, Cancelled, Stopping, Disabled, Revoked pollSample
	}
	raw, err := os.ReadFile("testdata/poll-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &v1); err != nil {
		t.Fatal(err)
	}

	runner := New("", "", "", nil)
	if runner.heartbeat != v1.RenewalSeconds*time.Second || runner.lease != v1.LeaseSeconds*time.Second {
		t.Fatalf("renewal %s, lease %s", runner.heartbeat, runner.lease)
	}
	if exec.StdoutLimit != v1.StdoutBytes || exec.StderrLimit != v1.StderrBytes || transport.ControlLimit != v1.RequestBytes {
		t.Fatalf("stdout %d, stderr %d, request %d", exec.StdoutLimit, exec.StderrLimit, transport.ControlLimit)
	}

	a, ctx, _ := fixture(t, func(request) (int, string) {
		return v1.SlowJob.Status, string(v1.SlowJob.Reply)
	})
	offer, err := a.poll(ctx, request{})
	if err != nil || offer.Job == nil || time.Duration(offer.Job.TimeoutMs)*time.Millisecond <= runner.lease {
		t.Fatalf("slow job %+v, error %v", offer.Job, err)
	}
	heartbeat := request{Heartbeat: offer.Job.ID}
	result := &state.Result{JobID: offer.Job.ID, ExitCode: 143}
	for _, test := range []struct {
		name      string
		request   request
		sample    pollSample
		cancelled bool
		wantErr   error
	}{
		{"renewed", heartbeat, v1.Renewed, false, nil},
		{"cancelled", heartbeat, v1.Cancelled, true, nil},
		{"stopping", request{Stopping: true, Result: result}, v1.Stopping, false, nil},
		{"disabled", request{Result: result}, v1.Disabled, false, nil},
		{"revoked", request{Result: result}, v1.Revoked, false, transport.ErrRevoked},
	} {
		t.Run(test.name, func(t *testing.T) {
			a, ctx, _ := fixture(t, func(request) (int, string) {
				return test.sample.Status, string(test.sample.Reply)
			})
			reply, err := a.poll(ctx, test.request)
			if !errors.Is(err, test.wantErr) || reply.Job != nil || reply.Cancelled != test.cancelled {
				t.Fatalf("reply %+v, error %v", reply, err)
			}
		})
	}
}
