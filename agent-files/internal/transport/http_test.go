package transport

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestStatusLimitsRedirectAndRetry(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/redirect", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/leak", 307) })
	mux.HandleFunc("/leak", func(w http.ResponseWriter, r *http.Request) { t.Error("followed redirect") })
	mux.HandleFunc("/large", func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "12345") })
	mux.HandleFunc("/revoked", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(401) })
	mux.HandleFunc("/busy", func(w http.ResponseWriter, r *http.Request) { w.Header().Set("Retry-After", "90"); w.WriteHeader(429) })
	server := httptest.NewServer(mux)
	defer server.Close()
	post := func(path string, body []byte) error {
		_, err := Post(context.Background(), Client(time.Second), server.URL+path, "vcf_fixture", body, 4, 4)
		return err
	}
	if post("/redirect", nil) == nil || post("/leak", []byte("12345")) == nil || !errors.Is(post("/large", nil), ErrInvalid) {
		t.Fatal("limits or redirect")
	}
	if !errors.Is(post("/revoked", nil), ErrRevoked) {
		t.Fatal("revocation missed")
	}
	var backoff Backoff
	if d := backoff.Next(post("/busy", nil)); d != 90*time.Second {
		t.Fatal(d)
	}
	if d := backoff.Next(errors.New("network")); d < 2*time.Second || d >= 4*time.Second {
		t.Fatal(d)
	}
	backoff.Reset()
	if strings.Contains(Redact("vcf_secret vca_secret Bearer secret"), "secret") {
		t.Fatal("secret in error")
	}
}
