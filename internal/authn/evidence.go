package authn

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/mailcow"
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

// databaseZones is the most a DATETIME read as UTC can be ahead of the real
// instant.
const databaseZones = 14 * time.Hour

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
	box, boxErr := c.mailbox(ctx, who.Mailbox)

	mac := c.mac(who.AccountID, secret)
	got, err := c.classify(ctx, who, secret, mac)
	if err != nil {
		return Evidence{}, err
	}
	if got.Kind == MailboxPassword && boxErr != nil {
		got = Classification{Reason: "the Mailcow API did not say when the password was last changed: " + boxErr.Error()}
	}
	if got.Kind == Unverifiable {
		c.log.Warn("sign-in: could not tell whether the secret is an app password",
			"account_id", who.AccountID, "reason", got.Reason)
	}
	return Evidence{
		Classification: got, PasswordMarker: string(box.Attributes.PasswordUpdate), RecentPassword: recentPassword(box, who.Since, c.now()),
	}, nil
}

func (c *Classifier) mailbox(ctx context.Context, address string) (mailcow.Mailbox, error) {
	ctx, cancel := context.WithTimeout(ctx, c.listWait)
	defer cancel()
	return c.mailcow.GetMailbox(ctx, address)
}

// creationSlack is the most that setting the first password can take after the
// row of the mailbox was written: one request of Mailcow's does both.
const creationSlack = time.Minute

// recentPassword reports whether the mailbox had another password less than
// RecentPasswordAge ago. The whole rule is here.
//
// Mailcow stamps passwd_update when it creates a mailbox too, but then there is
// no previous password for Dovecot to go on accepting: such a stamp is as old as
// the mailbox itself. The two are compared as they came, since the same clock
// wrote both.
//
// A mailbox deleted and created again under its address did have a previous
// password, the old one's. It shows in Muu having served the address since
// before the mailbox was created. How long before cannot be told to better than
// databaseZones, so one recreated within hours of being added to Muu is missed.
// Unix seconds are never taken for a creation: there is no zone to compare them
// with the creation date in.
func recentPassword(m mailcow.Mailbox, served, now time.Time) bool {
	marker := string(m.Attributes.PasswordUpdate)
	if marker == "" {
		// Mailcow does not keep the password; an identity provider does.
		return false
	}
	if secs, err := strconv.ParseInt(marker, 10, 64); err == nil {
		return now.Sub(time.Unix(secs, 0)) < RecentPasswordAge
	}
	changed, err := databaseTime(marker)
	if err != nil {
		return true
	}
	if created, err := databaseTime(m.Created); err == nil {
		d := changed.Sub(created)
		recreated := !served.IsZero() && created.Sub(served) > databaseZones
		if d >= 0 && d <= creationSlack && !recreated {
			return false
		}
	}
	return now.Sub(changed) < RecentPasswordAge+markerZoneSlack
}

// SameMarker reports whether two password markers are the record of the same
// change. Mailcow may come to write the same instant in another way, and that must
// not pass for a new password in every mailbox at once.
//
// A DATETIME is in a zone nobody says, so against Unix seconds only a whole
// number of quarters of an hour, which is what zones are apart by, is the same.
func SameMarker(a, b string) bool {
	if a == b {
		return true
	}
	at, aUnix, aOK := markerTime(a)
	bt, bUnix, bOK := markerTime(b)
	if !aOK || !bOK {
		return false
	}
	apart := at.Sub(bt).Abs()
	if aUnix == bUnix {
		return apart == 0
	}
	return apart <= databaseZones && apart%(15*time.Minute) == 0
}

// markerTime reads a marker to the second, and says whether it was Unix seconds.
func markerTime(s string) (at time.Time, unix, ok bool) {
	if secs, err := strconv.ParseInt(s, 10, 64); err == nil {
		return time.Unix(secs, 0), true, true
	}
	if at, err := databaseTime(strings.TrimSuffix(strings.Replace(s, "T", " ", 1), "Z")); err == nil {
		return at, false, true
	}
	return time.Time{}, false, false
}

// databaseTime reads a DATETIME as if it were UTC.
func databaseTime(s string) (time.Time, error) {
	s, _, _ = strings.Cut(s, ".")
	return time.Parse(time.DateTime, s)
}
