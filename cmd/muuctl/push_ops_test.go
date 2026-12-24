package main

import (
	"database/sql"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib" // the migrator's driver

	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/push"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// The usage errors come before anything is opened.
func TestPushCommandsUsage(t *testing.T) {
	t.Setenv("MUU_DATABASE_URL", "")
	for _, args := range [][]string{
		{"push"}, {"push", "x"}, {"push", "status", "x"}, {"push", "vapid"}, {"push", "vapid", "x"},
		{"push", "vapid", "show", "x"}, {"push", "test"}, {"push", "test", "a@example.test", "b"},
	} {
		if code, _, _ := runCLI(t, "", args...); code != exitUsage {
			t.Errorf("%v: exit %d, want %d", args, code, exitUsage)
		}
	}
}

func TestPushOperatorCommands(t *testing.T) {
	dsn := os.Getenv("MUU_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("MUU_TEST_DATABASE_URL is not set")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if err := store.Migrate(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(t.Context(), store.Config{DSN: dsn})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if _, err := st.Pool().Exec(t.Context(), `TRUNCATE push_vapid_keys, push_candidates CASCADE`); err != nil {
		t.Fatal(err)
	}
	material, err := crypto.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("MUU_DATABASE_URL", dsn)
	t.Setenv(crypto.EnvMasterKeyFile, "")
	t.Setenv(crypto.EnvMasterKey, crypto.EncodeKey(material))
	t.Setenv("MUU_PUSH_ALLOW", "test=relay.example.test")
	expect := func(want int, contains, stdin string, args ...string) string {
		t.Helper()
		code, stdout, stderr := runCLI(t, stdin, args...)
		if code != want || !strings.Contains(stdout+stderr, contains) {
			t.Errorf("%v: exit %d, want %d and %q in:\n%s%s", args, code, want, contains, stdout, stderr)
		}
		return stdout
	}

	expect(exitOK, "never been on", "", "push", "status")
	expect(exitFailure, "there is no key yet", "", "push", "vapid", "show")

	keyring, err := crypto.LoadKeyring()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := push.RotateKey(t.Context(), st, keyring); err != nil {
		t.Fatal(err)
	}
	expect(exitOK, "No phone is subscribed", "", "push", "status")
	before := expect(exitOK, "", "", "push", "vapid", "show")

	acct, err := st.CreateAccount(t.Context(), store.Account{
		Email: fmt.Sprintf("muuctl-push-%d@example.test", time.Now().UnixNano()), IMAPHost: "dovecot.internal", IMAPPort: 143})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.DeleteAccount(t.Context(), acct.ID, time.Now()) }()
	expect(exitFailure, "no phone is subscribed to", "", "push", "test", acct.Email)
	if _, err := st.Pool().Exec(t.Context(), `
		WITH dev AS (
			INSERT INTO sessions (public_id, kind, authn, token_hash, account_id, host, scopes,
			    created_at, expires_at, idle_expires_at, rt_key_sealed, dpop_jkt, client_hash, device_platform)
			VALUES ('dv_muuctl_' || $1::bigint, 'device', 'mailbox_password', sha256(convert_to($2, 'UTF8')), $1, 'mail.example.test', $3,
			    now(), now() + interval '1 day', now() + interval '1 day', 'x', 'jkt', 'x', 'ios') RETURNING id),
		sub AS (
			INSERT INTO push_subscriptions (session_id, device_client_id, address, service, secret_sealed, vapid_key_id,
			    state, verification_hash, created_at)
			SELECT dev.id, 'phone', $2, 'test', 'not sealed', k.id, 'active', 'x', now() FROM dev, push_vapid_keys k RETURNING id)
		INSERT INTO push_subscription_accounts (subscription_id, account_id) SELECT id, $1::bigint FROM sub`, acct.ID, acct.Email,
		[]string{session.ScopeMail, session.ScopePush}); err != nil {
		t.Fatal(err)
	}
	expect(exitOK, "test     active  1       0        never", "", "push", "status")
	// Nothing can be sent with a secret that does not open, and it says so.
	expect(exitFailure, "not sent: opening the subscription failed", "", "push", "test", acct.Email)

	expect(exitFailure, "destroys 1 subscription(s)", "", "push", "vapid", "rotate")
	expect(exitFailure, "nothing was changed", "yes\n", "push", "vapid", "rotate")
	if after := expect(exitOK, "", "", "push", "vapid", "show"); after != before {
		t.Error("the key changed without an answer")
	}
	expect(exitOK, "1 subscription(s) destroyed", "rotate\n", "push", "vapid", "rotate")
	if after := expect(exitOK, "", "", "push", "vapid", "show"); after == before || after == "" {
		t.Errorf("the key is %q after the rotation, was %q", after, before)
	}
	expect(exitOK, "0 subscription(s) destroyed", "", "push", "vapid", "rotate", "-yes")
}
