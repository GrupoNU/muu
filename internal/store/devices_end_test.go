package store_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

func TestEndDevicesByWhatHappened(t *testing.T) {
	s := testStore(t)
	acct, other := newAccount(t, s), newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	signIn := func(accountID int64, marker string, appPassword int64) store.Session {
		t.Helper()
		g := grantFor(t, issuedCode(t, s, accountID, now, func(c *store.OAuthCode) { c.PasswordMarker, c.AppPasswordID = marker, appPassword }), now)
		sess, err := s.ExchangeOAuthCode(ctx, g)
		if err != nil {
			t.Fatal(err)
		}
		return sess
	}
	old, unknown, tied, fresh, foreign := signIn(acct.ID, "one", 0), signIn(acct.ID, "", 0), signIn(acct.ID, "one", 3),
		signIn(acct.ID, "two", 0), signIn(other.ID, "one", 3)
	portal := insertDelegated(t, s, acct.ID, now)
	oldCode := issuedCode(t, s, acct.ID, now, func(c *store.OAuthCode) { c.PasswordMarker = "one" })
	newCode := issuedCode(t, s, acct.ID, now, func(c *store.OAuthCode) { c.PasswordMarker = "two" })
	issuedCode(t, s, acct.ID, now, func(c *store.OAuthCode) { c.PasswordMarker = "four" })
	end := func(f store.DeviceFilter, reason string) []int64 {
		t.Helper()
		ids, err := s.EndDevices(ctx, f, reason, false, "muud", now)
		if err != nil {
			t.Fatal(err)
		}
		slices.Sort(ids)
		return ids
	}
	markers, err := s.DevicePasswordMarkers(ctx, acct.ID)
	slices.Sort(markers)
	if want := []string{"four", "one", "two"}; err != nil || !slices.Equal(markers, want) {
		t.Errorf("markers %v, want %v (%v)", markers, want, err)
	}
	if got := end(store.DeviceFilter{AccountID: acct.ID, AppPasswordID: 3}, session.ReasonAppPasswordRevoked); !slices.Equal(got, []int64{tied.ID}) {
		t.Errorf("by app password: %v", got)
	}
	if got := end(store.DeviceFilter{AccountID: acct.ID, PasswordMarker: "one"}, session.ReasonPasswordChanged); !slices.Equal(got, []int64{old.ID}) {
		t.Errorf("by password: %v, want only the one of that password", got)
	}
	if _, err := s.GetOAuthCode(ctx, oldCode.Hash); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a sign-in half done with the old password: %v", err)
	}
	if _, err := s.GetOAuthCode(ctx, newCode.Hash); err != nil {
		t.Errorf("one with the new: %v", err)
	}
	// One, by its public id, with the order to erase; twice is once.
	id := store.DeviceFilter{ID: session.DeviceID(fresh.PublicID)}
	for i, want := range [][]int64{{fresh.ID}, nil} {
		if got, err := s.EndDevices(ctx, id, session.ReasonAdminRevoked, true, "muuctl", now); err != nil || !slices.Equal(got, want) {
			t.Errorf("time %d: %v %v", i, got, err)
		}
	}
	if _, reason, wipe, _ := tombstone(t, s, fresh.ID); reason != session.ReasonAdminRevoked || !wipe {
		t.Errorf("%q %t", reason, wipe)
	}
	audit, err := s.ListAudit(ctx, acct.Email, 1)
	if err != nil || audit[0].Action != "session.revoke" || audit[0].ActorID != "muuctl" || audit[0].Reason != session.ReasonAdminRevoked ||
		!strings.Contains(audit[0].Note, fresh.PublicID) || !strings.Contains(audit[0].Note, "erase") {
		t.Errorf("%+v %v", audit, err)
	}
	for name, id := range map[string]int64{"of an unknown marker": unknown.ID, "of another mailbox": foreign.ID, "a portal's": portal.ID} {
		if _, _, _, revoked := tombstone(t, s, id); revoked {
			t.Errorf("the session %s was ended", name)
		}
	}
	if _, err := s.EndDevices(ctx, store.DeviceFilter{PasswordMarker: "x"}, "x", false, "x", now); err == nil {
		t.Error("a filter without an account was taken for everybody")
	}
}

// AC 1: the accounts closed by another process.
func TestEndDevicesOfAccountsNotServed(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	disabled, suspended, served := newAccount(t, s), newAccount(t, s), newAccount(t, s)
	ids := map[string]int64{}
	for name, acct := range map[string]store.Account{"disabled": disabled, "suspended": suspended, "served": served} {
		sess, _ := newDevice(t, s, acct.ID, now)
		ids[name] = sess.ID
	}
	if err := s.SetAccountState(ctx, disabled.ID, store.AccountDisabled); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool().Exec(ctx, `UPDATE accounts SET suspended = true, state = 'disabled' WHERE id = $1`, suspended.ID); err != nil {
		t.Fatal(err)
	}
	for f, reason := range map[store.DeviceFilter]string{{Disabled: true}: session.ReasonAccountDisabled, {Suspended: true}: session.ReasonAccountSuspended} {
		if _, err := s.EndDevices(ctx, f, reason, false, "muud", now); err != nil {
			t.Fatal(err)
		}
	}
	for name, want := range map[string]string{"disabled": session.ReasonAccountDisabled, "suspended": session.ReasonAccountSuspended, "served": ""} {
		if _, reason, _, _ := tombstone(t, s, ids[name]); reason != want {
			t.Errorf("%s: ended for %q, want %q", name, reason, want)
		}
	}
}

