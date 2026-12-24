package store_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// Tests for the session rows (migrations 0013 and 0018), against a real
// PostgreSQL. Policy — TTLs, grace, skew — is the HTTP layer's and is tested
// there against a fake store; here the questions are the SQL's: does a hash
// find its row, does an issuer-scoped revoke leave the other issuer alone,
// does the jti insert refuse a second presentation.

func hashOf(t *testing.T) []byte {
	t.Helper()
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	return sum[:]
}

func TestDelegatedSessionRoundTrip(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)

	hash := hashOf(t)
	created, err := s.CreateDelegatedSession(ctx, store.Session{
		TokenHash:         hash,
		AccountID:         acct.ID,
		Issuer:            "https://id.example.test",
		CreatedAt:         now,
		ExpiresAt:         now.Add(12 * time.Hour),
		AbsoluteExpiresAt: now.Add(168 * time.Hour),
	})
	if err != nil {
		t.Fatalf("CreateDelegatedSession: %v", err)
	}
	if created.ID == 0 || created.AccountID != acct.ID || created.RevokedAt != nil {
		t.Fatalf("created = %+v", created)
	}

	got, err := s.GetDelegatedSession(ctx, hash)
	if err != nil {
		t.Fatalf("GetDelegatedSession: %v", err)
	}
	if got.ID != created.ID || !got.ExpiresAt.Equal(now.Add(12*time.Hour)) {
		t.Fatalf("got = %+v, want id %d", got, created.ID)
	}

	if _, err := s.GetDelegatedSession(ctx, hashOf(t)); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("unknown hash: err = %v, want ErrNotFound", err)
	}

	// A renewal leaves the old token a grace, and last-seen records use.
	renewed, err := s.RenewDelegatedSession(ctx, created.ID, renewalOf(t, created), now.Add(time.Minute))
	if err != nil || renewed.ID == created.ID || renewed.PublicID == created.PublicID || renewed.Issuer != created.Issuer {
		t.Fatalf("RenewDelegatedSession = %+v, %v", renewed, err)
	}
	if err := s.TouchSession(ctx, created.ID, now); err != nil {
		t.Fatalf("TouchSession: %v", err)
	}
	got, _ = s.GetDelegatedSession(ctx, hash)
	if !got.ExpiresAt.Equal(now.Add(time.Minute)) || got.LastSeenAt == nil {
		t.Fatalf("after expiry+touch = %+v", got)
	}

	// Revocation is idempotent.
	for range 2 {
		if _, err := s.RevokeSessions(ctx, store.SessionFilter{ID: created.ID}, session.ReasonUserSignedOut, false, now); err != nil {
			t.Fatalf("RevokeSessions: %v", err)
		}
	}
	got, _ = s.GetDelegatedSession(ctx, hash)
	if got.RevokedAt == nil {
		t.Fatal("session not revoked")
	}
	// The grace only ever shortens.
	last := renewalOf(t, renewed)
	if _, err := s.RenewDelegatedSession(ctx, renewed.ID, last, now.Add(48*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.GetDelegatedSession(ctx, renewed.TokenHash); !got.ExpiresAt.Equal(renewed.ExpiresAt) {
		t.Errorf("a renewal extended the old token to %s", got.ExpiresAt)
	}
	// A revoked session is not renewed, and nothing is left behind.
	orphan := renewalOf(t, created)
	if _, err := s.RenewDelegatedSession(ctx, created.ID, orphan, now.Add(time.Minute)); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("renewing a revoked session: err = %v, want ErrNotFound", err)
	}
	if _, err := s.GetDelegatedSession(ctx, orphan.TokenHash); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the refused renewal created a session: %v", err)
	}
}

