package transport

import (
	"context"
	"errors"
	"net/url"
	"time"
)

// PollFailure words a failed poll for the log: which address, and why.
func PollFailure(endpoint string, err error) string {
	endpoint = Redact(endpoint)
	var urlError *url.Error
	if errors.As(err, &urlError) {
		// The address is logged once by the caller; the token is a header and never part of it.
		err = urlError.Err
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "no answer from " + endpoint + " within the time limit"
	case errors.Is(err, ErrInvalid):
		return "unreadable answer from " + endpoint + " (is this address the hub?)"
	default:
		if endpoint == "" {
			return Redact(err.Error())
		}
		return Redact(endpoint + ": " + err.Error())
	}
}

// Warning belongs to one polling loop. Compare the reason before formatting
// variable details such as the next retry delay.
type Warning struct {
	last string
	at   time.Time
}

func (w *Warning) Due(reason string) bool {
	if reason == w.last && time.Since(w.at) < time.Minute {
		return false
	}
	w.last, w.at = reason, time.Now()
	return true
}
