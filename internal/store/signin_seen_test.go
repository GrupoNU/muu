package store_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

func TestSigninSeenRoundTripRenewPurge(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	acct, other := newAccount(t, s), newAccount(t, s)
	now := time.Now().UTC().Truncate(time.Microsecond)
	mac := hashOf(t)

	row := store.SigninSeen{AccountID: acct.ID, SecretMAC: mac, AppPasswordID: 7, Sufficient: true, LastSeenAt: now.Add(-48 * time.Hour)}
	if err := s.RecordSigninSeen(ctx, row); err != nil {
		t.Fatal(err)
	}
	got, err := s.LookupSigninSeen(ctx, acct.ID, mac, now.Add(-72*time.Hour))
	if err != nil || got.AppPasswordID != 7 || !got.Sufficient || got.UnlistedSince != nil ||
		!got.FirstSeenAt.Equal(row.LastSeenAt) || !got.LastSeenAt.Equal(row.LastSeenAt) {
		t.Fatalf("lookup = %+v, %v", got, err)
	}
	// Too old for the caller's horizon, and never another account's.
	if _, err := s.LookupSigninSeen(ctx, acct.ID, mac, now.Add(-time.Hour)); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("an expired row was returned: %v", err)
	}
	if _, err := s.LookupSigninSeen(ctx, other.ID, mac, now.Add(-72*time.Hour)); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("another account's row was returned: %v", err)
	}

	// Typed again and not in the list: renewed, dated once, and what it could
	// do is not touched.
	left := now.Add(-3 * time.Hour)
	for i, at := range []time.Time{left, now.Add(-2 * time.Hour), now.Add(-90 * time.Minute)} {
		if err := s.TouchSigninSeen(ctx, acct.ID, mac, at, i < 2); err != nil {
			t.Fatal(err)
		}
	}
	got, err = s.LookupSigninSeen(ctx, acct.ID, mac, time.Time{})
	if err != nil || !got.Sufficient || got.UnlistedSince == nil || !got.UnlistedSince.Equal(left) ||
		!got.LastSeenAt.Equal(now.Add(-90*time.Minute)) {
		t.Fatalf("after two absences: %+v, %v", got, err)
	}

	// Found again: the verdict is replaced and the absence forgotten.
	row.LastSeenAt, row.Sufficient = now, false
	if err := s.RecordSigninSeen(ctx, row); err != nil {
		t.Fatal(err)
	}
	if got, err := s.LookupSigninSeen(ctx, acct.ID, mac, time.Time{}); err != nil || got.UnlistedSince != nil ||
		!got.FirstSeenAt.Equal(now.Add(-48*time.Hour)) {
		t.Errorf("after being found again: %+v, %v", got, err)
	}
	stale := hashOf(t)
	if err := s.RecordSigninSeen(ctx, store.SigninSeen{AccountID: acct.ID, SecretMAC: stale, AppPasswordID: 8, LastSeenAt: now.Add(-800 * time.Hour)}); err != nil {
		t.Fatal(err)
	}
	if n, err := s.PurgeSigninSeen(ctx, now.Add(-720*time.Hour)); err != nil || n < 1 {
		t.Fatalf("purge = %d, %v", n, err)
	}
	if _, err := s.LookupSigninSeen(ctx, acct.ID, stale, time.Time{}); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the purge left an expired row: %v", err)
	}
	if got, err := s.LookupSigninSeen(ctx, acct.ID, mac, now.Add(-time.Hour)); err != nil || got.Sufficient {
		t.Errorf("the purge or the renewal lost the live row: %+v %v", got, err)
	}
}

func TestSigninSeenDiesWithTheAccount(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	acct := newAccount(t, s)
	mac := hashOf(t)
	if err := s.RecordSigninSeen(ctx, store.SigninSeen{AccountID: acct.ID, SecretMAC: mac, AppPasswordID: 7, LastSeenAt: time.Now()}); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteAccount(ctx, acct.ID, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := s.LookupSigninSeen(ctx, acct.ID, mac, time.Time{}); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the row outlived its account: %v", err)
	}
}

func TestForgetSigninSeenIsPerAccount(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	acct, other := newAccount(t, s), newAccount(t, s)
	mac := hashOf(t)
	for _, id := range []int64{acct.ID, other.ID} {
		if err := s.RecordSigninSeen(ctx, store.SigninSeen{AccountID: id, SecretMAC: mac, AppPasswordID: 7, LastSeenAt: time.Now()}); err != nil {
			t.Fatal(err)
		}
	}
	rows, err := s.ForgetSigninSeen(ctx, acct.ID)
	if err != nil || len(rows) != 1 || rows[0].AppPasswordID != 7 {
		t.Fatalf("forgot %+v, %v", rows, err)
	}
	if _, err := s.LookupSigninSeen(ctx, acct.ID, mac, time.Time{}); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("still remembered: %v", err)
	}
	if _, err := s.LookupSigninSeen(ctx, other.ID, mac, time.Time{}); err != nil {
		t.Errorf("another account was forgotten too: %v", err)
	}
}

// A sign-in is live while any session of its chain is.
func TestDelegatedSignInLive(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	acct := newAccount(t, s)
	const issuer = "https://id.example.test"
	now := time.Now().UTC().Truncate(time.Microsecond)
	absolute := now.Add(24 * time.Hour)
	var ids []int64
	for _, expires := range []time.Duration{time.Minute, time.Hour} { // the renewed row, then its renewal
		sess, err := s.CreateDelegatedSession(ctx, store.Session{
			TokenHash: hashOf(t), AccountID: acct.ID, Issuer: issuer, CreatedAt: now,
			ExpiresAt: now.Add(expires), AbsoluteExpiresAt: absolute,
		})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, sess.ID)
	}
	live := func(iss string, abs, at time.Time) bool {
		ok, err := s.DelegatedSignInLive(ctx, acct.ID, iss, abs, at)
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}
	if !live(issuer, absolute, now.Add(30*time.Minute)) {
		t.Error("the renewal does not keep the sign-in alive")
	}
	if live(issuer, absolute, now.Add(2*time.Hour)) || live("https://other.example.test", absolute, now) || live(issuer, absolute.Add(time.Second), now) {
		t.Error("a sign-in that expired, or is another one, reads as live")
	}
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{ID: ids[1]}, session.ReasonUserSignedOut, false, now); err != nil {
		t.Fatal(err)
	}
	if live(issuer, absolute, now.Add(30*time.Minute)) {
		t.Error("a revoked sign-in reads as live")
	}
}
