package relay

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// Class is the one thing the relay knows about a notification (L2-push P-7):
// whether it is meant to be seen. Apple and Google both require it.
type Class int

// The two classes.
const (
	ClassVisible Class = iota
	ClassSilent
)

func (c Class) String() string {
	if c == ClassSilent {
		return "silent"
	}
	return "visible"
}

// Notification is one delivery, as a Provider sees it.
type Notification struct {
	Platform Platform
	App      string
	Token    string
	// Slot is the account's place on the device, 0 to 3.
	Slot  byte
	Class Class
	// Sender identifies the server, for telling one from another and nothing
	// else. It is that server's public key: it must not be written anywhere.
	Sender string
	TTL    time.Duration
	// Topic, when set, lets this notification replace an undelivered one.
	Topic string
	// Body is the encrypted message. The provider carries it; nothing can read it.
	Body []byte
}

// Outcome is what became of a delivery, in the terms the relay answers with.
type Outcome int

// The outcomes.
const (
	// Accepted: the platform took it.
	Accepted Outcome = iota
	// DeviceGone: the token used to work and no longer does.
	DeviceGone
	// InvalidToken: the platform says the token was never good. The sender gets
	// the same answer as for DeviceGone, but these count against its address.
	InvalidToken
	// RateLimited: the platform is holding this device off.
	RateLimited
	// Unavailable: the platform is down, or refuses the RELAY's credentials.
	// Never the sender's fault.
	Unavailable
	// Rejected: the platform answered something this code does not expect.
	Rejected
)

var outcomeNames = [...]string{"accepted", "gone", "invalid_token", "rate_limited", "unavailable", "rejected"}

func (o Outcome) String() string {
	if o < 0 || int(o) >= len(outcomeNames) {
		return "unknown"
	}
	return outcomeNames[o]
}

// Result is a delivery's outcome.
type Result struct {
	Outcome Outcome
	// Reason is a short fixed word for the log: never anything derived from the
	// notification.
	Reason string
	// RetryAfter accompanies RateLimited and Unavailable.
	RetryAfter time.Duration
}

// Provider hands notifications to a platform. It does not queue or retry: the
// durable queue is the sender's (L2-push P-11).
type Provider interface {
	Push(ctx context.Context, n Notification) Result
	// TokenAge is how old the relay's own token for the platform is, or false
	// if it has none yet. One that keeps growing is a renewal that fails.
	TokenAge(p Platform) (time.Duration, bool)
}

// networkFailure names a failure without quoting it: errors from net carry
// addresses.
func networkFailure(err error) string {
	var (
		dns  *net.DNSError
		cert *tls.CertificateVerificationError
		ue   *url.Error
	)
	switch {
	case errors.As(err, &ue) && ue.Timeout():
		return "timeout"
	case errors.As(err, &dns):
		return "dns"
	case errors.As(err, &cert):
		return "tls"
	default:
		return "network"
	}
}

// retryAfter reads a platform's Retry-After, in either of its forms, and never
// more than the hour a Muu server is willing to wait. 0 means there was none.
func retryAfter(h http.Header, now time.Time) time.Duration {
	value := h.Get("Retry-After")
	wait := time.Duration(0)
	if seconds, err := strconv.Atoi(value); err == nil && seconds > 0 {
		wait = time.Duration(min(seconds, 3600)) * time.Second
	} else if at, err := http.ParseTime(value); err == nil {
		wait = at.Sub(now)
	}
	return min(max(0, wait), time.Hour)
}
