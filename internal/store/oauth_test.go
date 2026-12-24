package store_test

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

func TestOAuthCodeIsStoredWithItsBindings(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)

	expired := store.OAuthCode{
		Hash: hashOf(t), AccountID: acct.ID, Host: "mail.example.test", ClientHash: hashOf(t),
		RedirectURI: "com.example.muu:/cb", CodeChallenge: "challenge", DPoPJKT: "thumbprint",
		Scopes: []string{session.ScopeMail}, Authn: store.AuthnMailboxPassword,
		CreatedAt: now.Add(-11 * time.Minute), ExpiresAt: now.Add(-time.Minute),
	}
	if err := s.CreateOAuthCode(ctx, expired); err != nil {
		t.Fatal(err)
	}
	code := expired
	code.Hash, code.Authn, code.AppPasswordID, code.PasswordMarker = hashOf(t), store.AuthnAppPassword, 42, "2026-01-02 03:04:05"
	code.DeviceName, code.DevicePlatform = "Pixel", "android"
	code.CreatedAt, code.ExpiresAt = now, now.Add(10*time.Minute)
	if err := s.CreateOAuthCode(ctx, code); err != nil {
		t.Fatal(err)
	}

	var hash, clientHash []byte
	var host, redirect, challenge, jkt, authn, marker, name, platform string
	var scopes []string
	var appPassword int64
	var expires time.Time
	var used *time.Time
	if err := s.Pool().QueryRow(ctx, `
		SELECT code_hash, host, client_hash, redirect_uri, code_challenge, dpop_jkt, scopes, authn,
		       app_password_id, pw_marker, device_name, device_platform, expires_at, used_at
		  FROM oauth_codes WHERE account_id = $1`, acct.ID).Scan(&hash, &host, &clientHash, &redirect, &challenge, &jkt,
		&scopes, &authn, &appPassword, &marker, &name, &platform, &expires, &used); err != nil {
		// Two rows would be the expired one still there.
		t.Fatal(err)
	}
	if !bytes.Equal(hash, code.Hash) || host != code.Host || !bytes.Equal(clientHash, code.ClientHash) ||
		redirect != code.RedirectURI || challenge != code.CodeChallenge || jkt != code.DPoPJKT || len(scopes) != 1 ||
		authn != code.Authn || appPassword != 42 || marker != code.PasswordMarker || name != "Pixel" ||
		platform != "android" || !expires.Equal(code.ExpiresAt) || used != nil {
		t.Error("the row is not the code that was issued")
	}
	var n int
	if err := s.Pool().QueryRow(ctx, `SELECT count(*) FROM oauth_codes WHERE account_id = $1`, acct.ID).Scan(&n); err != nil || n != 1 {
		t.Errorf("%d codes, want 1: the expired one is swept (%v)", n, err)
	}
	if err := s.CreateOAuthCode(ctx, code); err == nil {
		t.Error("the same code was stored twice")
	}
}

func TestCountLiveDevices(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)

	device := func(idle time.Time, revoked *time.Time) {
		t.Helper()
		if _, err := s.Pool().Exec(ctx, `
			INSERT INTO sessions (public_id, kind, authn, token_hash, account_id, host, scopes, created_at, expires_at,
			                      idle_expires_at, revoked_at, rt_key_sealed, dpop_jkt, client_hash)
			VALUES ('dv_' || encode($1::bytea, 'hex'), 'device', 'mailbox_password', $1, $2, 'mail.example.test', '{}', $3, $4, $5, $6, 'k', 'j', 'c')`,
			hashOf(t), acct.ID, now.Add(-2*time.Hour), now.Add(-time.Hour), idle, revoked); err != nil {
			t.Fatal(err)
		}
	}
	later, earlier := now.Add(time.Hour), now.Add(-time.Minute)
	device(later, nil) // its access token is an hour old: a phone in a pocket
	device(later, nil)
	device(earlier, nil)
	device(later, &earlier)
	if n, err := s.CountLiveDevices(ctx, acct.ID, now); err != nil || n != 2 {
		t.Errorf("%d devices, want 2 (%v)", n, err)
	}
}