// AC 1, mutation: filtering by id and not by mailbox.
func TestDevicesOfOneMailbox(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	acct, other := newAccount(t, s), newAccount(t, s)
	first, _ := newDevice(t, s, acct.ID, now)
	second, _ := newDevice(t, s, acct.ID, now.Add(time.Second))
	third, _ := newDevice(t, s, acct.ID, now.Add(2*time.Second))
	foreign, _ := newDevice(t, s, other.ID, now)
	insertDelegated(t, s, acct.ID, now)
	f := store.DeviceFilter{AccountID: acct.ID, ID: session.DeviceID(foreign.PublicID)}
	if ids, err := s.EndDevices(ctx, f, session.ReasonUserRevoked, true, "web", now); err != nil || len(ids) != 0 {
		t.Errorf("ended %v of another mailbox (%v)", ids, err)
	}
	f = store.DeviceFilter{AccountID: acct.ID, ExceptID: session.DeviceID(second.PublicID)}
	ids, err := s.EndDevices(ctx, f, session.ReasonUserRevoked, false, "device", now)
	slices.Sort(ids)
	if err != nil || !slices.Equal(ids, []int64{first.ID, third.ID}) {
		t.Errorf("all but one: %v %v", ids, err)
	}
	var got []string
	lines, err := s.ListDevices(ctx, acct.ID, now)
	for _, l := range lines {
		got = append(got, l.PublicID)
	}
	// The live one first, then the others, and no portal.
	if want := []string{second.PublicID, third.PublicID, first.PublicID}; err != nil || !slices.Equal(got, want) {
		t.Errorf("listed %v, want %v (%v)", got, want, err)
	}
	if _, err := s.ListDevices(ctx, 0, now); err == nil {
		t.Error("no mailbox meant everybody's")
	}
}

