package main

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"testing"
)

func TestHubAddressNeedsHTTPSUnlessAllowed(t *testing.T) {
	for _, address := range []string{"https://hub.example.com", "https://hub.example.com:8443"} {
		if hub, err := hubAddress(address, false); err != nil || hub.Scheme != "https" {
			t.Fatalf("%s refused: %v", address, err)
		}
	}
	// A LAN hub over http is refused with the way out named, not with "configure the HTTPS hub origin".
	if _, err := hubAddress("http://192.168.1.10:3000", false); err == nil || !strings.Contains(err.Error(), "-allow-insecure-http") {
		t.Fatalf("an http hub must be refused and the flag named: %v", err)
	}
	if hub, err := hubAddress("http://192.168.1.10:3000", true); err != nil || hub.Scheme != "http" || hub.Host != "192.168.1.10:3000" {
		t.Fatalf("http hub with the flag: %v", err)
	}
	for _, address := range []string{"", "hub.example.com", "ftp://hub.example.com", "https://user@hub.example.com", "https://hub.example.com/?q=1", "https://hub.example.com/#x"} {
		if _, err := hubAddress(address, true); err == nil {
			t.Errorf("accepted %q", address)
		}
	}
}

func TestPollFailureSaysWhy(t *testing.T) {
	const endpoint = "https://hub.example.com/api/agent/v1/files"
	refused := pollFailure(endpoint, &url.Error{Op: "Post", URL: endpoint, Err: errors.New("x509: certificate signed by unknown authority")})
	if !strings.Contains(refused, "x509") || !strings.Contains(refused, endpoint) || strings.Count(refused, endpoint) != 1 {
		t.Fatalf("certificate failure worded as %q", refused)
	}
	if status := pollFailure(endpoint, errors.New("hub returned HTTP 502")); !strings.Contains(status, "HTTP 502") {
		t.Fatalf("status failure worded as %q", status)
	}
	if slow := pollFailure(endpoint, &url.Error{Op: "Post", URL: endpoint, Err: context.DeadlineExceeded}); !strings.Contains(slow, "time limit") {
		t.Fatalf("timeout worded as %q", slow)
	}
	if garbled := pollFailure(endpoint, invalid); !strings.Contains(garbled, "unreadable answer") {
		t.Fatalf("unreadable answer worded as %q", garbled)
	}
}
