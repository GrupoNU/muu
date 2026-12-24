package authn

import (
	"context"
	"crypto/rand"
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/mailcow"
)

func (fx *fixture) examine(t *testing.T, secret string) Evidence {
	t.Helper()
	ev, err := fx.c.Examine(context.Background(), subject, secret)
	if err != nil {
		t.Fatal(err)
	}
	return ev
}

func TestExamineAsksTheAPIEveryTime(t *testing.T) {
	t.Parallel()
	fx := newFixture(t)
	secret := rand.Text()
	fx.mc.marker = "2026-01-02 03:04:05"

	ev := fx.examine(t, secret)
	if ev.Kind != MailboxPassword || ev.PasswordMarker != fx.mc.marker || ev.RecentPassword {
		t.Fatalf("%+v", ev)
	}
	// Classify keeps an answer for a minute. This must not use it: the app
	// password created a second ago is exactly what somebody types here.
	if got := fx.classify(t, secret); got.Kind != MailboxPassword {
		t.Fatalf("%+v", got)
	}
	fx.mc.set(row(t, 9, bcryptHash(t, secret), allThree))
	if ev := fx.examine(t, secret); ev.Kind != AppPassword || ev.AppPasswordID != 9 || !ev.Sufficient {
		t.Fatalf("a new app password passed for something else: %+v", ev)
	}
}

func TestExamineNeedsTheMarker(t *testing.T) {
	t.Parallel()
	secret := rand.Text()
	fx := newFixture(t, row(t, 9, bcryptHash(t, secret), allThree))
	fx.mc.markerErr = errors.New("down")

	if ev := fx.examine(t, rand.Text()); ev.Kind != Unverifiable || ev.Reason == "" {
		t.Errorf("a mailbox password whose last change is unknown: %+v", ev)
	}
	// An app password is known by its hash; the marker adds nothing to that.
	if ev := fx.examine(t, secret); ev.Kind != AppPassword || !ev.Sufficient {
		t.Errorf("%+v", ev)
	}
}

func TestRecentPassword(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	unix := func(ago time.Duration) string { return strconv.FormatInt(now.Add(-ago).Unix(), 10) }
	datetime := func(ago time.Duration) string { return now.Add(-ago).Format(time.DateTime) }
	const day = 24 * time.Hour
	for _, tc := range []struct {
		name, marker string
		want         bool
	}{
		{"an identity provider keeps the password", "", false},
		{"a minute ago", datetime(time.Minute), true},
		{"six days ago", datetime(6 * day), true},
		{"eight days ago", datetime(8 * day), false},
		{"with fractions", datetime(8*day) + ".123456", false},
		// Written in a zone behind UTC it can be hours younger than it reads.
		{"seven days and a few hours ago", datetime(7*day + 5*time.Hour), true},
		{"seven days and a half ago", datetime(7*day + 13*time.Hour), false},
		{"in a zone ahead of UTC", datetime(-3 * time.Hour), true},
		{"seconds, six days ago", unix(6 * day), true},
		{"seconds, eight days ago", unix(8 * day), false},
		{"a form nobody knows", "last Tuesday", true},
	} {
		var m mailcow.Mailbox
		m.Attributes.PasswordUpdate = mailcow.FlexText(tc.marker)
		// Whatever a creation date far from the change says, or none at all.
		for _, m.Created = range []string{"", "2020-01-01 00:00:00"} {
			if got := recentPassword(m, time.Time{}, now); got != tc.want {
				t.Errorf("%s (%q): recent = %t, want %t", tc.name, tc.marker, got, tc.want)
			}
		}
	}
}

// A password that is as old as its mailbox replaced none. The pairs have the
// shape a Mailcow 2026-12a gives: two DATETIMEs of the same zone, equal to the
// second in every mailbox whose password was never changed.
func TestSameMarker(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		a, b string
		want bool
	}{
		{"2026-12-01 10:00:00", "2026-12-01 10:00:00", true},
		{"2026-12-01 10:00:00", "2026-12-01 10:00:00.000000", true},
		{"2026-12-01 10:00:00", "2026-12-01T10:00:00Z", true},
		{"2026-12-01 10:00:00", "2026-12-01 10:00:01", false},
		{"2026-12-01 10:00:00", "2026-12-01 13:00:00", false},
		{"2026-12-01 10:00:00", "1796119200", true}, // the same second
		{"2026-12-01 07:00:00", "1796119200", true}, // three zones away
		{"2026-12-01 07:00:01", "1796119200", false},
		{"2026-12-02 10:00:00", "1796119200", false},
		{"1796119200", "1796122800", false},
		{"what is this", "2026-12-01 10:00:00", false},
		{"what is this", "what is this", true},
		{"", "2026-12-01 10:00:00", false},
	} {
		if got := SameMarker(tc.a, tc.b); got != tc.want {
			t.Errorf("%q and %q: %t", tc.a, tc.b, got)
		}
		if got := SameMarker(tc.b, tc.a); got != tc.want {
			t.Errorf("%q and %q: %t", tc.b, tc.a, got)
		}
	}
}

func TestFirstPasswordIsNotAChange(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, created, changed string
		want                   bool
	}{
		{"set at creation", "2026-12-23 08:00:00", "2026-12-23 08:00:00", false},
		{"set seconds later, by the same request", "2026-12-23 08:00:00", "2026-12-23 08:00:03", false},
		{"in the zone of another continent", "2026-12-24 01:00:00", "2026-12-24 01:00:01", false},
		{"changed the same morning", "2026-12-23 08:00:00", "2026-12-23 08:02:00", true},
		{"before the mailbox existed", "2026-12-23 08:00:00", "2026-12-23 07:59:59", true},
		{"no creation date", "", "2026-12-23 08:00:00", true},
		{"a creation date nobody can read", "yesterday", "2026-12-23 08:00:00", true},
	} {
		m := mailcow.Mailbox{Created: tc.created}
		m.Attributes.PasswordUpdate = mailcow.FlexText(tc.changed)
		if got := recentPassword(m, time.Time{}, now); got != tc.want {
			t.Errorf("%s: recent = %t, want %t", tc.name, got, tc.want)
		}
	}
}

// A mailbox created again under its address had a password before: the old one's.
func TestRecreatedMailboxHadAPassword(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	m := mailcow.Mailbox{Created: "2026-12-22 09:30:00"}
	m.Attributes.PasswordUpdate = "2026-12-22 09:30:00"
	created := time.Date(2026, 12, 22, 9, 30, 0, 0, time.UTC)
	for _, tc := range []struct {
		name   string
		served time.Time
		want   bool
	}{
		{"served for a month before it existed", created.AddDate(0, -1, 0), true},
		{"served since the day before", created.Add(-25 * time.Hour), true},
		{"added to Muu a minute later", created.Add(time.Minute), false},
		{"the same, with Mailcow in the zone farthest ahead", created.Add(time.Minute - databaseZones), false},
		{"nobody knows since when", time.Time{}, false},
	} {
		if got := recentPassword(m, tc.served, now); got != tc.want {
			t.Errorf("%s: recent = %t, want %t", tc.name, got, tc.want)
		}
	}
	// Seconds since 1970 are in no zone, so they cannot be set against created.
	m.Attributes.PasswordUpdate = mailcow.FlexText(strconv.FormatInt(created.Unix(), 10))
	if !recentPassword(m, created.Add(time.Minute), now) {
		t.Error("Unix seconds were taken for a creation")
	}
}
