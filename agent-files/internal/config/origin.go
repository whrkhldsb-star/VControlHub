package config

import (
	"errors"
	"net/url"
)

// HubAddress checks the configured hub origin. The pairing token travels in
// every poll, so the address is HTTPS unless the operator passed
// -allow-insecure-http for a hub that is only reachable over a trusted local
// network: that is said in words, instead of "configure the HTTPS hub origin"
// for an address that was configured.
func HubAddress(raw string, allowInsecureHTTP bool) (*url.URL, error) {
	hub, err := url.Parse(raw)
	if err != nil || hub.Hostname() == "" || hub.User != nil || hub.RawQuery != "" || hub.Fragment != "" {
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
