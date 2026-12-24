package authn

import (
	"context"
	"strconv"
	"strings"
	"time"
)

// Evidence is what the Mailcow API says, at one moment, about a secret and the
// mailbox it was typed for: the middle step of an app's sign-in, between its
// two LOGINs (docs/specs/L2-device-sessions.md §5.19, "Regla de S2").
type Evidence struct {
	Classification

	// PasswordMarker is Mailcow's own record of the last change of the mailbox
	// password, verbatim. A session keeps it, to be closed when it changes, so
	// it is read here and not when the session is made: a change in between
	// would be written down as already known.
	PasswordMarker string
	// RecentPassword reports that the password changed less than
	// RecentPasswordAge ago, or that the marker cannot be read. Dovecot may
	// then still be accepting the previous one.
	RecentPassword bool
}

// RecentPasswordAge is how long after a change of the mailbox password a
// sign-in gives only a limited session.
const RecentPasswordAge = 7 * 24 * time.Hour

// markerZoneSlack is the most a DATETIME read as UTC can be behind the real
// instant: Mailcow writes it in the zone its database runs in, and does not
// say which.
const markerZoneSlack = 12 * time.Hour

// Examine is Classify without the answer kept from a minute ago: everything in
// it was asked of the API now. It fails only with ErrBusy; anything else that
// went wrong is Unverifiable.
func (c *Classifier) Examine(ctx context.Context, who Subject, secret string) (Evidence, error) {
	ctx = context.WithoutCancel(ctx)

	// First, so that a change during the listing leaves the older marker.
	marker, markerErr := c.passwordMarker(ctx, who.Mailbox)

	mac := c.mac(who.AccountID, secret)
	got, err := c.classify(ctx, who, secret, mac)
	if err != nil {
		return Evidence{}, err
	}
	if got.Kind == MailboxPassword && markerErr != nil {
		got = Classification{Reason: "the Mailcow API did not say when the password was last changed: " + markerErr.Error()}
	}
	if got.Kind == Unverifiable {
		c.log.Warn("sign-in: could not tell whether the secret is an app password",
			"account_id", who.AccountID, "reason", got.Reason)
	}
	return Evidence{Classification: got, PasswordMarker: marker, RecentPassword: recent(marker, c.now())}, nil
}

func (c *Classifier) passwordMarker(ctx context.Context, mailbox string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, c.listWait)
	defer cancel()
	m, err := c.mailcow.GetMailbox(ctx, mailbox)
	if err != nil {
		return "", err
	}
	return string(m.Attributes.PasswordUpdate), nil
}

// recent reads a marker. None at all means Mailcow does not keep the password
// (an identity provider does), and then there is no change to be recent.
func recent(marker string, now time.Time) bool {
	if marker == "" {
		return false
	}
	if secs, err := strconv.ParseInt(marker, 10, 64); err == nil {
		return now.Sub(time.Unix(secs, 0)) < RecentPasswordAge
	}
	datetime, _, _ := strings.Cut(marker, ".")
	at, err := time.Parse(time.DateTime, datetime)
	if err != nil {
		return true
	}
	return now.Sub(at) < RecentPasswordAge+markerZoneSlack
}