// Audit of S6, M-1: the order comes after the end, and the row waits for the phone.
func TestWipeOrderedAfterTheEnd(t *testing.T) {
	s := freshStore(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	acct, other := newAccount(t, s), newAccount(t, s)
	sess, _ := newDevice(t, s, acct.ID, now)
	id := session.DeviceID(sess.PublicID)
	order := func(accountID int64) bool {
		t.Helper()
		there, err := s.OrderWipe(ctx, accountID, id, "web", now)
		if err != nil {
			t.Fatal(err)
		}
		return there
	}
	if order(acct.ID) {
		t.Error("ordered to one that is alive, without ending it")
	}
	if _, err := s.EndDevices(ctx, store.DeviceFilter{AccountID: acct.ID}, session.ReasonPasswordChanged, false, "muud", now); err != nil {
		t.Fatal(err)
	}
	evs, _ := s.PendingRevocations(ctx, 0, 10)
	if len(evs) != 1 {
		t.Fatalf("%+v", evs)
	}
	if err := s.AcknowledgeRevocation(ctx, evs[0], now); err != nil {
		t.Fatal(err)
	}
	if order(other.ID) {
		t.Error("ordered by another mailbox")
	}
	for range 2 { // giving it twice is no error
		if !order(acct.ID) {
			t.Error("the order was not taken")
		}
	}
	if _, reason, wipe, _ := tombstone(t, s, sess.ID); reason != session.ReasonPasswordChanged || !wipe {
		t.Errorf("%q %t", reason, wipe)
	}
	audit, err := s.ListAudit(ctx, acct.Email, 10)
	n := 0
	for _, a := range audit {
		if a.Action == "session.wipe" && a.ActorID == "web" && strings.Contains(a.Note, sess.PublicID) {
			n++
		}
	}
	if err != nil || n != 1 {
		t.Errorf("%d lines in the audit (%v)", n, err)
	}
	if n, _ := s.PurgeSessions(ctx, now.Add(40*24*time.Hour), retention); n != 0 {
		t.Error("purged before the phone could be told")
	}
}

func TestWipeIsDatedOnce(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	wiped, _ := newDevice(t, s, acct.ID, now)
	plain, _ := newDevice(t, s, acct.ID, now)
	if _, err := s.EndDevices(ctx, store.DeviceFilter{ID: session.DeviceID(wiped.PublicID)}, session.ReasonUserRevoked, true, "x", now); err != nil {
		t.Fatal(err)
	}
	for _, id := range []int64{wiped.ID, plain.ID} {
		for _, at := range []time.Time{now, now.Add(time.Hour)} {
			if err := s.MarkWipeSignaled(ctx, id, at); err != nil {
				t.Fatal(err)
			}
		}
	}
	lines, err := s.ListSessions(ctx, acct.ID, now)
	if err != nil || len(lines) != 2 {
		t.Fatalf("%+v %v", lines, err)
	}
	// The live one comes first.
	if l := lines[0]; l.PublicID != plain.PublicID || l.SignaledAt != nil || l.Email != acct.Email || l.DeviceName != "Pixel" || l.ClientName != "Cliente" || l.Over != "" {
		t.Errorf("%+v", l)
	}
	if l := lines[1]; l.SignaledAt == nil || !l.SignaledAt.Equal(now) || !l.Wipe || l.Reason != session.ReasonUserRevoked {
		t.Errorf("%+v", l)
	}
	lines, _ = s.ListSessions(ctx, acct.ID, now.Add(100*24*time.Hour))
	if lines[0].Over != session.ReasonIdleExpired {
		t.Errorf("a hundred days later: %+v", lines[0])
	}
}

// AC 6, mutation: purging with the hook pending.
func TestTombstoneWaitsForHook(t *testing.T) {
	s := freshStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	if at, err := s.ClockTrace(ctx); err != nil || !at.IsZero() {
		t.Errorf("a trace of nobody: %s %v", at, err)
	}
	sess, _ := newDevice(t, s, acct.ID, now)
	if at, err := s.ClockTrace(ctx); err != nil || !at.Equal(now) {
		t.Errorf("the last trace: %s %v", at, err)
	}
	// Audit of S5, b-1: from then on, only a time that was believed counts, and not
	// the one of a sign-in with the clock wrong.
	for _, at := range []time.Time{now.Add(-2 * time.Hour), now.Add(-time.Hour)} {
		if err := s.RecordClock(ctx, at); err != nil {
			t.Fatal(err)
		}
	}
	newDevice(t, s, newAccount(t, s).ID, now.Add(90*24*time.Hour))
	if at, err := s.ClockTrace(ctx); err != nil || !at.Equal(now.Add(-time.Hour)) {
		t.Errorf("the last trace: %s %v", at, err)
	}
	if _, err := s.EndDevices(ctx, store.DeviceFilter{AccountID: acct.ID}, session.ReasonAdminRevoked, false, "x", now); err != nil {
		t.Fatal(err)
	}
	later := now.Add(365 * 24 * time.Hour)
	if n, err := s.PurgeSessions(ctx, later, retention); err != nil || n != 0 {
		t.Errorf("purged %d before anybody was told (%v)", n, err)
	}
	evs, err := s.PendingRevocations(ctx, 0, 10)
	if err != nil || len(evs) != 1 || evs[0].SessionID != sess.ID {
		t.Fatalf("%+v %v", evs, err)
	}
	if err := s.AcknowledgeRevocation(ctx, evs[0], now); err != nil {
		t.Fatal(err)
	}
	// And for as long as the operator says.
	if n, _ := s.PurgeSessions(ctx, now.Add(9*24*time.Hour), store.SessionRetention{Tombstone: 10 * 24 * time.Hour}); n != 0 {
		t.Error("purged before its time")
	}
	if n, _ := s.PurgeSessions(ctx, now.Add(11*24*time.Hour), store.SessionRetention{Tombstone: 10 * 24 * time.Hour}); n != 1 {
		t.Error("kept after its time")
	}
}

// AC 7, mutation: reading expires_at. A phone in a pocket has an expired access
// token most of the time, and is still signed in; one that ran out is not, before
// any sweep has said so.
func TestLivenessIgnoresAccessTokenExpiry(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	now := time.Now().UTC()
	sess, g := newDevice(t, s, acct.ID, now)
	at := now
	dir := store.SessionDirectory{Store: s, Now: func() time.Time { return at }}
	for _, tc := range []struct {
		after time.Duration
		want  bool
	}{{0, true}, {g.ExpiresAt.Sub(now) + time.Minute, true}, {g.IdleExpiresAt.Sub(now), false}} {
		at = now.Add(tc.after)
		if got, err := dir.ActiveDevice(context.Background(), sess.ID); err != nil || got != tc.want {
			t.Errorf("after %s: %t %v", tc.after, got, err)
		}
	}
}

func TestCountSessions(t *testing.T) {
	s := freshStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	newDevice(t, s, acct.ID, now)
	over, _ := newDevice(t, s, acct.ID, now)
	insertDelegated(t, s, acct.ID, now)
	if _, err := s.EndDevices(ctx, store.DeviceFilter{ID: session.DeviceID(over.PublicID)}, session.ReasonUserRevoked, false, "x", now); err != nil {
		t.Fatal(err)
	}
	if got, err := s.CountSessions(ctx, now); err != nil || got != (store.SessionCounts{Delegated: 1, Device: 1, HookPending: 1}) {
		t.Errorf("%+v %v", got, err)
	}
	if got, _ := s.CountSessions(ctx, now.Add(400*24*time.Hour)); got.Delegated != 0 || got.Device != 0 {
		t.Errorf("a year later: %+v", got)
	}
}