func TestDelegatedSessionRevokeByIssuerLeavesOtherIssuerAlone(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	other := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()

	mk := func(accountID int64, issuer string) {
		t.Helper()
		_, err := s.CreateDelegatedSession(ctx, store.Session{
			TokenHash: hashOf(t), AccountID: accountID, Issuer: issuer,
			CreatedAt: now, ExpiresAt: now.Add(time.Hour), AbsoluteExpiresAt: now.Add(2 * time.Hour),
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	mk(acct.ID, "https://a.example.test")
	mk(acct.ID, "https://a.example.test")
	mk(acct.ID, "https://b.example.test")
	mk(other.ID, "https://a.example.test")

	before, err := s.CountActiveDelegatedSessions(ctx, now)
	if err != nil {
		t.Fatal(err)
	}

	viaA := store.SessionFilter{AccountID: acct.ID, Issuer: "https://a.example.test"}
	n, err := s.RevokeSessions(ctx, viaA, session.ReasonUserSignedOut, false, now)
	if err != nil {
		t.Fatalf("RevokeSessions: %v", err)
	}
	if n != 2 {
		t.Fatalf("revoked %d sessions, want 2 (issuer a of this account only)", n)
	}
	// Idempotent: nothing left to revoke for that pair.
	if n, _ := s.RevokeSessions(ctx, viaA, session.ReasonUserSignedOut, false, now); n != 0 {
		t.Fatalf("second revoke = %d, want 0", n)
	}

	after, _ := s.CountActiveDelegatedSessions(ctx, now)
	if before-after != 2 {
		t.Fatalf("active count moved by %d, want 2", before-after)
	}

	// The account-wide revoke takes the remaining one of THIS account, not the
	// other account's.
	if n, _ := s.RevokeSessions(ctx, store.SessionFilter{AccountID: acct.ID}, session.ReasonAccountSuspended, false, now); n != 1 {
		t.Fatalf("account-wide revoke = %d, want 1", n)
	}
	if n, _ := s.RevokeSessions(ctx, store.SessionFilter{AccountID: other.ID}, session.ReasonAccountSuspended, false, now); n != 1 {
		t.Fatalf("other account still had %d live sessions, want 1", n)
	}
}

func TestDelegatedJTIRefusesReplayAndSweepsExpired(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	now := time.Now().UTC()
	issuer := "https://id.example.test/" + sanitizeName(t.Name())
	// A jti is a PRINTABLE token id — a UUIDv4 in the wild, never raw bytes.
	// Slicing the hash and calling string() on it produced an invalid UTF-8
	// sequence that PostgreSQL refused outright (SQLSTATE 22021), so the test
	// failed before it could test anything. Hex is what the column holds.
	id := hex.EncodeToString(hashOf(t)[:16])

	fresh, err := s.ConsumeDelegatedJTI(ctx, issuer, id, now.Add(5*time.Minute), now)
	if err != nil || !fresh {
		t.Fatalf("first presentation: fresh=%v err=%v", fresh, err)
	}
	fresh, err = s.ConsumeDelegatedJTI(ctx, issuer, id, now.Add(5*time.Minute), now)
	if err != nil || fresh {
		t.Fatalf("replay: fresh=%v err=%v, want false", fresh, err)
	}
	// The same jti under ANOTHER issuer is a different token: ids are only
	// unique within the issuer that minted them.
	if fresh, _ := s.ConsumeDelegatedJTI(ctx, issuer+"-other", id, now.Add(5*time.Minute), now); !fresh {
		t.Fatal("the same jti from another issuer was refused")
	}

	// Once its retention deadline passes the row is swept by the next
	// consume, and the id becomes presentable again — which is correct only
	// because the caller passes a deadline covering every instant its
	// verifier still admits the token (exp + skew, AUTH-3); the HTTP layer's
	// TestDelegatedReplayIsRefusedInsideTheSkewAfterExp pins that side.
	later := now.Add(10 * time.Minute)
	if fresh, _ := s.ConsumeDelegatedJTI(ctx, issuer, id, later.Add(5*time.Minute), later); !fresh {
		t.Fatal("expired jti row was not swept")
	}
}

// insertDevice writes a live device session, as the token exchange will.
func insertDevice(t *testing.T, s *store.Store, accountID int64, now time.Time) (id int64, hash []byte) {
	t.Helper()
	hash = hashOf(t)
	err := s.Pool().QueryRow(context.Background(), `
		INSERT INTO sessions (public_id, kind, authn, token_hash, account_id, host, scopes,
		    created_at, expires_at, idle_expires_at, rt_key_sealed, dpop_jkt, client_hash, device_platform)
		VALUES ('dv_' || encode($1, 'hex'), 'device', 'mailbox_password', $1, $2, 'mail.example.test',
		    $3, $4, $4::timestamptz + interval '1 hour', $4::timestamptz + interval '90 days',
		    $1, 'jkt', $1, 'ios')
		RETURNING id`, hash, accountID, []string{session.ScopeMail, session.ScopePush}, now).Scan(&id)
	if err != nil {
		t.Fatalf("inserting a device session: %v", err)
	}
	return id, hash
}

func insertDelegated(t *testing.T, s *store.Store, accountID int64, now time.Time) store.Session {
	t.Helper()
	sess, err := s.CreateDelegatedSession(context.Background(), store.Session{
		TokenHash: hashOf(t), AccountID: accountID, Host: "mail.example.test", Issuer: "https://id.example.test",
		Scopes: []string{session.ScopeMail}, CreatedAt: now, ExpiresAt: now.Add(time.Hour), AbsoluteExpiresAt: now.Add(2 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	return sess
}

// renewalOf is the session that takes the place of old.
func renewalOf(t *testing.T, old store.Session) store.Session {
	t.Helper()
	next := old
	next.TokenHash = hashOf(t)
	return next
}

// tombstone reads what is left of a session, whatever its kind.
func tombstone(t *testing.T, s *store.Store, id int64) (accountID *int64, reason string, wipe, revoked bool) {
	t.Helper()
	err := s.Pool().QueryRow(context.Background(), `
		SELECT account_id, COALESCE(revoked_reason, ''), wipe, revoked_at IS NOT NULL FROM sessions WHERE id = $1`,
		id).Scan(&accountID, &reason, &wipe, &revoked)
	if err != nil {
		t.Fatalf("session %d: %v", id, err)
	}
	return accountID, reason, wipe, revoked
}

func TestDelegatedSessionCarriesTheModel(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	now := time.Now().UTC().Truncate(time.Microsecond)
	a, b := insertDelegated(t, s, acct.ID, now), insertDelegated(t, s, acct.ID, now)
	if a.Kind != session.KindDelegated || a.Authn != store.AuthnDelegated || a.Host != "mail.example.test" ||
		!slices.Equal(a.Scopes, []string{session.ScopeMail}) {
		t.Errorf("session = %+v", a)
	}
	if !strings.HasPrefix(a.PublicID, "ss_") || len(a.PublicID) != 25 || a.PublicID == b.PublicID {
		t.Errorf("public ids %q and %q, want two different ss_ + 22 characters", a.PublicID, b.PublicID)
	}
	// Nothing granted is nothing, not a default.
	none, err := s.CreateDelegatedSession(context.Background(), store.Session{
		TokenHash: hashOf(t), AccountID: acct.ID, Issuer: "https://id.example.test",
		CreatedAt: now, ExpiresAt: now.Add(time.Hour), AbsoluteExpiresAt: now.Add(time.Hour),
	})
	if err != nil || len(none.Scopes) != 0 || none.Host != "" {
		t.Errorf("session without scopes = %+v, %v", none, err)
	}
}

// Each credential scheme resolves one kind. The delegated path reads
// AbsoluteExpiresAt and Issuer, which a device row does not have.
func TestDelegatedLookupIgnoresOtherKinds(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	before, err := s.CountActiveDelegatedSessions(ctx, now)
	if err != nil {
		t.Fatal(err)
	}
	id, hash := insertDevice(t, s, acct.ID, now)
	if _, err := s.GetDelegatedSession(ctx, hash); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a device token resolved as a delegated session: %v", err)
	}
	like := insertDelegated(t, s, acct.ID, now)
	if _, err := s.RenewDelegatedSession(ctx, id, renewalOf(t, like), now); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a delegated renewal replaced a device session: %v", err)
	}
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{ID: like.ID}, session.ReasonUserSignedOut, false, now); err != nil {
		t.Fatal(err)
	}
	if after, _ := s.CountActiveDelegatedSessions(ctx, now); after != before {
		t.Errorf("a device session is counted as delegated: %d, was %d", after, before)
	}
}

func TestRevokeSessionsRecordsWhy(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	portal := insertDelegated(t, s, acct.ID, now)
	phone, _ := insertDevice(t, s, acct.ID, now)

	// A day later the portal's session is over by itself. The phone's is not,
	// although its access token expired long ago.
	later := now.Add(24 * time.Hour)
	n, err := s.RevokeSessions(ctx, store.SessionFilter{AccountID: acct.ID}, session.ReasonAdminRevoked, true, later)
	if err != nil || n != 1 {
		t.Fatalf("revoked %d, %v; want the phone alone", n, err)
	}
	if _, reason, wipe, revoked := tombstone(t, s, phone); !revoked || reason != session.ReasonAdminRevoked || !wipe {
		t.Errorf("phone: revoked=%v reason=%q wipe=%v", revoked, reason, wipe)
	}
	if _, _, wipe, revoked := tombstone(t, s, portal.ID); !revoked || wipe {
		t.Errorf("the expired portal session: revoked=%v wipe=%v; it is marked, not counted, and has nothing to erase", revoked, wipe)
	}
	// The first reason stays.
	if n, err := s.RevokeSessions(ctx, store.SessionFilter{ID: phone}, session.ReasonUserRevoked, false, later); err != nil || n != 0 {
		t.Errorf("second revocation = %d, %v", n, err)
	}
	if _, reason, wipe, _ := tombstone(t, s, phone); reason != session.ReasonAdminRevoked || !wipe {
		t.Errorf("the reason was overwritten: %q wipe=%v", reason, wipe)
	}
	// Every field narrows, and none may be the whole table by omission.
	third := insertDelegated(t, s, acct.ID, now)
	if n, _ := s.RevokeSessions(ctx, store.SessionFilter{AccountID: acct.ID, Kind: session.KindDevice}, session.ReasonUserRevoked, false, now); n != 0 {
		t.Errorf("a filter by kind revoked %d sessions of another", n)
	}
	for _, f := range []store.SessionFilter{{}, {Kind: session.KindDelegated}, {Issuer: "https://id.example.test"}} {
		if _, err := s.RevokeSessions(ctx, f, session.ReasonUserRevoked, false, now); err == nil {
			t.Errorf("%+v was accepted", f)
		}
	}
	if _, _, _, revoked := tombstone(t, s, third.ID); revoked {
		t.Error("a refused filter revoked something")
	}
}

// The revoked row outlives the account: it is what tells a phone that was
// offline.
func TestTombstoneSurvivesAccountDelete(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	id, _ := insertDevice(t, s, acct.ID, now)
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{ID: id}, session.ReasonUserRevoked, true, now); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteAccount(ctx, acct.ID, time.Now()); err != nil {
		t.Fatal(err)
	}
	account, reason, wipe, revoked := tombstone(t, s, id)
	if account != nil || !revoked || reason != session.ReasonUserRevoked || !wipe {
		t.Errorf("tombstone: account=%v revoked=%v reason=%q wipe=%v", account, revoked, reason, wipe)
	}
}

// Deleting an account does not depend on an earlier revocation having worked,
// and either everything happens or nothing does.
func TestAccountDeleteWithLiveSession(t *testing.T) {
	s := freshStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	portal := insertDelegated(t, s, acct.ID, now)
	phone, _ := insertDevice(t, s, acct.ID, now)
	// Over by itself but never revoked: still a row the constraint would refuse.
	stale := insertDelegated(t, s, acct.ID, now.Add(-48*time.Hour))

	// While something keeps the account from being deleted, its sessions live.
	if _, err := s.Pool().Exec(ctx, `CREATE TABLE holds (account_id bigint REFERENCES accounts(id))`); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool().Exec(ctx, `INSERT INTO holds VALUES ($1)`, acct.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteAccount(ctx, acct.ID, time.Now()); err == nil {
		t.Fatal("the held account was deleted")
	}
	for _, id := range []int64{portal.ID, phone, stale.ID} {
		if account, _, _, revoked := tombstone(t, s, id); account == nil || revoked {
			t.Errorf("session %d was revoked by a deletion that did not happen", id)
		}
	}
	if _, err := s.Pool().Exec(ctx, `DROP TABLE holds`); err != nil {
		t.Fatal(err)
	}

	if err := s.DeleteAccount(ctx, acct.ID, time.Now()); err != nil {
		t.Fatalf("deleting an account with live sessions: %v", err)
	}
	for id, wantWipe := range map[int64]bool{portal.ID: false, phone: true, stale.ID: false} {
		account, reason, wipe, revoked := tombstone(t, s, id)
		if account != nil || !revoked || reason != session.ReasonAccountDeleted || wipe != wantWipe {
			t.Errorf("session %d: account=%v revoked=%v reason=%q wipe=%v", id, account, revoked, reason, wipe)
		}
	}
	// The browser's token finds a session that is over, not one with no account.
	got, err := s.GetDelegatedSession(ctx, portal.TokenHash)
	if err != nil || got.RevokedAt == nil || got.AccountID != 0 {
		t.Errorf("the portal session after the deletion = %+v, %v", got, err)
	}
	if err := s.DeleteAccount(ctx, acct.ID, time.Now()); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("second deletion: %v, want ErrNotFound", err)
	}
}

// A session created while its account is being deleted must not make the
// deletion fail, nor survive it alive.
func TestAccountDeleteWaitsForASessionBeingCreated(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	tx, err := s.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var id int64
	if err := tx.QueryRow(ctx, `
		INSERT INTO sessions (public_id, kind, authn, token_hash, account_id, issuer, scopes, created_at, expires_at, absolute_expires_at)
		VALUES (encode($1, 'hex'), 'delegated', 'delegated', $1, $2, 'https://id.example.test', '{}', $3, $3, $3) RETURNING id`,
		hashOf(t), acct.ID, now).Scan(&id); err != nil {
		t.Fatal(err)
	}
	deleted := make(chan error, 1)
	go func() { deleted <- s.DeleteAccount(ctx, acct.ID, time.Now()) }()
	select {
	case err := <-deleted:
		t.Fatalf("the deletion did not wait: %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-deleted; err != nil {
		t.Fatalf("deleting: %v", err)
	}
	if _, reason, _, revoked := tombstone(t, s, id); !revoked || reason != session.ReasonAccountDeleted {
		t.Errorf("the late session: revoked=%v reason=%q", revoked, reason)
	}
}

// The rules the table itself holds, whatever the code does.
func TestSessionConstraints(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	portal := insertDelegated(t, s, acct.ID, now)
	phone, _ := insertDevice(t, s, acct.ID, now)
	for name, stmt := range map[string]string{
		"live without an account":        `UPDATE sessions SET account_id = NULL WHERE id = $1 AND kind = 'delegated'`,
		"unknown kind":                   `UPDATE sessions SET kind = 'robot' WHERE id = $1 AND kind = 'delegated'`,
		"delegated without an issuer":    `UPDATE sessions SET issuer = NULL WHERE id = $1 AND kind = 'delegated'`,
		"delegated without a ceiling":    `UPDATE sessions SET absolute_expires_at = NULL WHERE id = $1 AND kind = 'delegated'`,
		"device without its key":         `UPDATE sessions SET dpop_jkt = NULL WHERE id = $1 AND kind = 'device'`,
		"device without a host":          `UPDATE sessions SET host = NULL WHERE id = $1 AND kind = 'device'`,
		"device without a refresh key":   `UPDATE sessions SET rt_key_sealed = NULL WHERE id = $1 AND kind = 'device'`,
		"device without its client":      `UPDATE sessions SET client_hash = NULL WHERE id = $1 AND kind = 'device'`,
		"a delegated row made a device":  `UPDATE sessions SET kind = 'device' WHERE id = $1 AND kind = 'delegated'`,
		"an unknown state of the notice": `UPDATE sessions SET notice_state = 'lost' WHERE id = $1`,
	} {
		id := portal.ID
		if strings.HasPrefix(name, "device") {
			id = phone
		}
		if tag, err := s.Pool().Exec(ctx, stmt, id); err == nil {
			t.Errorf("%s: accepted (%d rows)", name, tag.RowsAffected())
		}
	}
	// No default says what a session is or may do.
	for _, col := range []string{"public_id", "kind", "scopes", "authn"} {
		var hasDefault bool
		if err := s.Pool().QueryRow(ctx, `
			SELECT column_default IS NOT NULL OR is_nullable = 'YES' FROM information_schema.columns
			 WHERE table_name = 'sessions' AND column_name = $1`, col).Scan(&hasDefault); err != nil || hasDefault {
			t.Errorf("sessions.%s can be omitted (%v)", col, err)
		}
	}
}

func TestSessionDirectory(t *testing.T) {
	s := testStore(t)
	acct, other := newAccount(t, s), newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	portal := insertDelegated(t, s, acct.ID, now)
	first, _ := insertDevice(t, s, acct.ID, now)
	second, _ := insertDevice(t, s, acct.ID, now)
	foreign, _ := insertDevice(t, s, other.ID, now)

	at := now
	dir := store.SessionDirectory{Store: s, Now: func() time.Time { return at }}
	alive := func(id int64) bool {
		t.Helper()
		ok, err := dir.ActiveDevice(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}
	list := func() []int64 {
		t.Helper()
		infos, err := dir.DevicesOfAccount(ctx, acct.ID)
		if err != nil {
			t.Fatal(err)
		}
		ids := []int64{}
		for _, i := range infos {
			ids = append(ids, i.SessionID)
		}
		return ids
	}
	if !alive(first) || !alive(foreign) || alive(portal.ID) || alive(0) {
		t.Error("only device sessions are devices")
	}
	infos, err := dir.DevicesOfAccount(ctx, acct.ID)
	if err != nil || !slices.Equal(list(), []int64{first, second}) {
		t.Fatalf("devices = %v, %v", list(), err)
	}
	i := infos[0]
	if i.Kind != session.KindDevice || !strings.HasPrefix(string(i.ID), "dv_") || i.PrincipalAccountID != acct.ID ||
		i.Host != "mail.example.test" || i.Platform != "ios" || !i.HasScope(session.ScopePush) || i.HasScope(session.ScopeDevices) {
		t.Errorf("info = %+v", i)
	}

	// A week later the access token is long expired and the session is not.
	at = now.Add(7 * 24 * time.Hour)
	if !alive(first) {
		t.Error("liveness follows the access token's expiry")
	}
	if _, err := s.Pool().Exec(ctx, `UPDATE sessions SET absolute_expires_at = $2 WHERE id = $1`, second, now.Add(48*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if alive(second) || !slices.Equal(list(), []int64{first}) {
		t.Error("a session past its ceiling is alive")
	}
	at = now.Add(91 * 24 * time.Hour)
	if alive(first) || len(list()) != 0 {
		t.Error("a session past its inactivity limit is alive")
	}
	at = now
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{ID: first}, session.ReasonUserRevoked, false, now); err != nil {
		t.Fatal(err)
	}
	if alive(first) {
		t.Error("a revoked session is alive")
	}
}

func liveSessions(t *testing.T, s *store.Store, accountID int64) (n int) {
	t.Helper()
	if err := s.Pool().QueryRow(context.Background(),
		`SELECT count(*) FROM sessions WHERE account_id = $1 AND revoked_at IS NULL`, accountID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// M-1. A renewal that has already locked the old session commits a row the
// revocation could not see when it started. The revocation must not finish
// without it.
func TestRevocationWaitsForARenewal(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	old := insertDelegated(t, s, acct.ID, now)

	tx, err := s.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	// What RenewDelegatedSession does, stopped before its commit.
	if _, err := tx.Exec(ctx, `UPDATE sessions SET expires_at = expires_at WHERE id = $1`, old.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO sessions (public_id, kind, authn, token_hash, account_id, issuer, scopes, created_at, expires_at, absolute_expires_at)
		SELECT encode($2, 'hex'), kind, authn, $2, account_id, issuer, scopes, created_at, expires_at, absolute_expires_at
		  FROM sessions WHERE id = $1`, old.ID, hashOf(t)); err != nil {
		t.Fatal(err)
	}
	type result struct {
		n   int64
		err error
	}
	revoked := make(chan result, 1)
	go func() {
		n, err := s.RevokeSessions(ctx, store.SessionFilter{AccountID: acct.ID, Issuer: old.Issuer}, session.ReasonUserSignedOut, false, now)
		revoked <- result{n, err}
	}()
	select {
	case r := <-revoked:
		t.Fatalf("the revocation did not wait: %+v", r)
	case <-time.After(300 * time.Millisecond):
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if r := <-revoked; r.err != nil || r.n != 2 {
		t.Errorf("revoked %+v, want the old session and the new one", r)
	}
	if n := liveSessions(t, s, acct.ID); n != 0 {
		t.Errorf("%d sessions are alive after the revocation", n)
	}
}

// The same with the real methods, many times over: whichever wins, nobody is
// left signed in.
func TestRenewalRacingARevocationLeavesNoLiveSession(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	renewedOnce, refusedOnce := false, false
	for i := range 100 {
		now := time.Now().UTC().Truncate(time.Microsecond)
		sess := insertDelegated(t, s, acct.ID, now)
		filter := store.SessionFilter{AccountID: acct.ID, Kind: session.KindDelegated, Issuer: sess.Issuer, AbsoluteExpiresAt: sess.AbsoluteExpiresAt}
		first := renewalOf(t, sess)
		second := renewalOf(t, sess)
		renewals := make(chan bool, 1)
		go func() {
			next, err := s.RenewDelegatedSession(ctx, sess.ID, first, now.Add(time.Minute))
			if err != nil {
				renewals <- false
				return
			}
			_, _ = s.RenewDelegatedSession(ctx, next.ID, second, now.Add(time.Minute))
			renewals <- true
		}()
		time.Sleep(time.Duration(i%10) * 200 * time.Microsecond)
		if _, err := s.RevokeSessions(ctx, filter, session.ReasonUserSignedOut, false, now); err != nil {
			t.Fatal(err)
		}
		if <-renewals {
			renewedOnce = true
		} else {
			refusedOnce = true
		}
		if n := liveSessions(t, s, acct.ID); n != 0 {
			t.Fatalf("race %d left %d live sessions", i, n)
		}
	}
	t.Logf("renewed first: %v, refused: %v", renewedOnce, refusedOnce)
}

// A sign-out names one sign-in: its renewals go with it, another stays.
func TestRevokeOneSignInWithItsRenewals(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	mine, other := insertDelegated(t, s, acct.ID, now), insertDelegated(t, s, acct.ID, now.Add(time.Second))
	renewed, err := s.RenewDelegatedSession(ctx, mine.ID, renewalOf(t, mine), now.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	n, err := s.RevokeSessions(ctx, store.SessionFilter{AccountID: acct.ID, Issuer: mine.Issuer, AbsoluteExpiresAt: mine.AbsoluteExpiresAt},
		session.ReasonUserSignedOut, false, now)
	if err != nil || n != 2 {
		t.Fatalf("revoked %d, %v; want the session and its renewal", n, err)
	}
	if got, _ := s.GetDelegatedSession(ctx, renewed.TokenHash); got.RevokedAt == nil {
		t.Error("the renewal outlived the sign-out")
	}
	if got, _ := s.GetDelegatedSession(ctx, other.TokenHash); got.RevokedAt != nil {
		t.Error("another sign-in was ended")
	}
}

// M-3. Suspended, then deleted: the phone must still be told to erase the mail.
func TestDeletionOrdersTheWipeOfASuspendedDevice(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	suspended, _ := insertDevice(t, s, acct.ID, now)
	portal := insertDelegated(t, s, acct.ID, now)
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{AccountID: acct.ID}, session.ReasonAccountSuspended, false, now); err != nil {
		t.Fatal(err)
	}
	ordered, _ := insertDevice(t, s, acct.ID, now)
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{ID: ordered}, session.ReasonUserRevoked, true, now); err != nil {
		t.Fatal(err)
	}
	// Both were announced, and both phones came by: one was told it was signed
	// out, the other to erase.
	if _, err := s.Pool().Exec(ctx, `UPDATE sessions SET hook_done_at = $2, wipe_signaled_at = $2 WHERE account_id = $1`, acct.ID, now); err != nil {
		t.Fatal(err)
	}
	later := now.Add(80 * 24 * time.Hour)
	if err := s.DeleteAccount(ctx, acct.ID, later); err != nil {
		t.Fatal(err)
	}
	state := func(id int64) (at time.Time, pending bool) {
		t.Helper()
		if err := s.Pool().QueryRow(ctx, `
			SELECT revoked_at, hook_done_at IS NULL AND wipe_signaled_at IS NULL FROM sessions WHERE id = $1`, id).Scan(&at, &pending); err != nil {
			t.Fatal(err)
		}
		return at, pending
	}
	if _, reason, wipe, _ := tombstone(t, s, suspended); reason != session.ReasonAccountDeleted || !wipe {
		t.Errorf("the suspended phone: reason=%q wipe=%v, want the order to erase", reason, wipe)
	}
	if at, pending := state(suspended); !pending || !at.Equal(later) {
		t.Errorf("the new order: pending=%v since %s, want pending since the deletion", pending, at)
	}
	// Told already: not told twice. And a browser has nothing to erase.
	if _, reason, _, _ := tombstone(t, s, ordered); reason != session.ReasonUserRevoked {
		t.Errorf("the phone already told to erase: reason=%q", reason)
	}
	if _, pending := state(ordered); pending {
		t.Error("the phone already told to erase is told again")
	}
	if _, reason, wipe, _ := tombstone(t, s, portal.ID); reason != session.ReasonAccountSuspended || wipe {
		t.Errorf("the portal's session: reason=%q wipe=%v", reason, wipe)
	}
}

// M-2. The last refresh before the ceiling hands out an access token that
// outlasts it.
func TestDeviceTokenMayOutlastTheCeiling(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	phone, _ := insertDevice(t, s, acct.ID, now)
	portal := insertDelegated(t, s, acct.ID, now)
	const stmt = `UPDATE sessions SET expires_at = absolute_expires_at + interval '55 minutes' WHERE id = $1`
	if _, err := s.Pool().Exec(ctx, `UPDATE sessions SET absolute_expires_at = $2 WHERE id = $1`, phone, now); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool().Exec(ctx, stmt, phone); err != nil {
		t.Errorf("a phone's refresh near its ceiling: %v", err)
	}
	if _, err := s.Pool().Exec(ctx, stmt, portal.ID); err == nil {
		t.Error("a portal's session may now outlive its ceiling")
	}
}

func TestExpiredDevicesEndWithTheirReason(t *testing.T) {
	s := freshStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	idle, _ := insertDevice(t, s, acct.ID, now)
	capped, _ := insertDevice(t, s, acct.ID, now)
	alive, _ := insertDevice(t, s, acct.ID, now)
	portal := insertDelegated(t, s, acct.ID, now)
	if _, err := s.Pool().Exec(ctx, `
		UPDATE sessions SET idle_expires_at  = CASE WHEN id = $1 THEN $3::timestamptz ELSE $3::timestamptz + interval '1 year' END,
		                absolute_expires_at = CASE WHEN id = $2 THEN $3::timestamptz END
		 WHERE kind = 'device'`, idle, capped, now.Add(24*time.Hour)); err != nil {
		t.Fatal(err)
	}
	if n, err := s.EndExpiredDevices(ctx, now.Add(48*time.Hour)); err != nil || n != 2 {
		t.Fatalf("ended %d, %v; want 2", n, err)
	}
	for id, want := range map[int64]string{idle: session.ReasonIdleExpired, capped: session.ReasonMaxLifetime, alive: "", portal.ID: ""} {
		if _, reason, wipe, revoked := tombstone(t, s, id); reason != want || wipe || revoked != (want != "") {
			t.Errorf("session %d: reason=%q revoked=%v, want %q", id, reason, revoked, want)
		}
	}
}

func TestRevocationsArePendingUntilAcknowledged(t *testing.T) {
	s := freshStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	first, _ := insertDevice(t, s, acct.ID, now)
	second, _ := insertDevice(t, s, acct.ID, now)
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{AccountID: acct.ID}, session.ReasonAccountSuspended, false, now); err != nil {
		t.Fatal(err)
	}
	pending := func(after int64, limit int) []session.DeviceRevoked {
		t.Helper()
		evs, err := s.PendingRevocations(ctx, after, limit)
		if err != nil {
			t.Fatal(err)
		}
		return evs
	}
	evs := pending(0, 1)
	if len(evs) != 1 || evs[0].SessionID != first || evs[0].AccountID != acct.ID || evs[0].Kind != session.KindDevice ||
		evs[0].Reason != session.ReasonAccountSuspended || evs[0].Wipe || !evs[0].At.Equal(now) || !strings.HasPrefix(string(evs[0].Device), "dv_") {
		t.Fatalf("pending = %+v", evs)
	}
	if evs := pending(first, 10); len(evs) != 1 || evs[0].SessionID != second {
		t.Errorf("the next page = %+v", evs)
	}
	if err := s.AcknowledgeRevocation(ctx, evs[0], now); err != nil {
		t.Fatal(err)
	}
	if evs := pending(0, 10); len(evs) != 1 || evs[0].SessionID != second {
		t.Errorf("after acknowledging the first: %+v", evs)
	}
	// The account is deleted while the hook is still busy with the suspension:
	// acknowledging the old event does not swallow the new one.
	stale := pending(0, 10)[0]
	if err := s.DeleteAccount(ctx, acct.ID, now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := s.AcknowledgeRevocation(ctx, stale, now); err != nil {
		t.Fatal(err)
	}
	evs = pending(0, 10)
	if len(evs) != 2 || !evs[1].Wipe || evs[1].Reason != session.ReasonAccountDeleted || evs[1].AccountID != 0 {
		t.Errorf("after the deletion: %+v, want both phones announced again with the order to erase", evs)
	}
}

var retention = store.SessionRetention{Tombstone: store.DefaultSessionTombstone, UnsignaledWipe: store.DefaultDeviceIdle}

func TestPurgeSessions(t *testing.T) {
	s := freshStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	const day = 24 * time.Hour
	device := func(set string) int64 {
		t.Helper()
		id, _ := insertDevice(t, s, acct.ID, now.Add(-200*day))
		if _, err := s.Pool().Exec(ctx, `UPDATE sessions SET `+set+` WHERE id = $1`, id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	ago := func(d time.Duration) string { return "'" + now.Add(-d).Format(time.RFC3339Nano) + "'" }
	want := map[int64]bool{
		device(`revoked_at = ` + ago(31*day) + `, hook_done_at = now()`):                                        false,
		device(`revoked_at = ` + ago(29*day) + `, hook_done_at = now()`):                                        true,
		device(`revoked_at = ` + ago(400*day)):                                                                  true, // the hook has not been told
		device(`revoked_at = ` + ago(89*day) + `, hook_done_at = now(), wipe = true`):                           true, // the phone has not come by
		device(`revoked_at = ` + ago(91*day) + `, hook_done_at = now(), wipe = true`):                           false,
		device(`revoked_at = ` + ago(31*day) + `, hook_done_at = now(), wipe = true, wipe_signaled_at = now()`): false,
		// In a pocket for months, its access token long expired: still signed in.
		device(`idle_expires_at = now() + interval '1 day'`): true,
		insertDelegated(t, s, acct.ID, now.Add(-31*day)).ID:  false,
		insertDelegated(t, s, acct.ID, now.Add(-29*day)).ID:  true,
		insertDelegated(t, s, acct.ID, now).ID:               true,
	}
	n, err := s.PurgeSessions(ctx, now, retention)
	if err != nil {
		t.Fatal(err)
	}
	gone := int64(0)
	for id, kept := range want {
		var there bool
		if err := s.Pool().QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM sessions WHERE id = $1)`, id).Scan(&there); err != nil {
			t.Fatal(err)
		}
		if there != kept {
			t.Errorf("session %d: kept=%v, want %v", id, there, kept)
		}
		if !kept {
			gone++
		}
	}
	if n != gone {
		t.Errorf("purged %d, want %d", n, gone)
	}
}

// The hourly purge and the half-minute sweep must cost nothing when there is
// nothing to do.
func TestSessionSweepsUseTheirIndexes(t *testing.T) {
	s := freshStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	if _, err := s.Pool().Exec(ctx, `
		INSERT INTO sessions (public_id, kind, authn, token_hash, account_id, issuer, scopes, expires_at, absolute_expires_at, revoked_at, hook_done_at)
		SELECT 'ss_' || i, 'delegated', 'delegated', sha256(i::text::bytea), $1, 'https://id.example.test', '{}', now(), now(),
		       CASE WHEN i % 4 = 0 THEN now() END, now()
		  FROM generate_series(1, 20000) i`, acct.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Pool().Exec(ctx, `ANALYZE sessions`); err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	for index, q := range map[string]struct {
		sql  string
		args []any
	}{
		"sessions_ended":        {store.PurgeSessionsSQL, []any{now.Add(-store.DefaultSessionTombstone), now.Add(-store.DefaultDeviceIdle)}},
		"sessions_hook_pending": {`SELECT id FROM sessions WHERE revoked_at IS NOT NULL AND hook_done_at IS NULL AND id > $1 ORDER BY id LIMIT 100`, []any{0}},
	} {
		rows, err := s.Pool().Query(ctx, `EXPLAIN `+q.sql, q.args...)
		if err != nil {
			t.Fatal(err)
		}
		var plan []string
		for rows.Next() {
			var line string
			if err := rows.Scan(&line); err != nil {
				t.Fatal(err)
			}
			plan = append(plan, line)
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if p := strings.Join(plan, "\n"); !strings.Contains(p, index) || strings.Contains(p, "Seq Scan") {
			t.Errorf("%s is not used:\n%s", index, p)
		}
	}
}
