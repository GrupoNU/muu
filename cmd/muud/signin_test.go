package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/bcrypt"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/mailcow"
	"github.com/GrupoNU/muu/internal/store"
)

const (
	signinMailbox = "user@example.test"
	signinOwnID   = 11
)

// Drawn at random for each run.
var (
	signinOwnSecret = rand.Text()
	signinIMAPOnly  = rand.Text()
)

// fakeSigninStore is one account that runs on an app password Muu minted.
type fakeSigninStore struct {
	acct  store.Account
	audit []store.AuditLine
}

func (*fakeSigninStore) RecordSigninSeen(context.Context, store.SigninSeen) error { return nil }
func (*fakeSigninStore) TouchSigninSeen(context.Context, int64, []byte, time.Time, bool) error {
	return nil
}
func (*fakeSigninStore) LookupSigninSeen(context.Context, int64, []byte, time.Time) (store.SigninSeen, error) {
	return store.SigninSeen{}, store.ErrNotFound
}
func (*fakeSigninStore) PurgeSigninSeen(context.Context, time.Time) (int64, error) { return 0, nil }
func (s *fakeSigninStore) GetAccount(context.Context, int64) (store.Account, error) {
	return s.acct, nil
}
func (s *fakeSigninStore) ListAccounts(context.Context) ([]store.Account, error) {
	return []store.Account{s.acct}, nil
}
func (s *fakeSigninStore) ActiveCredential(context.Context, int64) (store.CredentialRecord, error) {
	id := int64(signinOwnID)
	return store.CredentialRecord{AccountID: s.acct.ID, MailcowAppPasswordID: &id, Source: "muu"}, nil
}
func (s *fakeSigninStore) AppendAudit(_ context.Context, l store.AuditLine) error {
	s.audit = append(s.audit, l)
	return nil
}

func signinFixture(t *testing.T) (*fakeSigninStore, *crypto.Keyring) {
	t.Helper()
	k, err := crypto.NewKey(1, bytes.Repeat([]byte{7}, crypto.KeySize))
	if err != nil {
		t.Fatal(err)
	}
	kr, err := crypto.NewKeyring(k)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := kr.Seal([]byte(signinOwnSecret), crypto.AccountAAD(1))
	if err != nil {
		t.Fatal(err)
	}
	return &fakeSigninStore{acct: store.Account{
		ID: 1, Email: signinMailbox, State: store.AccountActive, IMAPAppPassword: sealed,
	}}, kr
}

// mailcowAPI answers the one listing sign-in reads. hashes says whether the
// key may see them.
func mailcowAPI(t *testing.T, hashes *atomic.Bool) {
	t.Helper()
	hash := func(secret string) string {
		if !hashes.Load() {
			return ""
		}
		h, err := bcrypt.GenerateFromPassword([]byte(secret), bcrypt.MinCost)
		if err != nil {
			t.Error(err)
		}
		return "{BLF-CRYPT}" + string(h)
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/get/app-passwd/all/"+signinMailbox {
			http.Error(w, "unexpected "+r.URL.Path, http.StatusTeapot)
			return
		}
		_, _ = fmt.Fprintf(w, `[{"id":%d,"active":1,"imap_access":1,"smtp_access":1,"sieve_access":1,"password":%q},`+
			`{"id":12,"active":1,"imap_access":1,"smtp_access":0,"sieve_access":0,"password":%q}]`,
			signinOwnID, hash(signinOwnSecret), hash(signinIMAPOnly))
	}))
	t.Cleanup(api.Close)
	t.Setenv(mailcow.EnvWriteKeyFile, "")
	t.Setenv(mailcow.EnvWriteKey, rand.Text())
	t.Setenv(mailcow.EnvBaseURL, api.URL)
}

// Without a key nothing changes, and the log says what that leaves open.
func TestSigninWithoutAMailcowKeySaysSo(t *testing.T) {
	t.Setenv(mailcow.EnvWriteKey, "")
	t.Setenv(mailcow.EnvWriteKeyFile, "")
	st, kr := signinFixture(t)
	var logs bytes.Buffer
	c, err := buildSigninClassifier(st, kr, 0, slog.New(slog.NewTextHandler(&logs, nil)))
	if err != nil || c != nil {
		t.Fatalf("got %v, %v; want no classifier and no error", c, err)
	}
	if out := logs.String(); !strings.Contains(out, "level=WARN") || !strings.Contains(out, mailcow.EnvWriteKey) {
		t.Errorf("the startup log does not say it: %q", out)
	}
}

