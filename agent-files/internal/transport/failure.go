package transport

import (
	"context"
	"errors"
	"net/url"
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
