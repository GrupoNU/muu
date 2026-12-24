package authn

import (
	"context"
	"time"
)

// Standing is what Mailcow says of the credentials a session was born from, some
// time later: whether the mailbox password is still the same, and whether the app
// password still holds (docs/specs/L2-device-sessions.md §5.13, §5.19).
type Standing struct {
	// PasswordMarker is the record of the last change of the mailbox password,
	// and MarkerKnown that Mailcow said it. Empty and known is a mailbox whose
	// password Mailcow does not keep.
	PasswordMarker string
	MarkerKnown    bool

	AppPassword AppPasswordStanding
}

// AppPasswordStanding is Holds with the third answer spelled out.
type AppPasswordStanding int

const (
	// AppPasswordUnknown is when nobody could say, or nothing was asked.
	AppPasswordUnknown AppPasswordStanding = iota
	// AppPasswordHolds is when it is what it was.
	AppPasswordHolds
	// AppPasswordGone is when it was deleted, deactivated or lost a protocol.
	AppPasswordGone
)

const (
	// standingTTL is how old an answer may be. A sign-in never uses one: there,
	// an app password made a minute ago is exactly what matters.
	standingTTL = 5 * time.Minute
	// standingRetry is how soon a question that got no answer is asked again, so
	// that every refresh does not wait for a Mailcow that is down.
	standingRetry = time.Minute
	// maxStandings bounds the memory.
	maxStandings = 4096
)

type standingKey struct{ accountID, appPasswordID int64 }

type standingAnswer struct {
	marker  string
	known   bool
	holds   AppPasswordStanding
	expires time.Time
}

// Standing asks about a mailbox, and about one of its app passwords unless
// appPasswordID is 0. It never fails: what could not be learned is unknown, and
// unknown ends no session.
func (c *Classifier) Standing(ctx context.Context, who Subject, appPasswordID int64) Standing {
	password := c.standing(standingKey{who.AccountID, 0}, func() standingAnswer {
		box, err := c.mailbox(ctx, who.Mailbox)
		if err != nil {
			c.log.Warn("sessions: Mailcow did not say when a password was last changed", "account_id", who.AccountID, "error", err)
		}
		return standingAnswer{marker: string(box.Attributes.PasswordUpdate), known: err == nil}
	})
	out := Standing{PasswordMarker: password.marker, MarkerKnown: password.known}
	if appPasswordID == 0 {
		return out
	}
	out.AppPassword = c.standing(standingKey{who.AccountID, appPasswordID}, func() standingAnswer {
		holds, err := c.Holds(ctx, who, appPasswordID)
		switch {
		case err != nil:
			c.log.Warn("sessions: an app password could not be checked", "account_id", who.AccountID, "error", err)
			return standingAnswer{}
		case holds:
			return standingAnswer{known: true, holds: AppPasswordHolds}
		}
		return standingAnswer{known: true, holds: AppPasswordGone}
	}).holds
	return out
}

func (c *Classifier) standing(key standingKey, ask func() standingAnswer) standingAnswer {
	c.mu.Lock()
	a, ok := c.standings[key]
	c.mu.Unlock()
	if ok && c.now().Before(a.expires) {
		return a
	}
	a = ask()
	a.expires = c.now().Add(standingRetry)
	if a.known {
		a.expires = c.now().Add(standingTTL)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.standings) >= maxStandings {
		clear(c.standings) // only costs asking again
	}
	c.standings[key] = a
	return a
}