// The whole chain over HTTP: environment, client, listing, hash, and the
// sealed credential Muu runs the account on.
func TestSigninClassifierOverTheMailcowAPI(t *testing.T) {
	hashes := &atomic.Bool{}
	hashes.Store(true)
	mailcowAPI(t, hashes)
	st, kr := signinFixture(t)
	c, err := buildSigninClassifier(st, kr, 0, slog.New(slog.DiscardHandler))
	if err != nil {
		t.Fatal(err)
	}
	who := authn.Subject{AccountID: 1, Mailbox: signinMailbox}
	for secret, want := range map[string]authn.Classification{
		signinIMAPOnly:  {Kind: authn.AppPassword, AppPasswordID: 12},
		signinOwnSecret: {Kind: authn.AppPassword, AppPasswordID: signinOwnID, Own: true},
		rand.Text():     {Kind: authn.MailboxPassword},
	} {
		if got, err := c.Classify(t.Context(), who, secret); err != nil || got != want {
			t.Errorf("got %+v, %v; want %+v", got, err, want)
		}
	}
	if _, err := buildSigninClassifier(st, kr, time.Hour, slog.New(slog.DiscardHandler)); err == nil {
		t.Error("a memory shorter than a day was accepted")
	}
}

// The startup check speaks either way, and goes on until it can say yes: a key
// that sees no hashes looks like protection and is none, and a Mailcow that was
// still starting must not leave a warning as the last word.
func TestStartupSaysWhetherAppPasswordsAreToldApart(t *testing.T) {
	hashes := &atomic.Bool{}
	mailcowAPI(t, hashes)
	st, kr := signinFixture(t)
	logs := &syncLog{}
	logger := slog.New(slog.NewTextHandler(logs, nil))
	c, err := buildSigninClassifier(st, kr, 0, logger)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		watchSignin(t.Context(), c, st, time.Millisecond, logger)
	}()

	waitFor(t, func() bool { return strings.Contains(logs.String(), "can NOT be told apart") })
	time.Sleep(20 * time.Millisecond) // several rounds of the same failure
	if out := logs.String(); strings.Count(out, "level=WARN") != 1 || !strings.Contains(out, "hash") ||
		strings.Contains(out, "are told apart") {
		t.Errorf("without hashes: %q", out)
	}

	hashes.Store(true)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the check did not finish once Mailcow answered")
	}
	if out := logs.String(); !strings.Contains(out, "are told apart") {
		t.Errorf("with hashes: %q", out)
	}
}

// An installation without mailboxes has nothing to warn about, and shutting
// down ends the wait.
func TestStartupCheckWithoutMailboxes(t *testing.T) {
	hashes := &atomic.Bool{}
	mailcowAPI(t, hashes)
	st, kr := signinFixture(t)
	st.acct.State = store.AccountDisabled
	logs := &syncLog{}
	logger := slog.New(slog.NewTextHandler(logs, nil))
	c, err := buildSigninClassifier(st, kr, 0, logger)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	watchSignin(ctx, c, st, time.Millisecond, logger)
	if out := logs.String(); out != "" {
		t.Errorf("logged %q", out)
	}
}

func waitFor(t *testing.T, ok func() bool) {
	t.Helper()
	for range 500 {
		if ok() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out")
}

// syncLog is a buffer a logger may write while the test reads.
type syncLog struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *syncLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *syncLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func TestRefusedAppPasswordAuditRow(t *testing.T) {
	st, _ := signinFixture(t)
	signinAudit{st: st, logger: slog.New(slog.DiscardHandler)}.AppPasswordRefused(t.Context(), signinMailbox, 12)
	if len(st.audit) != 1 || st.audit[0].Action != "signin.app_password_refused" ||
		st.audit[0].Address != signinMailbox || !strings.Contains(st.audit[0].Note, "12") {
		t.Errorf("audit: %+v", st.audit)
	}
}
