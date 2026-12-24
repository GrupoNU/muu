package store_test

import (
	"bytes"
	"context"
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
