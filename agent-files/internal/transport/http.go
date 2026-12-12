// Package transport implements the bounded, non-redirecting Agent wire transport.
package transport

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	FilesLimit        = 2 << 20
	ControlLimit      = 10 << 20
	ControlReplyLimit = 2 << 20
)

var (
	ErrRevoked = errors.New("pairing revoked or node disabled")
	ErrInvalid = errors.New("invalid hub response")
	secrets    = regexp.MustCompile(`(?i)(?:vc[af]_|bearer\s+)[^\s"',;]+`)
)

func Redact(message string) string {
	return secrets.ReplaceAllString(message, "[redacted]")
}

func Client(timeout time.Duration) *http.Client {
	return &http.Client{Timeout: timeout, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
}

type statusError struct {
	code       int
	retryAfter time.Duration
}

func (e *statusError) Error() string { return fmt.Sprintf("hub returned HTTP %d", e.code) }

func retryDelay(value string) time.Duration {
	if seconds, err := strconv.ParseUint(value, 10, 32); err == nil {
		return time.Duration(seconds) * time.Second
	}
	if date, err := http.ParseTime(value); err == nil {
		return max(0, time.Until(date))
	}
	return 0
}

func Post(ctx context.Context, client *http.Client, endpoint, token string, body []byte, requestLimit, replyLimit int) ([]byte, error) {
	if len(body) > requestLimit {
		return nil, errors.New("agent request exceeds size limit")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, errors.New("invalid hub endpoint")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	res, err := client.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			return nil, context.DeadlineExceeded
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, errors.New(Redact(strings.ReplaceAll(PollFailure("", err), token, "[redacted]")))
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized {
		return nil, ErrRevoked
	}
	if res.StatusCode != http.StatusOK {
		return nil, &statusError{res.StatusCode, retryDelay(res.Header.Get("Retry-After"))}
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, int64(replyLimit)+1))
	if err != nil || len(data) > replyLimit || !utf8.Valid(data) {
		return nil, ErrInvalid
	}
	return data, nil
}

// Each channel owns its backoff. Retry-After is a lower bound, even at the cap.
type Backoff struct{ delay time.Duration }

func (b *Backoff) Reset() { b.delay = 0 }

func (b *Backoff) Next(err error) time.Duration {
	b.delay = min(time.Minute, max(2*time.Second, b.delay*2))
	delay := b.delay/2 + rand.N(b.delay/2)
	var status *statusError
	if errors.As(err, &status) {
		delay = max(delay, status.retryAfter)
	}
	return delay
}