func TestSigninAddresses(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	other := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	month := now.AddDate(0, 0, -30)
	home, old := hashOf(t), hashOf(t)
	known := func(email string, address []byte) bool {
		t.Helper()
		ok, err := s.KnownSigninAddress(ctx, email, address, month)
		if err != nil {
			t.Fatal(err)
		}
		return ok
	}
	for _, at := range []struct {
		address []byte
		when    time.Time
	}{{old, now.AddDate(0, 0, -31)}, {home, now.AddDate(0, 0, -31)}, {home, now}} {
		if err := s.RememberSigninAddress(ctx, acct.ID, at.address, at.when, now.AddDate(0, 0, -32)); err != nil {
			t.Fatal(err)
		}
	}
	if !known(acct.Email, home) || known(acct.Email, old) || known(other.Email, home) || known("nobody@example.test", home) {
		t.Error("the history does not answer for this mailbox and address, within the month")
	}
	if err := s.RememberSigninAddress(ctx, other.ID, home, now, month); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := s.Pool().QueryRow(ctx, `SELECT count(*) FROM signin_addresses WHERE account_id = $1`, acct.ID).Scan(&n); err != nil || n != 1 {
		t.Errorf("%d addresses kept, want 1 (%v)", n, err)
	}
}

// issuedCode stores a code as the sign-in page does.
func issuedCode(t *testing.T, s *store.Store, accountID int64, now time.Time, change func(*store.OAuthCode)) store.OAuthCode {
	t.Helper()
	c := store.OAuthCode{
		Hash: hashOf(t), AccountID: accountID, Host: "mail.example.test", ClientHash: hashOf(t),
		RedirectURI: "com.example.muu:/cb", CodeChallenge: "challenge", DPoPJKT: "thumbprint",
		Scopes: []string{session.ScopeMail, session.ScopePush}, Authn: store.AuthnMailboxPassword,
		PasswordMarker: "2026-01-02 03:04:05", DeviceName: "Pixel", DevicePlatform: "android",
		CreatedAt: now, ExpiresAt: now.Add(10 * time.Minute),
	}
	if change != nil {
		change(&c)
	}
	if err := s.CreateOAuthCode(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	return c
}

func grantFor(t *testing.T, code store.OAuthCode, now time.Time) store.DeviceGrant {
	t.Helper()
	id, err := store.NewDeviceID()
	if err != nil {
		t.Fatal(err)
	}
	return store.DeviceGrant{
		CodeHash: code.Hash, ID: id, TokenHash: hashOf(t), SealedKey: []byte("sealed"),
		ClientName: "Cliente", SoftwareID: "software", UserAgent: "agent",
		CreatedAt: now, ExpiresAt: now.Add(time.Hour), IdleExpiresAt: now.Add(24 * time.Hour),
		MaxDevices: 20, Admit: func(store.Account) error { return nil },
	}
}

// The session is what the code says, and its notice and audit line are born with
// it.
func TestExchangeCreatesTheSessionOfItsCode(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	code := issuedCode(t, s, acct.ID, now, func(c *store.OAuthCode) { c.Authn, c.AppPasswordID = store.AuthnAppPassword, 42 })
	g := grantFor(t, code, now)
	g.AbsoluteExpiresAt = now.Add(7 * 24 * time.Hour)
	var admitted store.Account
	g.Admit = func(a store.Account) error { admitted = a; return nil }

	sess, err := s.ExchangeOAuthCode(ctx, g)
	if err != nil {
		t.Fatal(err)
	}
	if admitted.Email != acct.Email {
		t.Errorf("asked about %q", admitted.Email)
	}
	if sess.PublicID != string(g.ID) || sess.Kind != session.KindDevice || sess.AccountID != acct.ID || sess.Host != code.Host ||
		sess.DPoPJKT != code.DPoPJKT || sess.Authn != code.Authn || len(sess.Scopes) != 2 || sess.Platform != "android" ||
		!sess.ExpiresAt.Equal(g.ExpiresAt) || !sess.IdleExpiresAt.Equal(g.IdleExpiresAt) || !sess.AbsoluteExpiresAt.Equal(g.AbsoluteExpiresAt) ||
		sess.TrustedAt != nil || sess.RevokedAt != nil {
		t.Errorf("%+v", sess)
	}
	for _, look := range []func() (store.Session, error){
		func() (store.Session, error) { return s.GetDeviceSession(ctx, g.TokenHash) },
		func() (store.Session, error) { return s.GetDeviceSessionByID(ctx, sess.ID) },
	} {
		if got, err := look(); err != nil || got.ID != sess.ID || got.DPoPJKT != code.DPoPJKT {
			t.Errorf("%+v %v", got, err)
		}
	}

	var clientHash, sealed []byte
	var client, software, device, agent, marker, notice string
	var appPassword int64
	var checkedAt *time.Time
	if err := s.Pool().QueryRow(ctx, `
		SELECT client_hash, rt_key_sealed, client_name, client_software_id, device_name, user_agent, pw_marker,
		       notice_state, app_password_id, credentials_checked_at FROM sessions WHERE id = $1`, sess.ID).Scan(
		&clientHash, &sealed, &client, &software, &device, &agent, &marker, &notice, &appPassword, &checkedAt); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(clientHash, code.ClientHash) || string(sealed) != "sealed" || client != "Cliente" || software != "software" ||
		device != "Pixel" || agent != "agent" || marker != code.PasswordMarker || notice != "pending" ||
		appPassword != 42 || checkedAt == nil || !checkedAt.Equal(now) {
		t.Errorf("%s %s %s %s %s %s %d %v", client, software, device, agent, marker, notice, appPassword, checkedAt)
	}
	audit, err := s.ListAudit(ctx, acct.Email, 10)
	if err != nil || len(audit) != 1 || audit[0].Action != "session.create" || audit[0].Result != "ok" ||
		!strings.Contains(audit[0].Note, sess.PublicID) || !strings.Contains(audit[0].Note, code.PasswordMarker) ||
		!strings.Contains(audit[0].Note, "app_password") || !strings.Contains(audit[0].Note, "Cliente") {
		t.Errorf("audit: %+v %v", audit, err)
	}

	used, err := s.GetOAuthCode(ctx, code.Hash)
	if err != nil || used.UsedAt == nil || used.SessionID != sess.ID || used.CodeChallenge != code.CodeChallenge ||
		!bytes.Equal(used.ClientHash, code.ClientHash) || used.AppPasswordID != 42 {
		t.Errorf("%+v %v", used, err)
	}
	if _, err := s.ExchangeOAuthCode(ctx, grantFor(t, code, now)); !errors.Is(err, store.ErrCodeUsed) {
		t.Errorf("a second exchange: %v", err)
	}
	if n := liveSessions(t, s, acct.ID); n != 1 {
		t.Errorf("%d sessions", n)
	}
}

func TestPairedDeviceIsMarkedAndAudited(t *testing.T) {
	s := testStore(t)
	ctx := context.Background()
	acct := newAccount(t, s)
	now := time.Now().UTC()
	code := issuedCode(t, s, acct.ID, now, func(c *store.OAuthCode) { c.Authn = store.AuthnPairing })
	sess, err := s.ExchangeOAuthCode(ctx, grantFor(t, code, now))
	if err != nil {
		t.Fatal(err)
	}
	plain, _ := newDevice(t, s, acct.ID, now)
	for id, want := range map[int64]string{sess.ID: "web", plain.ID: ""} {
		var by string
		if err := s.Pool().QueryRow(ctx, `SELECT COALESCE(paired_by, '') FROM sessions WHERE id = $1`, id).Scan(&by); err != nil || by != want {
			t.Errorf("paired by %q, want %q (%v)", by, want, err)
		}
	}
	for _, approved := range []bool{false, true} {
		if err := s.AuditPairing(ctx, acct.ID, approved, "Pixel"); err != nil {
			t.Fatal(err)
		}
	}
	audit, err := s.ListAudit(ctx, acct.Email, 2)
	if err != nil || len(audit) != 2 || audit[0].Action != "pairing.approve" || audit[0].ActorID != "web" || audit[1].Action != "pairing.deny" || audit[1].Note != "Pixel" {
		t.Errorf("%+v %v", audit, err)
	}
}

// AC 4, mutation: a session that is born without owing the notice. And settling it
// is once.
func TestNewDeviceMailNoticeIsTransactional(t *testing.T) {
	s := freshStore(t)
	ctx := context.Background()
	acct := newAccount(t, s)
	now := time.Now().UTC().Truncate(time.Microsecond)
	g := grantFor(t, issuedCode(t, s, acct.ID, now, nil), now)
	owed := func() []store.DeviceNotice {
		t.Helper()
		got, err := s.PendingDeviceNotices(ctx, 0, 10)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	refused := g
	refused.Admit = func(store.Account) error { return errors.New("no") }
	if _, err := s.ExchangeOAuthCode(ctx, refused); err == nil || len(owed()) != 0 {
		t.Errorf("a refused sign-in: %v, %+v", err, owed())
	}
	sess, err := s.ExchangeOAuthCode(ctx, g)
	if err != nil {
		t.Fatal(err)
	}
	got := owed()
	if len(got) != 1 || got[0] != (store.DeviceNotice{SessionID: sess.ID, PublicID: sess.PublicID, AccountID: acct.ID, Email: acct.Email,
		Host: sess.Host, DeviceName: "Pixel", ClientName: "Cliente", CreatedAt: got[0].CreatedAt, NewKind: true}) || !got[0].CreatedAt.Equal(now) {
		t.Fatalf("%+v", got)
	}
	for _, state := range []string{"sent", "failed"} {
		if err := s.SettleDeviceNotice(ctx, sess.ID, state); err != nil {
			t.Fatal(err)
		}
	}
	var state string
	if err := s.Pool().QueryRow(ctx, `SELECT notice_state FROM sessions WHERE id = $1`, sess.ID).Scan(&state); err != nil || state != "sent" || len(owed()) != 0 {
		t.Errorf("%q %v %+v", state, err, owed())
	}
	// The owner knows of that app on that platform now, and of no other.
	for client, isNew := range map[string]bool{"Cliente": false, "Otra": true} {
		g := grantFor(t, issuedCode(t, s, acct.ID, now, nil), now)
		g.ClientName = client
		next, err := s.ExchangeOAuthCode(ctx, g)
		if err != nil {
			t.Fatal(err)
		}
		if got := owed(); len(got) != 1 || got[0].NewKind != isNew {
			t.Errorf("%s: %+v", client, got)
		}
		if err := s.SettleDeviceNotice(ctx, next.ID, "skipped"); err != nil {
			t.Fatal(err)
		}
	}
}

// Whatever refuses it leaves the code as it was: the app can try again.
func TestARefusedExchangeChangesNothing(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	no := errors.New("no")
	for name, tc := range map[string]struct {
		change func(*store.DeviceGrant)
		want   error
	}{
		"the account is refused": {func(g *store.DeviceGrant) { g.Admit = func(store.Account) error { return no } }, no},
		"no room":                {func(g *store.DeviceGrant) { g.MaxDevices = 0 }, store.ErrTooManyDevices},
		"another code":           {func(g *store.DeviceGrant) { g.CodeHash = hashOf(t) }, store.ErrNotFound},
		"no key":                 {func(g *store.DeviceGrant) { g.SealedKey = nil }, nil},
		"expired":                {func(g *store.DeviceGrant) { g.CreatedAt = now.Add(10 * time.Minute) }, store.ErrNotFound},
	} {
		code := issuedCode(t, s, acct.ID, now, nil)
		g := grantFor(t, code, now)
		tc.change(&g)
		if _, err := s.ExchangeOAuthCode(ctx, g); err == nil || tc.want != nil && !errors.Is(err, tc.want) {
			t.Errorf("%s: %v", name, err)
		}
		if got, err := s.GetOAuthCode(ctx, code.Hash); err != nil || got.UsedAt != nil {
			t.Errorf("%s: the code was used up (%v)", name, err)
		}
	}
	if n := liveSessions(t, s, acct.ID); n != 0 {
		t.Errorf("%d sessions", n)
	}
	if audit, err := s.ListAudit(ctx, acct.Email, 10); err != nil || len(audit) != 0 {
		t.Errorf("audit: %+v %v", audit, err)
	}
}

// One code, many exchanges at once: one session.
func TestConcurrentExchangesGiveOneSession(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	now := time.Now().UTC()
	code := issuedCode(t, s, acct.ID, now, nil)
	results := make(chan error, 6)
	for range cap(results) {
		g := grantFor(t, code, now)
		go func() {
			_, err := s.ExchangeOAuthCode(context.Background(), g)
			results <- err
		}()
	}
	made := 0
	for range cap(results) {
		if err := <-results; err == nil {
			made++
		} else if !errors.Is(err, store.ErrCodeUsed) {
			t.Error(err)
		}
	}
	if n := liveSessions(t, s, acct.ID); made != 1 || n != 1 {
		t.Errorf("%d exchanges succeeded, %d sessions", made, n)
	}
}

// The limit of devices holds when several codes are exchanged at once.
func TestConcurrentExchangesRespectTheDeviceLimit(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	now := time.Now().UTC()
	results := make(chan error, 6)
	for range cap(results) {
		g := grantFor(t, issuedCode(t, s, acct.ID, now, nil), now)
		g.MaxDevices = 2
		go func() {
			_, err := s.ExchangeOAuthCode(context.Background(), g)
			results <- err
		}()
	}
	for range cap(results) {
		if err := <-results; err != nil && !errors.Is(err, store.ErrTooManyDevices) {
			t.Error(err)
		}
	}
	if n := liveSessions(t, s, acct.ID); n != 2 {
		t.Errorf("%d sessions, want 2", n)
	}
}

// Ending everything an account has includes the sign-ins half done.
func TestRevokingAnAccountWithdrawsItsCodes(t *testing.T) {
	s := testStore(t)
	acct, other := newAccount(t, s), newAccount(t, s)
	ctx := context.Background()
	now := time.Now().UTC()
	code, foreign := issuedCode(t, s, acct.ID, now, nil), issuedCode(t, s, other.ID, now, nil)
	// Not when only the portals' sessions end.
	for _, f := range []store.SessionFilter{
		{AccountID: acct.ID, Kind: session.KindDelegated}, {AccountID: acct.ID, Issuer: "https://id.example.test"},
	} {
		if _, err := s.RevokeSessions(ctx, f, session.ReasonAdminRevoked, false, now); err != nil {
			t.Fatal(err)
		}
		if _, err := s.GetOAuthCode(ctx, code.Hash); err != nil {
			t.Errorf("%+v withdrew the code: %v", f, err)
		}
	}
	if _, err := s.RevokeSessions(ctx, store.SessionFilter{AccountID: acct.ID}, session.ReasonAccountSuspended, false, now); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ExchangeOAuthCode(ctx, grantFor(t, code, now)); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a code from before the suspension: %v", err)
	}
	if _, err := s.GetOAuthCode(ctx, foreign.Hash); err != nil {
		t.Errorf("another mailbox's code: %v", err)
	}
}

// Each scheme resolves its own kind, whatever the hash (spec §5.9).
func TestDeviceLookupIgnoresOtherKinds(t *testing.T) {
	s := testStore(t)
	acct := newAccount(t, s)
	ctx := context.Background()
	portal := insertDelegated(t, s, acct.ID, time.Now().UTC())
	if _, err := s.GetDeviceSession(ctx, portal.TokenHash); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a portal's token: %v", err)
	}
	if _, err := s.GetDeviceSessionByID(ctx, portal.ID); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a portal's id: %v", err)
	}
}
