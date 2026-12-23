package relay

import (
	"context"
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
	Class    Class
	TTL      time.Duration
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
}
