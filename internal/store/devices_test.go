package store_test

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// newDevice is a session as the exchange of a code leaves it.
func newDevice(t *testing.T, s *store.Store, accountID int64, now time.Time) (store.Session, store.DeviceGrant) {
	t.Helper()
	g := grantFor(t, issuedCode(t, s, accountID, now, nil), now)
	sess, err := s.ExchangeOAuthCode(context.Background(), g)
	if err != nil {
		t.Fatal(err)
	}
	return sess, g
}

func advance(t *testing.T, d store.Device, now time.Time) store.DeviceChange {
	t.Helper()
	return store.DeviceChange{
		Rotation:  store.Rotation{Generation: d.Rotation.Generation + 1, Streak: 1},
		TokenHash: hashOf(t), ExpiresAt: now.Add(time.Hour), KeepNewest: true, IdleExpiresAt: now.Add(store.DefaultDeviceIdle),
	}
}

func TestUpdateDeviceWritesTheRotation(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	sess, g := newDevice(t, s, acct.ID, now)

	later := now.Add(20 * time.Minute)
	var first store.DeviceChange
	if err := s.UpdateDevice(ctx, g.ID, later, func(d store.Device) (store.DeviceChange, error) {
		if d.ID != sess.ID || d.Account.Email != acct.Email || string(d.SealedKey) != "sealed" || len(d.ClientHash) != 32 ||
			d.Rotation != (store.Rotation{}) || !bytes.Equal(d.TokenHash, g.TokenHash) {
			t.Errorf("%+v", d)
		}
		first = advance(t, d, later)
		first.Trusted = true
		return first, nil
	}); err != nil {
		t.Fatal(err)
	}
	look := func(hash []byte) store.Session {
		t.Helper()
		got, err := s.GetDeviceSession(ctx, hash)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got := look(first.TokenHash); got.Previous || !got.Unconfirmed || !got.ExpiresAt.Equal(first.ExpiresAt) ||
		!got.IdleExpiresAt.Equal(first.IdleExpiresAt) || got.TrustedAt == nil || !got.TrustedAt.Equal(later) {
		t.Errorf("by the new token: %+v", got)
	}
	if got := look(g.TokenHash); !got.Previous || got.ID != sess.ID || !bytes.Equal(got.TokenHash, g.TokenHash) || !got.ExpiresAt.Equal(g.ExpiresAt) {
		t.Errorf("by the one before: %+v", got)
	}

	// Repeating the answer: the newest stops, the one before does not.
	second := first
	second.TokenHash, second.KeepNewest = hashOf(t), false
	second.Rotation.Retried = true
	if err := s.UpdateDevice(ctx, g.ID, later, func(d store.Device) (store.DeviceChange, error) {
		if d.Rotation != first.Rotation {
			t.Errorf("%+v, want %+v", d.Rotation, first.Rotation)
		}
		return second, nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetDeviceSession(ctx, first.TokenHash); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the token of the lost answer: %v", err)
	}
	if ok, err := s.ConfirmDevice(ctx, first.TokenHash, later, later.Add(time.Minute), later.Add(store.DefaultDeviceIdle)); ok || err != nil {
		t.Errorf("confirming with it: %t %v", ok, err)
	}
	if got := look(g.TokenHash); !got.ExpiresAt.Equal(g.ExpiresAt) || !got.Unconfirmed {
		t.Errorf("the one before: %+v", got)
	}

	// The one before being used says nothing about the newest.
	if ok, err := s.ConfirmDevice(ctx, g.TokenHash, later, later.Add(time.Minute), later.Add(store.DefaultDeviceIdle)); !ok || err != nil {
		t.Errorf("asking about the one before: %t %v", ok, err)
	}
	if got := look(g.TokenHash); !got.ExpiresAt.Equal(g.ExpiresAt) || !got.Unconfirmed {
		t.Errorf("the one before confirmed the newest: %+v", got)
	}

	// In use: a minute for the one before, and never more than it had.
	for _, until := range []time.Duration{time.Minute, 2 * time.Minute} {
		if ok, err := s.ConfirmDevice(ctx, second.TokenHash, later, later.Add(until), later.Add(store.DefaultDeviceIdle)); !ok || err != nil {
			t.Errorf("confirming: %t %v", ok, err)
		}
	}
	if got := look(g.TokenHash); got.Unconfirmed || !got.ExpiresAt.Equal(later.Add(time.Minute)) {
		t.Errorf("after confirming: %+v", got)
	}
	// A request that looked the newest token up just before a refresh made it the
	// one before.
	if ok, err := s.ConfirmDevice(ctx, g.TokenHash, later, later.Add(time.Minute), later.Add(store.DefaultDeviceIdle)); !ok || err != nil {
		t.Errorf("the one before, still good: %t %v", ok, err)
	}

	// The trust, once given, keeps its date.
	third := advance(t, store.Device{Rotation: second.Rotation}, later)
	third.Trusted = true
	if err := s.UpdateDevice(ctx, g.ID, later.Add(time.Hour), func(store.Device) (store.DeviceChange, error) { return third, nil }); err != nil {
		t.Fatal(err)
	}
	if got := look(third.TokenHash); !got.TrustedAt.Equal(later) {
		t.Errorf("trusted since %s", got.TrustedAt)
	}
}

func TestUpdateDeviceOrNothing(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	sess, g := newDevice(t, s, acct.ID, now)
	no := errors.New("no")
	if err := s.UpdateDevice(ctx, g.ID, now, func(d store.Device) (store.DeviceChange, error) { return advance(t, d, now), no }); !errors.Is(err, no) {
		t.Errorf("%v", err)
	}
	// Something the row does not accept, after the decision.
	if err := s.UpdateDevice(ctx, g.ID, now, func(d store.Device) (store.DeviceChange, error) {
		c := advance(t, d, now)
		c.TokenHash = nil
		return c, nil
	}); err == nil {
		t.Error("a session without a token was written")
	}
	if got, err := s.GetDeviceSession(ctx, g.TokenHash); err != nil || got.Previous || !got.ExpiresAt.Equal(g.ExpiresAt) {
		t.Errorf("%+v %v", got, err)
	}
	unknown, _ := store.NewDeviceID()
	if err := s.UpdateDevice(ctx, unknown, now, func(store.Device) (store.DeviceChange, error) { return store.DeviceChange{}, nil }); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("nobody's session: %v", err)
	}

	// Ending it, with the line an operator reads.
	if err := s.UpdateDevice(ctx, g.ID, now, func(store.Device) (store.DeviceChange, error) {
		return store.DeviceChange{Revoke: session.ReasonRefreshReuse, Evidence: "a replaced token came back"}, nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, reason, wipe, revoked := tombstone(t, s, sess.ID); !revoked || wipe || reason != session.ReasonRefreshReuse {
		t.Errorf("revoked %t for %q, wipe %t", revoked, reason, wipe)
	}
	audit, err := s.ListAudit(ctx, acct.Email, 10)
	if err != nil || len(audit) != 2 || audit[0].Action != "session.reuse_detected" || audit[0].Reason != session.ReasonRefreshReuse ||
		!strings.Contains(audit[0].Note, "a replaced token came back") {
		t.Errorf("%+v %v", audit, err)
	}
	if ok, err := s.ConfirmDevice(ctx, g.TokenHash, now, now, now); ok || err != nil {
		t.Errorf("a token of a session that is over: %t %v", ok, err)
	}
	// And it stays over, whatever is decided later.
	if err := s.UpdateDevice(ctx, g.ID, now, func(d store.Device) (store.DeviceChange, error) { return advance(t, d, now), nil }); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("refreshing it: %v", err)
	}
}

// S4, AC 2. Mutation: dropping FOR UPDATE. Each of many decisions at once sees
// what the one before it wrote.
func TestConcurrentRefreshSingleGeneration(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	now := time.Now().UTC()
	_, g := newDevice(t, s, acct.ID, now)
	const n = 6
	start := make(chan struct{})
	var mu sync.Mutex
	seen := map[uint32]int{}
	var wg sync.WaitGroup
	for range n {
		wg.Go(func() {
			<-start
			if err := s.UpdateDevice(context.Background(), g.ID, now, func(d store.Device) (store.DeviceChange, error) {
				mu.Lock()
				seen[d.Rotation.Generation]++
				mu.Unlock()
				time.Sleep(10 * time.Millisecond) // for the others to arrive
				return advance(t, d, now), nil
			}); err != nil {
				t.Error(err)
			}
		})
	}
	close(start)
	wg.Wait()
	for generation := range uint32(n) {
		if seen[generation] != 1 {
			t.Errorf("generation %d was decided %d times: %v", generation, seen[generation], seen)
		}
	}
}

// A suspension that arrives during a refresh finds the session, and ends it.
func TestSuspensionDuringARefresh(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	_, g := newDevice(t, s, acct.ID, now)
	inside, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	var c store.DeviceChange
	go func() {
		done <- s.UpdateDevice(ctx, g.ID, now, func(d store.Device) (store.DeviceChange, error) {
			close(inside)
			<-release
			c = advance(t, d, now)
			return c, nil
		})
	}()
	<-inside
	revoked := make(chan error, 1)
	go func() {
		_, err := s.RevokeSessions(ctx, store.SessionFilter{AccountID: acct.ID}, session.ReasonAccountSuspended, false, now)
		revoked <- err
	}()
	time.Sleep(50 * time.Millisecond)
	close(release)
	if err := errors.Join(<-done, <-revoked); err != nil {
		t.Fatal(err)
	}
	if got, err := s.GetDeviceSession(ctx, c.TokenHash); err != nil || got.RevokedAt == nil {
		t.Errorf("the refreshed session outlived the suspension: %+v %v", got, err)
	}
}

func TestResealDeviceKeys(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	one, _ := newDevice(t, s, acct.ID, now)
	two, _ := newDevice(t, s, acct.ID, now)
	over, _ := newDevice(t, s, acct.ID, now)
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{ID: over.ID}, session.ReasonUserRevoked, false, now); err != nil {
		t.Fatal(err)
	}
	keys, err := s.SealedDeviceKeys(ctx, one.ID-1, 100)
	if err != nil || len(keys) != 3 || keys[0].PublicID != one.PublicID || string(keys[0].Sealed) != "sealed" || keys[1].SessionID != two.ID ||
		keys[2].SessionID != over.ID { // which may still have to be told to erase its mail
		t.Fatalf("%+v %v", keys, err)
	}
	if page, err := s.SealedDeviceKeys(ctx, one.ID, 1); err != nil || len(page) != 1 || page[0].SessionID != two.ID {
		t.Errorf("the second page: %+v %v", page, err)
	}
	if err := errors.Join(
		s.ResealDeviceKey(ctx, one.ID, []byte("sealed"), []byte("anew")),
		s.ResealDeviceKey(ctx, two.ID, []byte("not what it holds"), []byte("anew")),
	); err != nil {
		t.Fatal(err)
	}
	keys, _ = s.SealedDeviceKeys(ctx, one.ID-1, 100)
	if string(keys[0].Sealed) != "anew" || string(keys[1].Sealed) != "sealed" {
		t.Errorf("%s %s", keys[0].Sealed, keys[1].Sealed)
	}
}

// Audit of S4, b-3: a sign-in given up half way does not hold a place for 90
// days. The first use is what makes it a session, and only the first.
func TestFirstUseMakesTheSessionLast(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	_, used := newDevice(t, s, acct.ID, now)
	newDevice(t, s, acct.ID, now) // never used
	long := now.Add(90 * 24 * time.Hour)
	for _, until := range []time.Time{long, long.Add(time.Hour)} {
		if ok, err := s.ConfirmDevice(ctx, used.TokenHash, now, now, until); !ok || err != nil {
			t.Fatalf("%t %v", ok, err)
		}
	}
	if got, err := s.GetDeviceSession(ctx, used.TokenHash); err != nil || !got.IdleExpiresAt.Equal(long) {
		t.Errorf("until %s, want %s (%v)", got.IdleExpiresAt, long, err)
	}
	for at, want := range map[time.Time]int{now.Add(23 * time.Hour): 2, now.Add(25 * time.Hour): 1} {
		if n, err := s.CountLiveDevices(ctx, acct.ID, at); err != nil || n != want {
			t.Errorf("at %s: %d devices, want %d (%v)", at, n, want, err)
		}
	}
}
